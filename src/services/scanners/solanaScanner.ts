import { Connection, PublicKey } from "@solana/web3.js";
import { redisClient } from "../../config/redis.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { DepositService } from "../depositService.js";
import type { IBlockchainScanner, Blockchain } from "../../types/index.js";
import { logger } from "../../config/logger.js";
import { scannerStatus } from "../../config/metrics.js";
import { AlertService } from "../alertService.js";
import { paginateSignaturesUntilCursor } from "./solanaSignaturePaginator.js";
import { callWithResilience, CircuitOpenError } from "../../config/rpcResilience.js";

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;

const SIGNATURE_PAGE_LIMIT = 100;
// Hard ceiling on pages per pass so a catastrophic backlog (e.g. an address
// that received thousands of transactions while the scanner was down)
// can't turn one poll iteration into an unbounded loop. If the cursor
// isn't reached within this many pages, the remainder is picked up on the
// next pass - nothing is skipped, it's just deferred.
const MAX_SIGNATURE_PAGES = 50;

export class SolanaScanner implements IBlockchainScanner {
  public blockchain: Blockchain = "SOLANA";
  private connection: Connection;
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private errorCount: number = 0;
  private pollIntervalMs: number;
  private lastTokenSyncAt = 0;
  private readonly TOKEN_SYNC_INTERVAL_MS =
    Number(process.env.TOKEN_CONFIG_SYNC_INTERVAL_MS) || 5 * 60 * 1000; // 5 min default

  private supportedTokens: Map<string, { symbol: string; decimals: number }> =
    new Map();

  constructor(rpcUrl: string, pollIntervalMs = 5000) {
    this.connection = new Connection(rpcUrl, "confirmed");
    this.pollIntervalMs = pollIntervalMs;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.hasError = false;

    try {
      await this.syncSupportedTokens();
      this.lastTokenSyncAt = Date.now();
      logger.info({ blockchain: this.blockchain }, "Scanner starting");
      scannerStatus.set({ blockchain: this.blockchain }, 1);
      this.loop().catch((err) => logger.error({ err, blockchain: this.blockchain }, "Scanner loop crashed"));
    } catch (err) {
      logger.error({ err }, "initialize startup sequence failed");
      this.isRunning = false;
      this.hasError = true;
      scannerStatus.set({ blockchain: this.blockchain }, -1);
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    scannerStatus.set({ blockchain: this.blockchain }, 0);
  }

  public status(): "running" | "stopped" | "error" {
    if (this.hasError) return "error";
    return this.isRunning ? "running" : "stopped";
  }

  private async syncSupportedTokens(): Promise<void> {
    const tokens = await AssetConfig.find({
      blockchain: this.blockchain,
      type: "TOKEN",
    });

    this.supportedTokens.clear();
    for (const token of tokens) {
      if (token.contractAddress) {
        this.supportedTokens.set(token.contractAddress, {
          symbol: token.symbol,
          decimals: token.decimals,
        });
      }
    }
  }

  private async loop(): Promise<void> {
    while (this.isRunning) {
      try {
        if (Date.now() - this.lastTokenSyncAt > this.TOKEN_SYNC_INTERVAL_MS) {
          await this.syncSupportedTokens();
          this.lastTokenSyncAt = Date.now();
        }
        const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
        const trackedAddresses = await redisClient.sMembers(redisKey);

        for (const address of trackedAddresses) {
          if (!this.isRunning) break;
          logger.trace({ blockchain: "SOLANA", addressCount: trackedAddresses.length, currentAddress: address }, "Polling Solana address for new signatures");
          await this.processAccountSignatures(address);
        }

        if (this.hasError) {
          logger.info(
            { blockchain: this.blockchain },
            "Scanner recovered - back to healthy",
          );
          AlertService.resolve(`scanner_error_${this.blockchain}`);
        }

        this.hasError = false;
        this.errorCount = 0;
        scannerStatus.set({ blockchain: this.blockchain }, 1);
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          logger.warn({ chain: err.chain }, "Circuit breaker OPEN - skipping cycle");
          await new Promise((r) => setTimeout(r, 5_000));
          continue;
        }
        logger.error(
          { err, blockchain: "SOLANA" },
          "Scanner error processing signatures",
        );
        this.hasError = true;
        scannerStatus.set({ blockchain: this.blockchain }, -1);

        await AlertService.fire(
          `scanner_error_${this.blockchain}`,
          `${this.blockchain} scanner is erroring`,
          {
            blockchain: this.blockchain,
            err: err instanceof Error ? err.message : String(err),
          },
        );
        const delay = Math.min(BASE_DELAY_MS * 2 ** this.errorCount, MAX_DELAY_MS);
        const jitter = delay * 0.1 * Math.random();
        await new Promise((r) => setTimeout(r, delay + jitter));
        this.errorCount++;
      }
    }
  }

  /**
   * Pages backward from the chain tip using `before`, accumulating pages
   * until either the previously-saved cursor signature is found in a batch
   * or there's no more history to page through.
   *
   * Previously this made a single call with `{ until: lastSeenSig, limit:
   * 10 } and saved `signatures[0]` (the newest) as the new cursor
   * regardless of whether `until` was actually reached. If more than 10
   * transactions landed on an address between poll cycles, everything
   * older than the 10th result was permanently skipped - the cursor moved
   * past them with no path back.
   */
  private async processAccountSignatures(address: string): Promise<void> {
    const pubkey = new PublicKey(address);
    const lastSeenSig = await redisClient.get(
      `scanner:last_sig:solana:${address}`,
    );

    const { signatures: allSignatures, reachedCursor } =
      await paginateSignaturesUntilCursor(
        (options) => callWithResilience(
          "SOLANA",
          () => this.connection.getSignaturesForAddress(pubkey, options),
          { timeoutMs: 15_000 },
        ),
        lastSeenSig,
        SIGNATURE_PAGE_LIMIT,
        MAX_SIGNATURE_PAGES,
      );

    if (lastSeenSig && !reachedCursor) {
      logger.warn(
        { address, pagesChecked: MAX_SIGNATURE_PAGES },
        "Did not reach the last-seen Solana signature within the page limit - remaining history will be picked up on a later pass",
      );
    }

    if (allSignatures.length === 0) return;

    for (const sigInfo of [...allSignatures].reverse()) {
      const tx = await callWithResilience(
        "SOLANA",
        () => this.connection.getParsedTransaction(sigInfo.signature, {
          maxSupportedTransactionVersion: 0,
          commitment: "confirmed",
        }),
        { timeoutMs: 15_000 },
      );

      if (!tx || tx.meta?.err) continue;

      await this.checkNativeSolDeposit(address, tx, sigInfo.signature);
      await this.checkSplTokenDeposit(address, tx, sigInfo.signature);
    }

    await redisClient.set(
      `scanner:last_sig:solana:${address}`,
      allSignatures[0].signature,
    );
  }

  private async checkNativeSolDeposit(
    address: string,
    tx: any,
    signature: string,
  ): Promise<void> {
    const accountIndex = tx.transaction.message.accountKeys.findIndex(
      (k: any) => k.pubkey.toBase58() === address,
    );
    if (accountIndex === -1) return;

    const preBalance = tx.meta.preBalances[accountIndex];
    const postBalance = tx.meta.postBalances[accountIndex];
    const netChange = postBalance - preBalance;

    if (netChange > 0) {
      const nativeConfig = await AssetConfig.findOne({
        blockchain: this.blockchain,
        type: "NATIVE",
      });
      if (nativeConfig) {
        // Use BigInt arithmetic to avoid float precision loss
        const bigNetChange = BigInt(netChange);
        const divisor = 10n ** BigInt(nativeConfig.decimals);
        const whole = bigNetChange / divisor;
        const fraction = bigNetChange % divisor;
        const fractionStr = fraction.toString().padStart(nativeConfig.decimals, "0").replace(/0+$/, "");
        const amount = fractionStr.length > 0 ? `${whole}.${fractionStr}` : whole.toString();

        await DepositService.processDeposit(
          this.blockchain,
          address,
          signature,
          amount,
          nativeConfig.symbol,
          0,
        );
      }
    }
  }

  /**
   * Formats a raw integer token amount into an exact decimal string using
   * BigInt arithmetic throughout - no float conversion at any point.
   * `Number(netChange) / Math.pow(10, decimals)` silently loses precision
   * once the raw amount exceeds Number.MAX_SAFE_INTEGER (2^53-1), which is
   * well within range for realistic deposits of higher-decimal SPL tokens.
   */
  private formatTokenAmount(rawAmount: bigint, decimals: number): string {
    const isNegative = rawAmount < 0n;
    const absAmount = isNegative ? -rawAmount : rawAmount;
    const divisor = 10n ** BigInt(decimals);
    const whole = absAmount / divisor;
    const fraction = absAmount % divisor;

    const fractionStr = fraction
      .toString()
      .padStart(decimals, "0")
      .replace(/0+$/, "");

    const result =
      fractionStr.length > 0 ? `${whole}.${fractionStr}` : whole.toString();
    return isNegative ? `-${result}` : result;
  }

  private async checkSplTokenDeposit(
    address: string,
    tx: any,
    signature: string,
  ): Promise<void> {
    const tokenBalances = tx.meta?.postTokenBalances;
    if (!tokenBalances || tokenBalances.length === 0) return;

    for (
      let balanceIndex = 0;
      balanceIndex < tokenBalances.length;
      balanceIndex++
    ) {
      const tokenBalance = tokenBalances[balanceIndex];
      const tokenConfig = this.supportedTokens.get(tokenBalance.mint);

      if (tokenConfig && tokenBalance.owner === address) {
        const accountIndex = tokenBalance.accountIndex;

        const preToken = tx.meta.preTokenBalances.find(
          (b: any) => b.accountIndex === accountIndex,
        );
        const preAmount = preToken ? BigInt(preToken.uiTokenAmount.amount) : 0n;
        const postAmount = BigInt(tokenBalance.uiTokenAmount.amount);
        const netChange = postAmount - preAmount;

        if (netChange > 0n) {
          const amount = this.formatTokenAmount(
            netChange,
            tokenConfig.decimals,
          );

          await DepositService.processDeposit(
            this.blockchain,
            address,
            signature,
            amount,
            tokenConfig.symbol,
            balanceIndex,
          );
        }
      }
    }
  }
}
