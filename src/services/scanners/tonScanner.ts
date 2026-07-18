import { redisClient } from "../../config/redis.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { DepositService } from "../depositService.js";
import { IBlockchainScanner, Blockchain } from "../../types/index.js";
import { logger } from "../../config/logger.js";
import { CursorStore } from "./cursorStore.js";

export class TonScanner implements IBlockchainScanner {
  public blockchain: Blockchain = "TON";
  private tonApiUrl: string;
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private pollIntervalMs: number;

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
      // Warm up supported asset configurations
      await this.syncSupportedTokens();

      // Start checking transaction records
      this.loop();
    } catch (err) {
      logger.error({ err }, "initialize startup sequence failed");
      this.isRunning = false;
      this.hasError = true;
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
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
        // TON contract addresses are stored with exact case preservation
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
        const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
        const trackedAddresses = await redisClient.sMembers(redisKey);

        for (const address of trackedAddresses) {
          if (!this.isRunning) break;
          await this.processTonAccountTransactions(address);
        }

        this.hasError = false; // Reset error flag on a completely successful sweep pass
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      } catch (err) {
        logger.error(
          { err, blockchain: "TON" },
          "Scanner error processing block",
        );
        this.hasError = true;
        await new Promise((r) => setTimeout(r, 10000));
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

    // Paginate backwards until we either run out of results or reach the cursor
    while (true) {
      const params = new URLSearchParams({
        address,
        limit: "100",
        ...(lastSeenLt && { to_lt: lastSeenLt }),
        ...(paginationLt && { lt: paginationLt }),
        ...(paginationHash && { hash: paginationHash }),
      });

      const response = await fetch(
        `${this.tonApiUrl}/getTransactions?${params}`,
        {
          headers: { "X-API-Key": process.env.TONCENTER_API_KEY || "" },
        },
      );
      const resData: any = await response.json();
      if (!resData.ok || !resData.result || resData.result.length === 0) break;

      if (!newestLtThisPass) {
        newestLtThisPass = resData.result[0].transaction_id.lt;
      }

      for (const tonTx of resData.result) {
        await this.processSingleTonTransaction(address, tonTx);
      }

      if (resData.result.length < 100) break; // caught up — fewer than a full page returned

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

    // 1. Check Native TON Token Deposits
    if (tonTx.in_msg && tonTx.in_msg.value > 0) {
      const valueNanoTon = BigInt(tonTx.in_msg.value);
      if (valueNanoTon > 10000000n) {
        const nativeConfig = await AssetConfig.findOne({
          blockchain: this.blockchain,
          type: "NATIVE",
        });
        if (nativeConfig) {
          const amount = (
            Number(valueNanoTon) / Math.pow(10, nativeConfig.decimals)
          ).toString();

          await DepositService.processDeposit(
            this.blockchain,
            address,
            txHash,
            amount,
            nativeConfig.symbol,
            0,
          );
        }
      }
    }

    // 2. Check Jetton Transfers (Checking the payload trigger)
    if (tonTx.in_msg && tonTx.in_msg.msg_data?.text === "") {
      await this.parseJettonTransfersIfPresent(address, tonTx, txHash);
    }
  }
  private async parseJettonTransfersIfPresent(
    address: string,
    tonTx: any,
    txHash: string,
  ): Promise<void> {
    const outMsgs = tonTx.out_msgs || [];
    for (let msgIndex = 0; msgIndex < outMsgs.length; msgIndex++) {
      const msg = outMsgs[msgIndex];
      const sourceAddress = msg.source;

      // Identify token configuration by the Jetton wallet source address
      const tokenConfig = this.supportedTokens.get(sourceAddress);
      if (!tokenConfig) continue;

      if (msg.destination === address && msg.value) {
        const amount = (
          Number(msg.value) / Math.pow(10, tokenConfig.decimals)
        ).toString();

        // 3. Use the central DepositService for Jetton token ingest
        await DepositService.processDeposit(
          this.blockchain,
          address,
          txHash,
          amount,
          tokenConfig.symbol,
          msgIndex,
        );
      }
    }
  }
}
