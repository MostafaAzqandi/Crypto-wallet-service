import { redisClient } from "../../config/redis.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { DepositService } from "../depositService.js";
import type { IBlockchainScanner, Blockchain } from "../../types/index.js";
import crypto from "crypto";
import bs58 from "bs58";
import { logger } from "../../config/logger.js";
import { CursorStore } from "./cursorStore.js";
import { scannerLagBlocks, scannerStatus } from "../../config/metrics.js";
import { AlertService } from "../alertService.js";
import { CircuitOpenError, callWithFailover } from "../../config/rpcResilience.js";

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;

export class TronScanner implements IBlockchainScanner {
  public blockchain: Blockchain = "TRON";
  private rpcUrls: string[];
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private currentBlock: number = 0;
  private errorCount: number = 0;
  private lastTokenSyncAt = 0;
  private readonly TOKEN_SYNC_INTERVAL_MS =
    Number(process.env.TOKEN_CONFIG_SYNC_INTERVAL_MS) || 5 * 60 * 1000; // 5 min default

  // Dynamic memory cache for supported tokens
  private supportedTokens: Map<string, { symbol: string; decimals: number }> =
    new Map();

  constructor(rpcUrls: string[]) {
    this.rpcUrls = rpcUrls;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.hasError = false;

    try {
      // Warm up supported tokens for TRON from the database
      await this.syncSupportedTokens();
      this.lastTokenSyncAt = Date.now();

      // Resume from a persisted cursor if one exists; otherwise start at the chain tip
      const savedCursor = await CursorStore.load(this.blockchain);
      const latest = await this.getLatestBlockNumber();
      this.currentBlock = savedCursor ?? latest;
      scannerLagBlocks.set(
        { blockchain: this.blockchain },
        Math.max(0, latest - this.currentBlock),
      );

      logger.info(
        {
          blockchain: this.blockchain,
          startBlock: this.currentBlock,
          resumed: savedCursor !== null,
          rpcUrls: this.rpcUrls.length,
        },
        "Scanner starting",
      );

      scannerStatus.set({ blockchain: this.blockchain }, 1);

      // Kick off processing loop safely in the background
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
        // TRON contract addresses (T-addresses) are stored casing-preserved/exact match
        this.supportedTokens.set(token.contractAddress, {
          symbol: token.symbol,
          decimals: token.decimals,
        });
      }
    }
  }

  private async tronRpcCall(path: string, body?: any): Promise<any> {
    return callWithFailover(
      "TRON",
      this.rpcUrls,
      async (url) => {
        const fullUrl = `${url}${path}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        try {
          const opts: RequestInit = { signal: controller.signal };
          if (body) {
            opts.method = "POST";
            opts.headers = { "Content-Type": "application/json" };
            opts.body = JSON.stringify(body);
          }
          const res = await fetch(fullUrl, opts);
          return await res.json();
        } finally {
          clearTimeout(timer);
        }
      },
      { timeoutMs: 20_000 },
    );
  }

  private async getLatestBlockNumber(): Promise<number> {
    const data = await this.tronRpcCall("/wallet/getnowblock");
    if (!data?.block_header?.raw_data?.number) {
      throw new Error("Invalid block structure returned from TRON RPC");
    }
    return data.block_header.raw_data.number;
  }

  private async loop(): Promise<void> {
    const batchSize = Number(process.env.TRON_SCAN_BATCH_SIZE) || 10;

    while (this.isRunning) {
      try {
        if (Date.now() - this.lastTokenSyncAt > this.TOKEN_SYNC_INTERVAL_MS) {
          await this.syncSupportedTokens();
          this.lastTokenSyncAt = Date.now();
        }

        const latest = await this.getLatestBlockNumber();
        scannerLagBlocks.set(
          { blockchain: this.blockchain },
          Math.max(0, latest - this.currentBlock),
        );

        if (this.currentBlock > latest) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }

        const toBlock = Math.min(this.currentBlock + batchSize - 1, latest);
        const blockNumbers = Array.from(
          { length: toBlock - this.currentBlock + 1 },
          (_, i) => this.currentBlock + i,
        );

        // TRON has no ranged block-fetch RPC equivalent to EVM's getLogs -
        // fetch blocks sequentially with pacing to avoid RPC rate limits.
        const paceMs = Number(process.env.TRON_RPC_PACE_MS) || 200;
        const blocks = [];
        for (const n of blockNumbers) {
          blocks.push(await this.fetchBlock(n));
          if (paceMs > 0 && n < toBlock) {
            await new Promise((r) => setTimeout(r, paceMs));
          }
        }

        for (let i = 0; i < blocks.length; i++) {
          const block = blocks[i];
          const blockNumber = blockNumbers[i];
          if (!block?.transactions) continue;

          for (
            let txIndex = 0;
            txIndex < block.transactions.length;
            txIndex++
          ) {
            await this.processTronTransaction(
              block.transactions[txIndex],
              txIndex,
              blockNumber,
            );
          }
        }

        this.currentBlock = toBlock + 1;
        await CursorStore.save(this.blockchain, this.currentBlock);

        if (this.hasError) {
          logger.info(
            { blockchain: this.blockchain, blockNumber: this.currentBlock },
            "Scanner recovered - back to healthy",
          );
          AlertService.resolve(`scanner_error_${this.blockchain}`);
        }

        this.hasError = false;
        this.errorCount = 0;
        scannerStatus.set({ blockchain: this.blockchain }, 1);
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          logger.warn({ chain: err.chain }, "Circuit breaker OPEN - skipping cycle");
          await new Promise((r) => setTimeout(r, 5_000));
          continue;
        }
        logger.error(
          { err, blockchain: this.blockchain, blockNumber: this.currentBlock },
          "Scanner error processing block",
        );
        this.hasError = true;
        scannerStatus.set({ blockchain: this.blockchain }, -1);

        await AlertService.fire(
          `scanner_error_${this.blockchain}`,
          `${this.blockchain} scanner is erroring`,
          {
            blockchain: this.blockchain,
            blockNumber: this.currentBlock,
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

  private async fetchBlock(blockNumber: number): Promise<any> {
    return this.tronRpcCall("/wallet/getblockbynum", { num: blockNumber });
  }

  private async processTronTransaction(
    tx: any,
    txIndex: number,
    blockNumber: number,
  ): Promise<void> {
    const txID = tx.txID;
    const contract = tx.raw_data?.contract?.[0];
    if (!contract) return;

    // Silently skip failed executions (REVERT/OUT_OF_ENERGY/etc)
    const executionResult = tx.ret?.[0]?.contractRet;
    if (executionResult !== "SUCCESS") {
      logger.debug({ txID, executionResult, blockNumber }, "TRON transaction execution failed - skipping");
      return;
    }

    const contractType = contract.type;
    const value = contract.parameter?.value;

    if (contractType === "TransferContract") {
      try {
        const fromAddressBase58 = this.convertHexToBase58(value.owner_address);
        const hotWalletAddress = process.env.HOT_WALLET_ADDRESS_TRON;
        if (fromAddressBase58 === hotWalletAddress) {
          return;
        }

        const toAddressBase58 = this.convertHexToBase58(value.to_address);
        const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
        const isTracked = await redisClient.sIsMember(
          redisKey,
          toAddressBase58,
        );

        if (isTracked) {
          const nativeConfig = await AssetConfig.findOne({
            blockchain: this.blockchain,
            type: "NATIVE",
          });

          if (nativeConfig) {
            const amountBig = BigInt(value.amount);
            const tronDivisor = 10n ** BigInt(nativeConfig.decimals);
            const tronWhole = amountBig / tronDivisor;
            const tronFraction = amountBig % tronDivisor;
            const tronFractionStr = tronFraction.toString().padStart(nativeConfig.decimals, "0").replace(/0+$/, "");
            const amount = tronFractionStr.length > 0 ? `${tronWhole}.${tronFractionStr}` : tronWhole.toString();

            await DepositService.processDeposit(
              this.blockchain,
              toAddressBase58,
              txID,
              amount,
              nativeConfig.symbol,
              0,
              blockNumber,
            );
          }
        }
      } catch (err) {
        logger.error({ err, tx: txID }, "Failed TRX processing");
      }
    }

    if (contractType === "TriggerSmartContract") {
      try {
        const contractAddress = this.convertHexToBase58(value.contract_address);
        const dataHex = value.data?.replace(/^0x/, "") || "";

        if (dataHex.startsWith("a9059cbb")) {
          const tokenConfig = this.supportedTokens.get(contractAddress);
          if (!tokenConfig) return;

          // Filter out hot wallet outgoing transfers (gas seeding, refunds)
          if (value.owner_address) {
            const fromAddressBase58 = this.convertHexToBase58(value.owner_address);
            const hotWalletAddress = process.env.HOT_WALLET_ADDRESS_TRON;
            if (hotWalletAddress && fromAddressBase58 === hotWalletAddress) return;
          }

          const targetAddressHex = "41" + dataHex.slice(32, 72);
          const targetAddressBase58 = this.convertHexToBase58(targetAddressHex);

          const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
          const isTracked = await redisClient.sIsMember(
            redisKey,
            targetAddressBase58,
          );

          if (isTracked) {
            const rawAmountHex = dataHex.slice(72, 136);
            const rawAmount = BigInt("0x" + rawAmountHex);
            const divisor = 10n ** BigInt(tokenConfig.decimals);
            const wholePart = rawAmount / divisor;
            const fractionalPart = rawAmount % divisor;
            const amount = fractionalPart === 0n
              ? wholePart.toString()
              : `${wholePart.toString()}.${fractionalPart.toString().padStart(tokenConfig.decimals, "0")}`;

            await DepositService.processDeposit(
              this.blockchain,
              targetAddressBase58,
              txID,
              amount,
              tokenConfig.symbol,
              txIndex,
              blockNumber,
            );
          }
        }
      } catch (err) {
        logger.error(
          { err, blockchain: "TRON", blockNumber, tx: txID },
          "Failed TRC20 processing",
        );
      }
    }
  }

  private convertHexToBase58(hex: string): string {
    if (hex.startsWith("0x")) {
      hex = hex.slice(2);
    }
    const buffer = Buffer.from(hex, "hex");
    const hash1 = crypto.createHash("sha256").update(buffer).digest();
    const hash2 = crypto.createHash("sha256").update(hash1).digest();
    const checksum = hash2.subarray(0, 4);
    const payload = Buffer.concat([buffer, checksum]);
    return bs58.encode(payload);
  }
}
