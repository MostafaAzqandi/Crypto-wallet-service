import { redisClient } from "../../config/redis.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { DepositService } from "../depositService.js";
import type { IBlockchainScanner, Blockchain } from "../../types/index.js";
import { logger } from "../../config/logger.js";
import { AppError } from "../../utils/AppError.js";
import { CursorStore } from "./cursorStore.js";
import { scannerLagBlocks, scannerStatus } from "../../config/metrics.js";
import { AlertService } from "../alertService.js";

export class BtcScanner implements IBlockchainScanner {
  public blockchain: Blockchain = "BITCOIN";
  private rpcUrl: string;
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private currentBlock: number = 0;

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.hasError = false;

    try {
      await this.syncSupportedTokens();

      const savedCursor = await CursorStore.load(this.blockchain);
      const latest = await this.getRpcBlockCount();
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
        },
        "Scanner starting",
      );

      scannerStatus.set({ blockchain: this.blockchain }, 1);

      this.loop();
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

  // Standardized mock to match overall code structure (Bitcoin does not typically use tokens)
  private async syncSupportedTokens(): Promise<void> {
    return Promise.resolve();
  }

  private async getRpcBlockCount(): Promise<number> {
    const res = await fetch(this.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "1.0",
        id: "btcscanner",
        method: "getblockcount",
        params: [],
      }),
    });
    const data: any = await res.json();
    if (data.error)
      throw new AppError(`BTC RPC error: ${JSON.stringify(data.error)}`, 400);
    return data.result;
  }

  private async getRpcBlockHash(height: number): Promise<string> {
    const res = await fetch(this.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "1.0",
        id: "btcscanner",
        method: "getblockhash",
        params: [height],
      }),
    });
    const data: any = await res.json();
    return data.result;
  }

  private async getRpcBlock(hash: string): Promise<any> {
    const res = await fetch(this.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "1.0",
        id: "btcscanner",
        method: "getblock",
        params: [hash, 2], // 2 = Verbose transactions mode payload
      }),
    });
    const data: any = await res.json();
    return data.result;
  }

  private async loop(): Promise<void> {
    while (this.isRunning) {
      try {
        const latest = await this.getRpcBlockCount();
        scannerLagBlocks.set(
          { blockchain: this.blockchain },
          Math.max(0, latest - this.currentBlock),
        );

        if (this.currentBlock > latest) {
          await new Promise((r) => setTimeout(r, 10000));
          continue;
        }

        const blockHash = await this.getRpcBlockHash(this.currentBlock);
        const block = await this.getRpcBlock(blockHash);

        if (block && block.tx) {
          for (const tx of block.tx) {
            await this.processBtcTransaction(tx);
          }
        }

        this.currentBlock++;
        await CursorStore.save(this.blockchain, this.currentBlock);

        if (this.hasError) {
          logger.info(
            { blockchain: this.blockchain, blockNumber: this.currentBlock },
            "Scanner recovered - back to healthy",
          );
          AlertService.resolve(`scanner_error_${this.blockchain}`);
        }

        this.hasError = false;
        scannerStatus.set({ blockchain: this.blockchain }, 1);
      } catch (err) {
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

        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  private async processBtcTransaction(tx: any): Promise<void> {
    const txHash = tx.txid;
    const voutList = tx.vout || [];

    for (const vout of voutList) {
      const scriptPubKey = vout.scriptPubKey;
      if (!scriptPubKey || !scriptPubKey.address) continue;

      const destinationAddress = scriptPubKey.address;
      const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
      const isTracked = await redisClient.sIsMember(
        redisKey,
        destinationAddress,
      );

      if (isTracked) {
        const nativeConfig = await AssetConfig.findOne({
          blockchain: this.blockchain,
          type: "NATIVE",
        });

        if (nativeConfig) {
          // BTC JSON-RPC returns amounts directly in BTC (not Satoshis)
          const amount = vout.value.toString();

          // Offload validation, creation, and webhook execution to DepositService
          // We use output index vout.n as logIndex to allow multiple UTXO outputs to same user in one Tx
          await DepositService.processDeposit(
            this.blockchain,
            destinationAddress,
            txHash,
            amount,
            nativeConfig.symbol,
            vout.n,
            tx.blockNumber ?? this.currentBlock,
          );
        }
      }
    }
  }
}
