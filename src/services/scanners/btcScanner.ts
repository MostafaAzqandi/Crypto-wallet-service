import { redisClient } from "../../config/redis.js";
import { Wallet } from "../../models/Wallet.js";
import { Transaction } from "../../models/Transaction.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { queueDepositWebhook } from "../queue/webhookQueue.js";
import { randomUUID } from "crypto";
import { IBlockchainScanner, Blockchain } from "../../types/index.js";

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
      // Warm up standard config rules
      await this.syncSupportedTokens();

      // Fetch block count height via Bitcoin Node RPC calls (JSON-RPC)
      this.currentBlock = await this.getRpcBlockCount();

      // Run background task thread
      this.loop();
    } catch (err) {
      console.error(
        `[BITCOIN SCANNER] Failed to initialize startup sequence:`,
        err,
      );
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
      throw new Error(`BTC RPC error: ${JSON.stringify(data.error)}`);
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
        this.hasError = false;
      } catch (err) {
        console.error(
          `[BITCOIN SCANNER] Error on block #${this.currentBlock}:`,
          err,
        );
        this.hasError = true;
        await new Promise((r) => setTimeout(r, 10000));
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

          // Use output index vout.n as logIndex to allow multiple UTXO outputs to same user in one Tx
          await this.ingest(
            destinationAddress,
            txHash,
            amount,
            nativeConfig.symbol,
            vout.n,
          );
        }
      }
    }
  }

  private async ingest(
    address: string,
    txHash: string,
    amount: string,
    asset: string,
    logIndex: number,
  ): Promise<void> {
    try {
      const walletRecord = await Wallet.findOne({
        address,
        blockchain: this.blockchain,
      });
      if (!walletRecord) return;

      await Transaction.create({
        txHash,
        address,
        blockchain: this.blockchain,
        amount,
        userId: walletRecord.userId,
        status: "detected",
        asset,
        logIndex,
      });

      await queueDepositWebhook({
        eventId: randomUUID(),
        userId: walletRecord.userId,
        blockchain: this.blockchain,
        address,
        txHash,
        logIndex,
        amount,
        asset,
      });
    } catch (e) {
      // Squashed duplicates safely
    }
  }
}
