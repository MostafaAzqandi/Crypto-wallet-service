import { redisClient } from "../../config/redis.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { DepositService } from "../depositService.js";
import type { IBlockchainScanner, Blockchain } from "../../types/index.js";
import { logger } from "../../config/logger.js";
import { CursorStore } from "./cursorStore.js";
import { scannerStatus } from "../../config/metrics.js";
import { AlertService } from "../alertService.js";
import { CircuitOpenError, circuitBreaker } from "../../config/rpcResilience.js";

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;

export class TonScanner implements IBlockchainScanner {
  public blockchain: Blockchain = "TON";
  private tonApiUrl: string;
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private errorCount: number = 0;
  private pollIntervalMs: number;
  private lastTokenSyncAt = 0;
  private readonly TOKEN_SYNC_INTERVAL_MS =
    Number(process.env.TOKEN_CONFIG_SYNC_INTERVAL_MS) || 5 * 60 * 1000; // 5 min default

  // Dynamic memory cache for Jettons mapped by their configuration identifier
  private supportedTokens: Map<string, { symbol: string; decimals: number }> =
    new Map();

  constructor(tonApiUrl: string, pollIntervalMs = 5000) {
    this.tonApiUrl = tonApiUrl;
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
          await this.processTonAccountTransactions(address);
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
          { err, blockchain: "TON" },
          "Scanner error processing block",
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

  private async processTonAccountTransactions(address: string): Promise<void> {
    const lastSeenLt = await CursorStore.loadAddressCursor(
      this.blockchain,
      address,
    );
    let newestLtThisPass: string | null = null;
    let paginationLt: string | undefined;
    let paginationHash: string | undefined;

    while (true) {
      const params = new URLSearchParams({
        address,
        limit: "100",
        ...(lastSeenLt && { to_lt: lastSeenLt }),
        ...(paginationLt && { lt: paginationLt }),
        ...(paginationHash && { hash: paginationHash }),
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      let response: Response;
      try {
        if (!circuitBreaker.canExecute("TON")) {
          throw new CircuitOpenError("TON");
        }
        response = await fetch(
          `${this.tonApiUrl}/getTransactions?${params}`,
          {
            headers: { "X-API-Key": process.env.TONCENTER_API_KEY || "" },
            signal: controller.signal,
          },
        );
        circuitBreaker.recordSuccess("TON");
      } catch (err) {
        circuitBreaker.recordFailure("TON");
        throw err;
      } finally {
        clearTimeout(timer);
      }
      const resData: any = await response.json();

      if (!resData.ok || !resData.result) {
        logger.warn(
          { address, resData },
          "TON getTransactions call did not return ok/result",
        );
        return;
      }

      logger.trace({ address, resultCount: resData.result?.length, newestLt: resData.result?.[0]?.transaction_id?.lt, reachedEnd: resData.result.length < 100 }, "TON transaction page fetched");

      if (resData.result.length === 0) break;

      if (!newestLtThisPass) {
        newestLtThisPass = resData.result[0].transaction_id.lt;
      }

      for (const tonTx of resData.result) {
        await this.processSingleTonTransaction(address, tonTx);
      }

      if (resData.result.length < 100) break;

      const oldest = resData.result[resData.result.length - 1];
      paginationLt = oldest.transaction_id.lt;
      paginationHash = oldest.transaction_id.hash;
    }

    if (newestLtThisPass) {
      await CursorStore.saveAddressCursor(
        this.blockchain,
        address,
        newestLtThisPass,
      );
    }
  }

  private async processSingleTonTransaction(
    address: string,
    tonTx: any,
  ): Promise<void> {
    const txHash = tonTx.transaction_id.hash;
    const memo = this.extractMemoFromMessage(tonTx.in_msg);

    // 1. Check Native TON Token Deposits
    if (tonTx.in_msg && tonTx.in_msg.value > 0) {
      const valueNanoTon = BigInt(tonTx.in_msg.value);
      if (valueNanoTon > 10000000n) {
        const nativeConfig = await AssetConfig.findOne({
          blockchain: this.blockchain,
          type: "NATIVE",
        });
        if (nativeConfig) {
          if (!memo) {
            logger.warn(
              { address, txHash },
              "TON native deposit has no memo - cannot attribute to a user, skipping",
            );
            return;
          }

          const divisor = 10n ** BigInt(nativeConfig.decimals);
          const whole = valueNanoTon / divisor;
          const fraction = valueNanoTon % divisor;
          const fractionStr = fraction.toString().padStart(nativeConfig.decimals, "0").replace(/0+$/, "");
          const amount = fractionStr.length > 0 ? `${whole}.${fractionStr}` : whole.toString();

          await DepositService.processDeposit(
            this.blockchain,
            address,
            txHash,
            amount,
            nativeConfig.symbol,
            0,
            undefined, // blockNumber - not applicable to TON
            memo,
          );
        }
      }
    }

    // 2. Check Jetton Transfers (Checking the payload trigger)
    if (tonTx.in_msg && !tonTx.in_msg.msg_data?.text) {
      await this.parseJettonTransfersIfPresent(address, tonTx, txHash, memo);
    }
  }

  /**
   * Decodes a TON text comment from a single message's msg_data, per TON's
   * 4-byte-opcode-prefixed text convention. Shared by both the top-level
   * envelope (native deposits) and individual out_msgs (Jetton transfers) -
   * a Jetton transfer notification's own comment lives on the specific
   * out_msg carrying the transfer, not on the always-empty top-level
   * in_msg that merely signals "this is a Jetton notification."
   */
  private extractMemoFromMessage(msg: any): string | undefined {
    const rawBase64 = msg?.msg_data?.text;
    if (rawBase64 === undefined || rawBase64 === null || rawBase64 === "") {
      return undefined;
    }

    try {
      const decoded = Buffer.from(rawBase64, "base64");
      // Simple text comments are prefixed with a 4-byte 0x00000000 opcode
      // per TON's comment convention - strip it if present.
      const hasOpcodePrefix =
        decoded.length >= 4 && decoded.readUInt32BE(0) === 0;
      const textBuffer = hasOpcodePrefix ? decoded.subarray(4) : decoded;
      const text = textBuffer.toString("utf-8").trim();
      return text.length > 0 ? text : undefined;
    } catch (err) {
      logger.warn({ err, rawBase64 }, "Failed to decode TON memo");
      return undefined;
    }
  }

  private async parseJettonTransfersIfPresent(
    address: string,
    tonTx: any,
    txHash: string,
    envelopeMemo: string | undefined,
  ): Promise<void> {
    const outMsgs = tonTx.out_msgs || [];
    for (let msgIndex = 0; msgIndex < outMsgs.length; msgIndex++) {
      const msg = outMsgs[msgIndex];
      const sourceAddress = msg.source;

      const tokenConfig = this.supportedTokens.get(sourceAddress);
      if (!tokenConfig) continue;

      if (msg.destination === address && Number(msg.value) > 0) {
        // The top-level in_msg comment is empty by construction for Jetton
        // transfer notifications - that emptiness is literally the signal
        // that routed us into this branch. The real user-supplied comment,
        // if any, lives on this specific out_msg's own payload instead.
        // envelopeMemo is kept only as a defensive fallback; in practice
        // it will always be undefined for this code path.
        const memo =
          this.extractMemoFromMessage(msg) ?? envelopeMemo ?? undefined;

        if (!memo) {
          logger.warn(
            { address, txHash, sourceAddress },
            "TON Jetton deposit has no memo on the transfer message - cannot attribute to a user, skipping",
          );
          continue;
        }

        const valueBigInt = BigInt(msg.value);
        const jettonDivisor = 10n ** BigInt(tokenConfig.decimals);
        const jettonWhole = valueBigInt / jettonDivisor;
        const jettonFraction = valueBigInt % jettonDivisor;
        const jettonFractionStr = jettonFraction.toString().padStart(tokenConfig.decimals, "0").replace(/0+$/, "");
        const amount = jettonFractionStr.length > 0 ? `${jettonWhole}.${jettonFractionStr}` : jettonWhole.toString();

        await DepositService.processDeposit(
          this.blockchain,
          address,
          txHash,
          amount,
          tokenConfig.symbol,
          msgIndex,
          undefined,
          memo,
        );
      }
    }
  }
}
