import { ethers } from "ethers";
import { Connection } from "@solana/web3.js";
import { TronWeb } from "tronweb";
import { Wallet } from "../models/Wallet.js";
import type { ISweepPayload } from "../types/index.js";
import { Transaction as TransactionModel } from "../models/Transaction.js";
import { NotificationService } from "./notificationService.js";
import { SweepDispatcher } from "./sweepDispatcher.js";
import { logger } from "../config/logger.js";
import { REQUIRED_CONFIRMATIONS } from "../config/confirmations.js";
import { callWithFailover, parseRpcUrls } from "../config/rpcResilience.js";
import { redisClient } from "../config/redis.js";
import crypto from "crypto";

function getRpcUrls(envVar: string): string[] {
  const raw = process.env[envVar];
  return raw ? parseRpcUrls(raw) : [];
}

function getEvmProvider(url: string): ethers.JsonRpcProvider {
  const key = `confirm::evm::${url}`;
  let provider = ConfirmationTracker.providerCache.get(key);
  if (!provider) {
    provider = new ethers.JsonRpcProvider(url);
    ConfirmationTracker.providerCache.set(key, provider);
  }
  return provider;
}

function getSolanaConnection(url: string): Connection {
  const key = `confirm::solana::${url}`;
  let conn = ConfirmationTracker.connectionCache.get(key);
  if (!conn) {
    conn = new Connection(url, "confirmed");
    ConfirmationTracker.connectionCache.set(key, conn);
  }
  return conn;
}

function getTronWeb(url: string): InstanceType<typeof TronWeb> {
  const key = `confirm::tron::${url}`;
  let tw = ConfirmationTracker.tronWebCache.get(key);
  if (!tw) {
    tw = new TronWeb({ fullHost: url });
    ConfirmationTracker.tronWebCache.set(key, tw);
  }
  return tw;
}

export class ConfirmationTracker {
  static providerCache = new Map<string, ethers.JsonRpcProvider>();
  static connectionCache = new Map<string, Connection>();
  static tronWebCache = new Map<string, InstanceType<typeof TronWeb>>();
  private isRunning = false;
  private intervalMs: number;

  constructor(intervalMs = 15000) {
    this.intervalMs = intervalMs;
  }

  public start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.loop();
    logger.info(
      { intervalMs: this.intervalMs },
      "ConfirmationTracker starting",
    );
  }

  public stop(): void {
    this.isRunning = false;
  }

  private async tryAcquireLock(): Promise<string | null> {
    const lockKey = "confirmation:lock";
    const token = crypto.randomUUID();
    // TTL slightly longer than interval to survive a slow pass, but short enough to recover if holder crashes
    const ttlSec = Math.ceil((this.intervalMs * 2) / 1000);
    const acquired = await redisClient.set(lockKey, token, { NX: true, EX: ttlSec });
    return acquired ? token : null;
  }

  private async releaseLock(token: string): Promise<void> {
    const lockKey = "confirmation:lock";
    const current = await redisClient.get(lockKey);
    if (current === token) {
      await redisClient.del(lockKey);
    }
  }

  private async loop(): Promise<void> {
    while (this.isRunning) {
      let lockToken: string | null = null;
      try {
        lockToken = await this.tryAcquireLock();
        if (!lockToken) {
          logger.debug("ConfirmationTracker lock held by another instance - skipping cycle");
        } else {
          await this.checkPendingConfirmations();
          await NotificationService.retryMissedNotifications();
        }
      } catch (err) {
        logger.error({ err }, "Confirmation sweep failed");
      } finally {
        if (lockToken) await this.releaseLock(lockToken);
      }
      await new Promise((r) => setTimeout(r, this.intervalMs));
    }
  }

  private async checkPendingConfirmations(): Promise<void> {
    const pending = await TransactionModel.find({ status: "detected" })
      .sort({ createdAt: 1 })
      .limit(500);
    if (pending.length === 0) return;

    const byChain = new Map<string, typeof pending>();
    for (const tx of pending) {
      const list = byChain.get(tx.blockchain) ?? [];
      list.push(tx);
      byChain.set(tx.blockchain, list);
    }

    for (const [blockchain, txs] of byChain) {
      try {
        switch (blockchain) {
          case "ETHEREUM":
          case "BSC":
            await this.checkEvmConfirmations(blockchain, txs);
            break;
          case "BITCOIN":
            await this.checkBitcoinConfirmations(txs);
            break;
          case "TRON":
            await this.checkTronConfirmations(txs);
            break;
          case "SOLANA":
            await this.checkSolanaConfirmations(txs);
            break;
          case "TON":
            await this.checkTonConfirmations(txs);
            break;
        }
      } catch (err) {
        logger.error(
          { err, blockchain },
          "Confirmation check failed for chain",
        );
      }
    }
  }

  private async checkEvmConfirmations(
    blockchain: "ETHEREUM" | "BSC",
    txs: any[],
  ): Promise<void> {
    const rpcUrls = getRpcUrls(
      blockchain === "ETHEREUM" ? "ETH_RPC_URL" : "BSC_RPC_URL",
    );
    if (rpcUrls.length === 0) return;

    const currentBlock = await callWithFailover(
      blockchain,
      rpcUrls,
      (url) => getEvmProvider(url).getBlockNumber(),
      { timeoutMs: 10_000 },
    );
    const required = REQUIRED_CONFIRMATIONS[blockchain];

    for (const tx of txs) {
      if (tx.blockNumber === undefined) continue;
      if (tx.blockNumber > currentBlock) continue;
      const confirmations = currentBlock - tx.blockNumber + 1;
      if (confirmations < required) {
        logger.debug({ txHash: tx.txHash, blockchain, blockNumber: tx.blockNumber, currentBlock, confirmations, required }, "Skipping confirmation check: not enough confirmations yet");
        continue;
      }

      // Re-verify on-chain before trusting block-depth alone - cheap
      // insurance against a reorg that replaced this tx.
      const receipt = await callWithFailover(
        blockchain,
        rpcUrls,
        (url) => getEvmProvider(url).getTransactionReceipt(tx.txHash),
        { timeoutMs: 10_000 },
      );
      if (!receipt || receipt.status !== 1) {
        logger.warn(
          { txHash: tx.txHash, blockchain },
          "Deposit no longer valid on-chain - marking failed",
        );
        tx.status = "failed";
      } else {
        tx.status = "confirmed";
        logger.info(
          { txHash: tx.txHash, blockchain, confirmations },
          "Deposit confirmed",
        );
      }
      tx.notifiedAt = null;
      await tx.save();
      await NotificationService.notifyStatusChange(tx);
      await this.triggerEventModeSweepIfEligible(tx);
    }
  }

  private async checkBitcoinConfirmations(txs: any[]): Promise<void> {
    const rpcUrls = getRpcUrls("BTC_RPC_URL");
    if (rpcUrls.length === 0) return;

    const call = async (method: string, params: unknown[]) => {
      return callWithFailover("BITCOIN", rpcUrls, async (url) => {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "confirm", method, params }),
        });
        const data: any = await res.json();
        if (data.error) throw new Error(JSON.stringify(data.error));
        return data.result;
      }, { timeoutMs: 15_000 });
    };

    const tipInfo = await call("getblockchaininfo", []);
    const currentBlock = tipInfo.blocks;
    const required = REQUIRED_CONFIRMATIONS.BITCOIN;

    for (const tx of txs) {
      if (tx.blockNumber === undefined) continue;
      if (tx.blockNumber > currentBlock) continue;
      const confirmations = currentBlock - tx.blockNumber + 1;
      if (confirmations < required) {
        logger.debug({ txHash: tx.txHash, blockchain: "BITCOIN", blockNumber: tx.blockNumber, currentBlock, confirmations, required }, "Skipping confirmation check: not enough confirmations yet");
        continue;
      }

      const txout = await call("gettxout", [tx.txHash, tx.logIndex, true]);
      if (!txout) {
        logger.warn(
          { txHash: tx.txHash },
          "BTC deposit UTXO no longer exists - marking failed",
        );
        tx.status = "failed";
      } else {
        tx.status = "confirmed";
        logger.info(
          { txHash: tx.txHash, confirmations },
          "BTC deposit confirmed",
        );
      }
      tx.notifiedAt = null;
      await tx.save();
      await NotificationService.notifyStatusChange(tx);
      await this.triggerEventModeSweepIfEligible(tx);
    }
  }

  private async checkTronConfirmations(txs: any[]): Promise<void> {
    const rpcUrls = getRpcUrls("TRON_RPC_URL");
    if (rpcUrls.length === 0) return;

    const nowBlock = await callWithFailover("TRON", rpcUrls, (url) => getTronWeb(url).trx.getCurrentBlock(), { timeoutMs: 15_000 });
    const currentBlock = nowBlock.block_header.raw_data.number;
    const required = REQUIRED_CONFIRMATIONS.TRON;

    for (const tx of txs) {
      if (tx.blockNumber === undefined) continue;
      if (tx.blockNumber > currentBlock) continue;
      const confirmations = currentBlock - tx.blockNumber + 1;
      if (confirmations < required) {
        logger.debug({ txHash: tx.txHash, blockchain: "TRON", blockNumber: tx.blockNumber, currentBlock, confirmations, required }, "Skipping confirmation check: not enough confirmations yet");
        continue;
      }

      const info = await callWithFailover("TRON", rpcUrls, (url) => getTronWeb(url).trx.getTransactionInfo(tx.txHash), { timeoutMs: 15_000 });
      if (!info || info.result === "FAILED") {
        logger.warn(
          { txHash: tx.txHash },
          "TRON deposit no longer valid - marking failed",
        );
        tx.status = "failed";
      } else {
        tx.status = "confirmed";
        logger.info(
          { txHash: tx.txHash, confirmations },
          "TRON deposit confirmed",
        );
      }
      tx.notifiedAt = null;
      await tx.save();
      await NotificationService.notifyStatusChange(tx);
      await this.triggerEventModeSweepIfEligible(tx);
    }
  }

  private async checkSolanaConfirmations(txs: any[]): Promise<void> {
    const rpcUrls = getRpcUrls("SOLANA_RPC_URL");
    if (rpcUrls.length === 0) return;

    // Filter out anything that isn't shaped like a real Solana signature -
    // one malformed entry throws for the entire batch otherwise.
    const validTxs = txs.filter((tx) =>
      this.isPlausibleSolanaSignature(tx.txHash),
    );
    const invalidTxs = txs.filter(
      (tx) => !this.isPlausibleSolanaSignature(tx.txHash),
    );

    for (const tx of invalidTxs) {
      logger.error(
        { txHash: tx.txHash, id: tx._id },
        "Solana transaction has a malformed txHash - cannot check confirmation, needs manual review",
      );
    }

    if (validTxs.length === 0) return;

    let statuses;
    try {
      const result = await callWithFailover(
        "SOLANA",
        rpcUrls,
        (url) => getSolanaConnection(url).getSignatureStatuses(validTxs.map((tx) => tx.txHash)),
        { timeoutMs: 20_000 },
      );
      statuses = result.value;
    } catch (err) {
      // Batch call itself failed for some other reason - fall back to
      // checking one at a time so a single bad request doesn't block everyone.
      logger.warn(
        { err },
        "Batch getSignatureStatuses failed - falling back to per-signature checks",
      );
      statuses = [];
      for (const tx of validTxs) {
        try {
          const single = await callWithFailover(
            "SOLANA",
            rpcUrls,
            (url) => getSolanaConnection(url).getSignatureStatuses([tx.txHash]),
            { timeoutMs: 20_000 },
          );
          statuses.push(single.value[0]);
        } catch (innerErr) {
          logger.error(
            { err: innerErr, txHash: tx.txHash },
            "Per-signature status check failed",
          );
          statuses.push(null);
        }
      }
    }

    for (let i = 0; i < validTxs.length; i++) {
      const tx = validTxs[i];
      const status = statuses[i];
      if (!status) {
        // Status unknown (pruned from ledger or never existed). If the
        // transaction is old enough, mark it failed — Solana txs confirm
        // within seconds or are dropped; they don't sit in limbo.
        const ageMs = Date.now() - new Date(tx.createdAt).getTime();
        if (ageMs > 30 * 60 * 1000) {
          logger.warn(
            { txHash: tx.txHash, ageMs },
            "Solana tx status unknown after 30m - marking failed (likely dropped)",
          );
          tx.status = "failed";
          tx.notifiedAt = null;
          await tx.save();
          await NotificationService.notifyStatusChange(tx);
        }
        continue;
      }

      if (status.err) {
        logger.warn(
          { txHash: tx.txHash },
          "Solana deposit failed on-chain - marking failed",
        );
        tx.status = "failed";
      } else if (status.confirmationStatus === "finalized") {
        tx.status = "confirmed";
        logger.info(
          { txHash: tx.txHash },
          "Solana deposit confirmed (finalized)",
        );
      } else {
        continue; // not finalized yet - leave as detected, check again next pass
      }
      
      tx.notifiedAt = null;
      await tx.save();
      await NotificationService.notifyStatusChange(tx);
      await this.triggerEventModeSweepIfEligible(tx);
    }
  }

  private isPlausibleSolanaSignature(txHash: string): boolean {
    if (!txHash || typeof txHash !== "string") return false;
    if (txHash.length < 80 || txHash.length > 90) return false;
    return /^[1-9A-HJ-NP-Za-km-z]+$/.test(txHash); // base58 charset, no 0/O/I/l
  }

  private async checkTonConfirmations(txs: any[]): Promise<void> {
    const rpcUrls = getRpcUrls("TON_RPC_URL");
    if (rpcUrls.length === 0) return;

    for (const tx of txs) {
      try {
        const params = new URLSearchParams({
          address: tx.address,
          limit: "50",
        });
        const query = params.toString();
        const resData: any = await callWithFailover(
          "TON",
          rpcUrls,
          async (url) => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);
            try {
              const response = await fetch(`${url}/getTransactions?${query}`, {
                headers: { "X-API-Key": process.env.TONCENTER_API_KEY || "" },
                signal: controller.signal,
              });
              return await response.json();
            } finally {
              clearTimeout(timer);
            }
          },
          { timeoutMs: 20_000 },
        );

        if (!resData.ok || !resData.result || resData.result.length === 0) {
          // No transactions at all yet — retry later, don't mark failed
          logger.debug(
            { txHash: tx.txHash, address: tx.address },
            "TON deposit not yet visible on-chain - retrying next cycle",
          );
          continue;
        }

        const found = resData.result.some((onchainTx: any) => onchainTx.tx_hash === tx.txHash);
        if (found) {
          tx.status = "confirmed";
          logger.info({ txHash: tx.txHash }, "TON deposit confirmed");
        } else if (resData.result.length >= 50) {
          // Address has more than 50 transactions — our deposit may be older
          // than the fetched window. Retry instead of marking failed.
          logger.debug(
            { txHash: tx.txHash, address: tx.address, fetchedCount: resData.result.length },
            "TON deposit not in recent 50 transactions - may be older, retrying",
          );
          continue;
        } else {
          logger.warn(
            { txHash: tx.txHash, address: tx.address, fetchedCount: resData.result.length },
            "TON deposit not found in recent transactions - may have been replaced or dropped",
          );
          tx.status = "failed";
        }
      } catch (err) {
        logger.error(
          { err, txHash: tx.txHash },
          "TON confirmation check failed - skipping for now",
        );
        continue;
      }

      tx.notifiedAt = null;
      await tx.save();
      await NotificationService.notifyStatusChange(tx);
      await this.triggerEventModeSweepIfEligible(tx);
    }
  }
  private async triggerEventModeSweepIfEligible(tx: any): Promise<void> {
    if (tx.status !== "confirmed" || process.env.SWEEPER_MODE !== "event") {
      return;
    }

    logger.info(
      { txHash: tx.txHash, blockchain: tx.blockchain },
      "Confirmed - triggering event-mode sweep",
    );

    const walletFilter: Record<string, unknown> = {
      blockchain: tx.blockchain,
      address: tx.address,
    };
    if (tx.blockchain === "TON" && tx.memo) {
      walletFilter.memo = tx.memo;
    }
    const wallet = await Wallet.findOne(walletFilter);

    if (!wallet) {
      logger.warn(
        { txHash: tx.txHash, address: tx.address, blockchain: tx.blockchain },
        "No wallet found for confirmed deposit - cannot sweep",
      );
      return;
    }

    await SweepDispatcher.sweep({
      wallet,
      blockchain: tx.blockchain,
      asset: tx.asset,
      amount: parseFloat(tx.amount),
    } satisfies ISweepPayload);
  }
}
