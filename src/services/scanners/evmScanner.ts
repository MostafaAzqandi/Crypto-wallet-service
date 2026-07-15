import { ethers, TransactionResponse } from "ethers";
import { redisClient } from "../../config/redis.js";
import { Wallet } from "../../models/Wallet.js";
import { Transaction } from "../../models/Transaction.js";
import { queueDepositWebhook } from "../queue/webhookQueue.js";
import { randomUUID } from "crypto";
import { IBlockchainScanner, Blockchain } from "../../types/index.js";
import { AssetConfig } from "../../models/AssetConfig.js"; // Importing dynamic configuration

const ERC20_TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");

export class EvmScanner implements IBlockchainScanner {
  // Enforce the strict types defined in your types file
  public blockchain: Blockchain;
  private provider: ethers.JsonRpcProvider;
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private currentBlock: number = 0;

  // Dynamic memory cache for supported tokens (updated on start/interval)
  private supportedTokens: Map<string, { symbol: string; decimals: number }> =
    new Map();

  constructor(rpcUrl: string, blockchain: "ETHEREUM" | "BSC") {
    this.provider = new ethers.JsonRpcProvider(rpcUrl);
    this.blockchain = blockchain;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.hasError = false;

    try {
      // 1. Warm up supported tokens for this specific network from the database
      await this.syncSupportedTokens();

      // 2. Fetch start block height
      this.currentBlock = await this.provider.getBlockNumber();

      // Kick off processing loop safely in background (do not await)
      this.loop();
    } catch (err) {
      console.error(
        `[${this.blockchain} SCANNER] Failed to initialize startup sequence:`,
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

  // Matching your interface requirements exactly!
  public status(): "running" | "stopped" | "error" {
    if (this.hasError) return "error";
    return this.isRunning ? "running" : "stopped";
  }

  /**
   * Fetches active token parameters directly from our configuration models
   */
  private async syncSupportedTokens(): Promise<void> {
    const tokens = await AssetConfig.find({
      blockchain: this.blockchain,
      type: "TOKEN",
    });

    this.supportedTokens.clear();
    for (const token of tokens) {
      if (token.contractAddress) {
        this.supportedTokens.set(token.contractAddress.toLowerCase(), {
          symbol: token.symbol,
          decimals: token.decimals,
        });
      }
    }
  }

  private async loop(): Promise<void> {
    const abiCoder = ethers.AbiCoder.defaultAbiCoder();

    while (this.isRunning) {
      try {
        const latest = await this.provider.getBlockNumber();

        // Wait gracefully if we are caught up to head
        if (this.currentBlock > latest) {
          await new Promise((r) => setTimeout(r, 4000));
          continue;
        }

        // Prefetch full block transactions to avoid individual RPC calls for every Tx
        const block = await this.provider.getBlock(this.currentBlock, true);

        if (block && block.prefetchedTransactions) {
          for (const rawTx of block.prefetchedTransactions) {
            // Type-guard checks for robust Ethers transaction objects
            if (rawTx && typeof rawTx !== "string") {
              const tx = rawTx as TransactionResponse;
              await this.checkNativeDeposit(tx);
            }
          }
          await this.checkTokenDeposits(this.currentBlock, abiCoder);
        }

        this.currentBlock++;
        this.hasError = false; // Clear any previous error states upon successful process
      } catch (err) {
        console.error(
          `[${this.blockchain} SCANNER] Error on block #${this.currentBlock}:`,
          err,
        );
        this.hasError = true;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  private async checkNativeDeposit(tx: TransactionResponse): Promise<void> {
    if (!tx.to || tx.value === 0n) return;

    const addressLower = tx.to.toLowerCase();
    const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;

    const isUserWallet = await redisClient.sIsMember(redisKey, addressLower);
    if (!isUserWallet) return;

    await this.ingest(
      addressLower,
      tx.hash,
      ethers.formatEther(tx.value),
      "NATIVE",
      0, // Native transactions have no logIndex (0 default)
    );
  }

  private async checkTokenDeposits(
    blockNumber: number,
    abiCoder: ethers.AbiCoder,
  ): Promise<void> {
    const logs = await this.provider.getLogs({
      fromBlock: blockNumber,
      toBlock: blockNumber,
      topics: [ERC20_TRANSFER_TOPIC],
    });

    for (const log of logs) {
      // Transfer logs require address topics (from, to) at indexes 1 and 2
      if (!log.topics[1] || !log.topics[2]) continue;

      const contractLower = log.address.toLowerCase();

      // Step 1: Ensure it's a contract address/token we are actually tracking
      const tokenConfig = this.supportedTokens.get(contractLower);
      if (!tokenConfig) continue;

      // Step 2: Decode recipient address from the second topic
      const cleanAddress = "0x" + log.topics[2].slice(26);
      const addressLower = cleanAddress.toLowerCase();

      // Step 3: Verify if target recipient belongs to our platform users
      const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
      const isUserWallet = await redisClient.sIsMember(redisKey, addressLower);

      if (isUserWallet) {
        // Safe decoding of raw transfer value
        const decoded = abiCoder.decode(["uint256"], log.data);
        const rawValue: bigint = decoded[0];

        // Format dynamic amount based on database configured decimals
        const amount = ethers.formatUnits(rawValue, tokenConfig.decimals);

        await this.ingest(
          addressLower,
          log.transactionHash,
          amount,
          tokenConfig.symbol,
          log.index, // Pass actual log index to prevent race conflicts for identical block sweeps
        );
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

      // Matches your Webhook payload requirement exactly!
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
      // DB compound unique index (txHash + logIndex) automatically squashes duplicate ingests safely
    }
  }
}
