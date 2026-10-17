import { redisClient } from "../../config/redis.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { DepositService } from "../depositService.js";
import type { IBlockchainScanner, Blockchain } from "../../types/index.js";
import { logger } from "../../config/logger.js";
import { CursorStore } from "./cursorStore.js";
import { scannerStatus } from "../../config/metrics.js";
import { AlertService } from "../alertService.js";
import { CircuitOpenError, callWithFailover } from "../../config/rpcResilience.js";

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;
// Safety cap on backward pagination within a single pass; on testnet wallets
// transaction history resets regularly, so this bounds a worst-case pass.
const MAX_TON_SCAN_PAGES = 5;
// TON testnet lite servers prune old blocks periodically. When an account's
// last transaction falls inside pruned history, getTransactions fails with
// LITE_SERVER_UNKNOWN permanently until the account transacts again. Backing
// off per failing address keeps such frozen accounts from spamming the logs.
const TON_ACCOUNT_COOLDOWN_MS = Number(process.env.TON_ACCOUNT_ERROR_COOLDOWN_MS) || 30 * 60 * 1000;
const MAX_COOLDOWN_ENTRIES = 128;

export class TonScanner implements IBlockchainScanner {
  public blockchain: Blockchain = "TON";
  private rpcUrls: string[];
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

  // Per-address cooldowns for accounts whose on-chain history is temporarily
  // unreadable (pruned testnet blocks). Maps address -> cooldown end timestamp.
  private addressCooldowns = new Map<string, number>();

  constructor(rpcUrls: string[], pollIntervalMs = 5000) {
    this.rpcUrls = rpcUrls;
    this.pollIntervalMs = pollIntervalMs;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.hasError = false;

    try {
      await this.syncSupportedTokens();
      this.lastTokenSyncAt = Date.now();
      logger.info({ blockchain: this.blockchain, rpcUrls: this.rpcUrls.length }, "Scanner starting");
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
    const cooldownUntil = this.addressCooldowns.get(address) ?? 0;
    if (cooldownUntil > Date.now()) {
      logger.debug({ address, cooldownUntil }, "TON account in error cooldown - skipping");
      return;
    }

    const savedCursor = await CursorStore.loadAddressCursor(
      this.blockchain,
      address,
    );
    // Cursor semantics: newest transaction logical time already ingested.
    // Compared as BigInt since lts are decimal strings that exceed Number.MAX_SAFE_INTEGER.
    const cursorLt: bigint | null = savedCursor ? BigInt(savedCursor) : null;
    let newestLtThisPass: string | null = null;
    let paginationLt: string | undefined;
    let paginationHash: string | undefined;
    let pages = 0;

    while (true) {
      // Query the chain head. Do NOT send to_lt=cursor: toncenter's getTransactions
      // with to_lt seeks INTO history (it returns transactions older than the given
      // lt), and testnet/non-archival lite servers prune old logical times - that's
      // what produced the endless "LITE_SERVER_UNKNOWN: lt not in db" failures and
      // also meant new deposits at the head were never inspected again.
      // Instead: fetch newest-first pages and apply cursor-awareness client-side.
      const params = new URLSearchParams({
        address,
        limit: "100",
        ...(paginationLt && { lt: paginationLt }),
        ...(paginationHash && { hash: paginationHash }),
      });

      const query = params.toString();
      const resData: any = await callWithFailover(
        "TON",
        this.rpcUrls,
        async (url) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15_000);
          try {
            const response = await fetch(
              `${url}/getTransactions?${query}`,
              {
                headers: { "X-API-Key": process.env.TONCENTER_API_KEY || "" },
                signal: controller.signal,
              },
            );
            return await response.json();
          } finally {
            clearTimeout(timer);
          }
        },
        { timeoutMs: 20_000 },
      );

      if (!resData.ok || !resData.result) {
        const errMsg: string = resData?.error ?? "";
        if (
          typeof errMsg === "string" &&
          (errMsg.includes("lt not in db") || errMsg.includes("cannot compute block"))
        ) {
          // The account's transaction history references blocks the node has
          // pruned - permanent until the account transacts again. Cool the
          // address down instead of retrying every 5s forever.
          const cooldownUntil = Date.now() + TON_ACCOUNT_COOLDOWN_MS;
          if (this.addressCooldowns.size >= MAX_COOLDOWN_ENTRIES) {
            // Drop expired/oldest entries to bound memory; errors re-add as needed.
            for (const [key, until] of this.addressCooldowns) {
              if (until <= Date.now()) this.addressCooldowns.delete(key);
            }
            if (this.addressCooldowns.size >= MAX_COOLDOWN_ENTRIES) {
              const firstKey = this.addressCooldowns.keys().next().value;
              if (firstKey !== undefined) this.addressCooldowns.delete(firstKey);
            }
          }
          this.addressCooldowns.set(address, cooldownUntil);
          logger.warn(
            {
              address,
              err: errMsg,
              cooldownMinutes: Math.round(TON_ACCOUNT_COOLDOWN_MS / 60_000),
            },
            "TON account history unreadable (pruned blocks) - cooling down address",
          );
          return;
        }
        // Head-only queries rarely fail otherwise; log once and retry next cycle.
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

      let sawProcessed = false;
      for (const tonTx of resData.result) {
        const lt = BigInt(tonTx.transaction_id.lt);
        if (cursorLt !== null && lt <= cursorLt) {
          // Pages are newest-first, so the first item at/below the cursor marks
          // already-ingested history: skip it, keep scanning the rest of this
          // page defensively, and stop paginating further back below.
          sawProcessed = true;
          continue;
        }
        await this.processSingleTonTransaction(address, tonTx);
      }

      // Stop when the provider ran dry or we reached pre-cursor history.
      if (resData.result.length < 100) break;
      if (sawProcessed) break;

      if (++pages >= MAX_TON_SCAN_PAGES) {
        logger.warn(
          { address, pages },
          "TON pagination capped - deferring older transactions to next pass",
        );
        break;
      }

      const oldest = resData.result[resData.result.length - 1];
      paginationLt = oldest.transaction_id.lt;
      paginationHash = oldest.transaction_id.hash;
    }

    // Advance the cursor only forward; never regress on a partial/failed pass.
    if (
      newestLtThisPass &&
      (cursorLt === null || BigInt(newestLtThisPass) > cursorLt)
    ) {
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
          } else {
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
    }

    // 2. Check Jetton Transfers (Checking the payload trigger)
    if (tonTx.in_msg) {
      await this.parseJettonTransfersIfPresent(address, tonTx, txHash, memo);
    }
  }

  /**
   * Decodes a TON text comment from a single message's msg_data, per TON's
   * 4-byte-opcode-prefixed text convention.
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
    // Jetton notifications arrive as incoming messages (in_msg), not outgoing.
    // The recipient's Jetton wallet contract sends a notification (opcode 0x7362d09c)
    // to the recipient's address after a transfer.
    const inMsg = tonTx.in_msg;
    if (!inMsg?.source) return;

    const tokenConfig = this.supportedTokens.get(inMsg.source);
    if (!tokenConfig) return;

    // Extract Jetton token amount from notification body.
    // Body format: 4-byte opcode (0x7362d09c) + 16-byte uint128 big-endian amount
    // Optional: comment payload after the amount (4-byte 0x00000000 opcode + text)
    const bodyBase64 = inMsg.body;
    if (!bodyBase64) {
      logger.warn({ address, txHash }, "TON Jetton notification has no body - skipping");
      return;
    }

    const body = Buffer.from(bodyBase64, "base64");
    if (body.length < 20) {
      logger.warn({ address, txHash, bodyLength: body.length }, "TON Jetton notification body too short - skipping");
      return;
    }

    // Verify Jetton notification opcode (0x7362d09c)
    const opcode = body.readUInt32BE(0);
    if (opcode !== 0x7362d09c) {
      logger.debug({ address, txHash, opcode: opcode.toString(16) }, "Not a Jetton notification - skipping");
      return;
    }

    // Read the 16-byte (128-bit) Jetton amount starting at offset 4 (after opcode)
    let jettonAmount = 0n;
    for (let i = 4; i < 20; i++) {
      jettonAmount = (jettonAmount << 8n) | BigInt(body[i]);
    }

    // Try to extract memo from the body after the amount, then fall back
    // to msg_data.text, then to envelopeMemo.
    let memo: string | undefined;
    if (body.length > 20) {
      // There's data after the amount — check for a comment opcode (0x00000000)
      const afterAmount = body.subarray(20);
      if (afterAmount.length >= 4 && afterAmount.readUInt32BE(0) === 0) {
        const text = afterAmount.subarray(4).toString("utf-8").trim();
        if (text.length > 0) memo = text;
      }
    }
    memo = memo ?? this.extractMemoFromMessage(inMsg) ?? envelopeMemo ?? undefined;

    if (!memo) {
      logger.warn(
        { address, txHash, jettonWallet: inMsg.source },
        "TON Jetton deposit has no memo - cannot attribute to a user, skipping",
      );
      return;
    }

    const jettonDivisor = 10n ** BigInt(tokenConfig.decimals);
    const jettonWhole = jettonAmount / jettonDivisor;
    const jettonFraction = jettonAmount % jettonDivisor;
    const jettonFractionStr = jettonFraction.toString().padStart(tokenConfig.decimals, "0").replace(/0+$/, "");
    const amount = jettonFractionStr.length > 0 ? `${jettonWhole}.${jettonFractionStr}` : jettonWhole.toString();

    await DepositService.processDeposit(
      this.blockchain,
      address,
      txHash,
      amount,
      tokenConfig.symbol,
      0, // msgIndex - incoming notification
      undefined,
      memo,
    );
  }
}
