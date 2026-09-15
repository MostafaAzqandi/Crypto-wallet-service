import { Wallet } from "../models/Wallet.js";
import { SolanaPool } from "../models/SolanaPool.js";
import { Transaction } from "../models/Transaction.js";
import { AssetConfig } from "../models/AssetConfig.js";
import { SweepDispatcher } from "./sweepDispatcher.js";
import type {
  Blockchain,
  ISweepPayload} from "../types/index.js";
import {
  BLOCKCHAIN_VALUES
} from "../types/index.js";
import { logger } from "../config/logger.js";
import {
  confirmedNotSweptGauge,
  seedingGasStuckGauge,
} from "../config/metrics.js";
import { AlertService } from "./alertService.js";
import { redisClient } from "../config/redis.js";
import crypto from "crypto";

function isBlockchain(value: string): value is Blockchain {
  return (BLOCKCHAIN_VALUES as readonly string[]).includes(value);
}

export class SweepScheduler {
  private isRunning = false;
  private intervalMs: number;

  constructor(intervalMs?: number) {
    this.intervalMs = intervalMs ?? this.resolveInterval();
  }

  private resolveInterval(): number {
    if (process.env.SWEEPER_MODE === "scheduled") {
      return Number(process.env.SWEEP_INTERVAL_MS) || 4 * 60 * 60 * 1000; // primary trigger - every 4h by default
    }
    return Number(process.env.SWEEP_CATCHUP_INTERVAL_MS) || 30 * 60 * 1000; // event mode: catch-up net, 30 min default
  }

  public start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.loop();
    logger.info({ intervalMs: this.intervalMs }, "SweepScheduler starting");
  }

  public stop(): void {
    this.isRunning = false;
  }

  private async tryAcquireLock(): Promise<string | null> {
    const lockKey = "sweep:scheduler:lock";
    const token = crypto.randomUUID();
    const ttlSec = Math.ceil((this.intervalMs * 1.5) / 1000);
    const acquired = await redisClient.set(lockKey, token, { NX: true, EX: ttlSec });
    return acquired ? token : null;
  }

  private async releaseLock(token: string): Promise<void> {
    const lockKey = "sweep:scheduler:lock";
    const current = await redisClient.get(lockKey);
    if (current === token) await redisClient.del(lockKey);
  }

  private async loop(): Promise<void> {
    while (this.isRunning) {
      let lockToken: string | null = null;
      try {
        lockToken = await this.tryAcquireLock();
        if (!lockToken) {
          logger.debug("SweepScheduler lock held by another instance - skipping pass");
        } else {
          await this.runSweepPass();
          await this.reclaimOrphanedSolanaPoolRows();
        }
      } catch (err) {
        logger.error({ err }, "Sweep pass failed");
      } finally {
        if (lockToken) await this.releaseLock(lockToken);
      }
      await new Promise((r) => setTimeout(r, this.intervalMs));
    }
  }

  private async runSweepPass(): Promise<void> {
    const stuckThresholdMs =
      Number(process.env.SEEDING_GAS_STUCK_THRESHOLD_MS) || 15 * 60 * 1000; // 15 min
    const stuckCutoff = new Date(Date.now() - stuckThresholdMs);

    // "confirmed" is the normal, ready-to-sweep state. A "seeding_gas"
    // record older than the threshold means a prior sweep attempt started
    // seeding and never completed (crash, network failure, expired tx) -
    // treat it as retry-eligible rather than permanently stuck.
    const eligibleTxs = await Transaction.find({
      $or: [
        { status: "confirmed" },
        { status: "seeding_gas", updatedAt: { $lt: stuckCutoff } },
      ],
    })
      .sort({ createdAt: 1 })
      .limit(1000);

    // Set every pass, even when there's nothing else to do below - a gauge
    // left unset after the count drops to zero would otherwise keep
    // reporting its last (stale, nonzero) value.
    const stuckCount = eligibleTxs.filter(
      (tx) => tx.status === "seeding_gas",
    ).length;
    confirmedNotSweptGauge.set(eligibleTxs.length - stuckCount);
    seedingGasStuckGauge.set(stuckCount);

    if (eligibleTxs.length === 0) return;

    if (stuckCount > 0) {
      logger.warn(
        { stuckCount },
        "Found deposits stuck in seeding_gas past threshold - attempting retry",
      );
      await AlertService.fire(
        "seeding_gas_stuck",
        `${stuckCount} deposit(s) stuck in seeding_gas past threshold`,
        { stuckCount },
      );
    } else {
      AlertService.resolve("seeding_gas_stuck");
    }

    const confirmedBacklog = eligibleTxs.filter(
      (tx) => tx.status === "confirmed",
    ).length;

    const backlogThreshold =
      Number(process.env.SWEEP_BACKLOG_ALERT_THRESHOLD) || 50;
    if (confirmedBacklog > backlogThreshold) {
      await AlertService.fire(
        "sweep_backlog",
        `${confirmedBacklog} confirmed deposits awaiting sweep - possible sweeper failure or ENABLE_SWEEPERS disabled`,
        { confirmedBacklog, threshold: backlogThreshold },
      );
    } else {
      AlertService.resolve("sweep_backlog");
    }

    // Group by wallet+asset, respecting each asset's minSweepThreshold
    // before even attempting a sweep - avoids a wasted call for dust
    // deposits.
    const byWallet = new Map<string, typeof eligibleTxs>();
    for (const tx of eligibleTxs) {
      const key = `${tx.blockchain}:${tx.address}:${tx.asset}`;
      const list = byWallet.get(key) ?? [];
      list.push(tx);
      byWallet.set(key, list);
    }

    for (const [key, txs] of byWallet) {
      const [blockchainRaw, ...rest] = key.split(":");
      const addressAsset = rest.join(":");
      const lastColon = addressAsset.lastIndexOf(":");
      const address = lastColon >= 0 ? addressAsset.slice(0, lastColon) : addressAsset;
      const asset = lastColon >= 0 ? addressAsset.slice(lastColon + 1) : "";

      if (!isBlockchain(blockchainRaw)) {
        logger.error({ key }, "Malformed sweep group key - skipping");
        continue;
      }
      const blockchain = blockchainRaw; // narrowed to Blockchain

      const config = await AssetConfig.findOne({ blockchain, symbol: asset });
      const total = txs.reduce((sum, tx) => sum + parseFloat(tx.amount), 0);

      if (config && total < parseFloat(config.minSweepThreshold)) {
        logger.debug({ blockchain, address, asset, total, threshold: config?.minSweepThreshold }, "Below minSweepThreshold - skipping sweep");
        continue; // below threshold, leave for a future pass to accumulate
      }

      const wallet = await Wallet.findOne({ blockchain, address });
      if (!wallet) {
        logger.debug({ blockchain, address, asset }, "No wallet record found for sweep - skipping");
        continue;
      }

      // Revert stuck seeding_gas deposits back to confirmed before dispatching.
      // The sweeper engine only queries for { status: "confirmed" }, so without
      // this revert, stuck deposits are silently ignored on every retry.
      const stuckTxs = txs.filter((tx) => tx.status === "seeding_gas");
      if (stuckTxs.length > 0) {
        await Transaction.updateMany(
          { _id: { $in: stuckTxs.map((tx) => tx._id) } },
          { $set: { status: "confirmed" } },
        );
        logger.info(
          { count: stuckTxs.length, address, blockchain, asset },
          "Reverted stuck seeding_gas deposits back to confirmed for retry",
        );
      }

      await SweepDispatcher.sweep({
        wallet,
        blockchain,
        asset,
      } satisfies ISweepPayload);
    }
  }

  private async reclaimOrphanedSolanaPoolRows(): Promise<void> {
    const allocatedRows = await SolanaPool.find({ isAllocated: true }).limit(1000);
    if (allocatedRows.length === 0) return;

    // Guard against a TOCTOU race: allocateSolanaFromPool claims a pool row
    // (isAllocated = true) then creates the Wallet doc in a second step.
    // Without this grace period, reclaimOrphanedSolanaPoolRows could see
    // "allocated, no matching Wallet" and reset the row back to unallocated
    // between those two steps — allowing a second user to claim the same
    // deposit address. 120s covers extreme MongoDB latency during Wallet.create().
    const reclaimableCutoff = new Date(Date.now() - 120_000);

    let reclaimedCount = 0;

    for (const row of allocatedRows) {
      // Rows allocated too recently are likely mid-assignment — skip them.
      if (row.allocatedAt && row.allocatedAt > reclaimableCutoff) continue;

      const matchingWallet = await Wallet.findOne({
        blockchain: "SOLANA",
        address: row.address,
      });

      if (!matchingWallet) {
        row.isAllocated = false;
        row.assignedToUser = null;
        row.allocatedAt = null;
        await row.save();
        reclaimedCount++;
      }
    }

    if (reclaimedCount > 0) {
      logger.info(
        { reclaimedCount },
        "Reclaimed orphaned SolanaPool rows back into the pool",
      );
    }
  }
}
