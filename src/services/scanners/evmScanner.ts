import { ethers } from "ethers";
import { redisClient } from "../../config/redis.js"; // Your main native Redis client instance
import { Transaction } from "../../models/Transaction.js";
import { Wallet } from "../../models/Wallet.js";
import { queueDepositWebhook } from "../queue/webhookQueue.js";
import { randomUUID } from "crypto";

export class EvmScanner {
  private provider: ethers.JsonRpcProvider;
  private blockchain: "ETHEREUM" | "BSC" = "ETHEREUM";
  private isRunning = false;

  constructor(rpcUrl: string, network: "ETHEREUM" | "BSC" = "ETHEREUM") {
    this.provider = new ethers.JsonRpcProvider(rpcUrl);
    this.blockchain = network;
  }

  public async startLoop(): Promise<void> {
    this.isRunning = true;
    console.log(
      `[Scanner] Initializing ${this.blockchain} ingestion monitoring daemon...`,
    );

    while (this.isRunning) {
      try {
        // 1. Recover last tracked cursor point from Redis cache state
        const lastBlockKey = `scanner:last_block:${this.blockchain.toLowerCase()}`;
        let targetBlockStr = await redisClient.get(lastBlockKey);
        let targetBlock = targetBlockStr
          ? parseInt(targetBlockStr, 10) + 1
          : await this.provider.getBlockNumber();

        const currentChainHeight = await this.provider.getBlockNumber();

        // Stay safe: Maintain a 3-block finality lag cushion to handle minor micro-reorgs smoothly
        if (targetBlock > currentChainHeight - 3) {
          await new Promise((resolve) => setTimeout(resolve, 5000)); // Sleep 5s waiting for next validation block
          continue;
        }

        console.log(
          `[Scanner] Processing ${this.blockchain} block: ${targetBlock}`,
        );
        const block = await this.provider.getBlock(targetBlock, true); // Prefetch block with hydrated transactions

        if (block && block.prefetchedTransactions) {
          for (const tx of block.prefetchedTransactions) {
            await this.inspectTransaction(tx, targetBlock);
          }
        }

        // 2. Safely increment our synced block tracker state in Redis
        await redisClient.set(lastBlockKey, targetBlock.toString());
      } catch (loopError: any) {
        console.error(
          `[Scanner Error] Loop disruption on ${this.blockchain}:`,
          loopError.message,
        );
        await new Promise((resolve) => setTimeout(resolve, 10000)); // Delay loop execution window on network error
      }
    }
  }

  private async inspectTransaction(
    tx: ethers.TransactionResponse,
    blockNumber: number,
  ): Promise<void> {
    if (!tx.to) return; // Discard raw contract creations

    const addressCacheKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
    const tokenWhitelistKey = `scanner:whitelist:${this.blockchain.toLowerCase()}`;

    // --- CASE A: Native Asset Transfers (ETH/BNB) ---
    const isOurUserAddress = await redisClient.sIsMember(
      addressCacheKey,
      tx.to.toLowerCase(),
    );
    if (isOurUserAddress && tx.value > 0n) {
      await this.processConfirmedDeposit(
        tx.to,
        tx.hash,
        ethers.formatEther(tx.value),
        "NATIVE",
      );
      return;
    }

    // --- CASE B: Token Asset Transfers (ERC20 / Smart Contract Routing) ---
    // Standard ERC20 Transfer Function Selector signature hash checking: transfer(address,uint256) -> "0xa9059cbb"
    if (tx.data.startsWith("0xa9059cbb")) {
      const isWhitelistedToken = await redisClient.sIsMember(
        tokenWhitelistKey,
        tx.to.toLowerCase(),
      );
      if (!isWhitelistedToken) return; // Drop unrecognized/scam tokens instantly

      try {
        // Decode payload variables safely using internal interface structures
        const abiCoder = ethers.AbiCoder.defaultAbiCoder();
        // Skip first 4 bytes (method selector identifier), decode remaining variables
        const decoded = abiCoder.decode(
          ["address", "uint256"],
          ethers.dataSlice(tx.data, 4),
        );
        const recipientAddress = decoded[0] as string;
        const rawAmount = decoded[1] as bigint;

        const isTokenTargetOurs = await redisClient.sIsMember(
          addressCacheKey,
          recipientAddress.toLowerCase(),
        );
        if (isTokenTargetOurs) {
          // Standardize decimals as required depending on currency tokens (Example uses basic standard 18)
          const formattedAmount = ethers.formatUnits(rawAmount, 18);
          await this.processConfirmedDeposit(
            recipientAddress,
            tx.hash,
            formattedAmount,
            "TOKEN",
            tx.to,
          );
        }
      } catch {
        // Drop faulty transaction structures gracefully
      }
    }
  }

  private async processConfirmedDeposit(
    address: string,
    txHash: string,
    amount: string,
    asset: "NATIVE" | "TOKEN",
    tokenContract?: string,
  ): Promise<void> {
    const lockKey = `tx:processing:${txHash.toLowerCase()}:${address.toLowerCase()}`;

    // 1. IDEMPOTENCY GUARD: Acquire quick lock in Redis with 5 min timeout window
    const acquiredLock = await redisClient.set(lockKey, "LOCKED", {
      NX: true,
      EX: 300,
    });
    if (!acquiredLock) return; // Discard thread, block is already being executed elsewhere

    try {
      // 2. Fetch corresponding mapping identifier configuration from Database
      const walletRecord = await Wallet.findOne({
        address: { $regex: new RegExp(`^${address}$`, "i") },
        blockchain: this.blockchain,
      });
      if (!walletRecord) return;

      // 3. Document permanently into MongoDB using compound unique index configuration protection
      await Transaction.create({
        txHash: txHash.toLowerCase(),
        address: address.toLowerCase(),
        blockchain: this.blockchain,
        amount,
        userId: walletRecord.userId,
        status: "detected",
      });

      // 4. Fire persistent job execution context directly into BullMQ framework
      await queueDepositWebhook({
        eventId: randomUUID(),
        userId: walletRecord.userId,
        blockchain: this.blockchain,
        address,
        txHash,
        amount,
        asset,
        tokenContract,
      });
    } catch (dbError: any) {
      if (dbError.code === 11000) {
        console.warn(
          `[Scanner] Duplicate transaction drop recorded for: ${txHash}`,
        );
        return; // Safe exit point, database unique index preserved validation layers
      }
      throw dbError;
    }
  }
}
