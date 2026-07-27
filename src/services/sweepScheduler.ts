// src/services/sweepScheduler.ts
import { Wallet } from "../models/Wallet.js";
import { Transaction } from "../models/Transaction.js";
import { AssetConfig } from "../models/AssetConfig.js";
import { SweepDispatcher } from "./sweepDispatcher.js";
import {
  Blockchain,
  BLOCKCHAIN_VALUES,
  ISweepPayload,
} from "../types/index.js";
import { logger } from "../config/logger.js";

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
      return Number(process.env.SWEEP_INTERVAL_MS) || 4 * 60 * 60 * 1000; // primary trigger — every 4h by default
    }
    // Event mode: this becomes a catch-up safety net, not the primary
    // trigger — runs less urgently, just often enough to recover anything
    // the inline event-mode trigger missed.
    return Number(process.env.SWEEP_CATCHUP_INTERVAL_MS) || 30 * 60 * 1000; // 30 min default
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

  private async loop(): Promise<void> {
    while (this.isRunning) {
      try {
        await this.runSweepPass();
      } catch (err) {
        logger.error({ err }, "Sweep pass failed");
      }
      await new Promise((r) => setTimeout(r, this.intervalMs));
    }
  }

  private async runSweepPass(): Promise<void> {
    const confirmedTxs = await Transaction.find({ status: "confirmed" });
    if (confirmedTxs.length === 0) return;

    // Group by wallet, respecting each asset's minSweepThreshold before
    // even attempting a sweep — avoids a wasted call for dust deposits.
    const byWallet = new Map<string, typeof confirmedTxs>();
    for (const tx of confirmedTxs) {
      const key = `${tx.blockchain}:${tx.address}:${tx.asset}`;
      const list = byWallet.get(key) ?? [];
      list.push(tx);
      byWallet.set(key, list);
    }

    for (const [key, txs] of byWallet) {
      const [blockchainRaw, address, asset] = key.split(":");

      if (!isBlockchain(blockchainRaw)) {
        logger.error({ key }, "Malformed sweep group key — skipping");
        continue;
      }
      const blockchain = blockchainRaw; // now narrowed to Blockchain, no cast needed

      const config = await AssetConfig.findOne({ blockchain, symbol: asset });
      const total = txs.reduce((sum, tx) => sum + parseFloat(tx.amount), 0);

      if (config && total < parseFloat(config.minSweepThreshold)) {
        continue; // below threshold, leave for a future pass to accumulate
      }

      const wallet = await Wallet.findOne({ blockchain, address });
      if (!wallet) continue;

      await SweepDispatcher.sweep({
        wallet,
        blockchain,
        asset,
      } satisfies ISweepPayload);
    }
  }
}
