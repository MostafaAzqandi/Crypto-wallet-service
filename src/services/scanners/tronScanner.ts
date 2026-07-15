import { redisClient } from "../../config/redis.js";
import { Wallet } from "../../models/Wallet.js";
import { Transaction } from "../../models/Transaction.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { queueDepositWebhook } from "../queue/webhookQueue.js";
import { randomUUID } from "crypto";
import { IBlockchainScanner, Blockchain } from "../../types/index.js";
import crypto from "crypto";
import bs58 from "bs58";

export class TronScanner implements IBlockchainScanner {
  public blockchain: Blockchain = "TRON";
  private rpcUrl: string;
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private currentBlock: number = 0;

  // Dynamic memory cache for supported tokens
  private supportedTokens: Map<string, { symbol: string; decimals: number }> =
    new Map();

  constructor(rpcUrl: string) {
    this.rpcUrl = rpcUrl;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.hasError = false;

    try {
      // 1. Warm up supported tokens for TRON from the database
      await this.syncSupportedTokens();

      // 2. Fetch current block height
      this.currentBlock = await this.getLatestBlockNumber();

      // Kick off processing loop safely in the background
      this.loop();
    } catch (err) {
      console.error(
        `[TRON SCANNER] Failed to initialize startup sequence:`,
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

  private async getLatestBlockNumber(): Promise<number> {
    const res = await fetch(`${this.rpcUrl}/wallet/getnowblock`);
    const data: any = await res.json();
    if (!data?.block_header?.raw_data?.number) {
      throw new Error("Invalid block structure returned from TRON RPC");
    }
    return data.block_header.raw_data.number;
  }

  private async loop(): Promise<void> {
    while (this.isRunning) {
      try {
        const latest = await this.getLatestBlockNumber();
        if (this.currentBlock > latest) {
          await new Promise((r) => setTimeout(r, 4000));
          continue;
        }

        const res = await fetch(`${this.rpcUrl}/wallet/getblockbynum`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ num: this.currentBlock }),
        });
        const block: any = await res.json();

        if (block && block.transactions) {
          for (
            let txIndex = 0;
            txIndex < block.transactions.length;
            txIndex++
          ) {
            await this.processTronTransaction(
              block.transactions[txIndex],
              txIndex,
            );
          }
        }

        this.currentBlock++;
        this.hasError = false;
      } catch (err) {
        console.error(
          `[TRON SCANNER] Error on block #${this.currentBlock}:`,
          err,
        );
        this.hasError = true;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  private async processTronTransaction(
    tx: any,
    txIndex: number,
  ): Promise<void> {
    const txID = tx.txID;
    const contract = tx.raw_data?.contract?.[0];
    if (!contract) return;

    const contractType = contract.type;
    const value = contract.parameter?.value;

    // 1. Native TRX Transfers
    if (contractType === "TransferContract") {
      try {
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
            const amount = (
              Number(value.amount) / Math.pow(10, nativeConfig.decimals)
            ).toString();
            await this.ingest(
              toAddressBase58,
              txID,
              amount,
              nativeConfig.symbol,
              0,
            );
          }
        }
      } catch (e) {
        console.error(
          `[TRON SCANNER] Failed TRX processing for tx ${txID}:`,
          e,
        );
      }
    }

    // 2. Smart Contract Calls (TRC20 Tokens)
    if (contractType === "TriggerSmartContract") {
      try {
        const contractAddress = this.convertHexToBase58(value.contract_address);
        const dataHex = value.data;

        // Check if method is standard transfer(address,uint256) -> a9059cbb
        if (dataHex && dataHex.startsWith("a9059cbb")) {
          const tokenConfig = this.supportedTokens.get(contractAddress);
          if (!tokenConfig) return;

          const targetAddressHex = "41" + dataHex.slice(32, 72);
          const targetAddressBase58 = this.convertHexToBase58(targetAddressHex);

          const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
          const isTracked = await redisClient.sIsMember(
            redisKey,
            targetAddressBase58,
          );

          if (isTracked) {
            const rawAmountHex = dataHex.slice(72, 136);
            const rawAmount = parseInt(rawAmountHex, 16);
            const amount = (
              rawAmount / Math.pow(10, tokenConfig.decimals)
            ).toString();

            await this.ingest(
              targetAddressBase58,
              txID,
              amount,
              tokenConfig.symbol,
              txIndex,
            );
          }
        }
      } catch (e) {
        console.error(
          `[TRON SCANNER] Failed TRC20 processing for tx ${txID}:`,
          e,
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
      // Duplicates squashed automatically
    }
  }
}
