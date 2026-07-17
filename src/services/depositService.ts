import { Wallet } from "../models/Wallet.js";
import { Transaction } from "../models/Transaction.js";
import { queueDepositWebhook } from "./queue/webhookQueue.js";
import { randomUUID } from "crypto";
import { Blockchain, EVM_CHAINS } from "../types/index.js";
import { logger } from "../config/logger.js";

export class DepositService {
  /**
   * Centralized ingestion engine.
   * Decouples raw blockchain parsing from business logic.
   *
   * @param blockchain The blockchain network (e.g., "SOLANA", "BSC")
   * @param address The recipient user's deposit address
   * @param txHash The transaction transaction ID / hash on-chain
   * @param amount The transaction value as a string (to avoid floating-point loss)
   * @param asset The asset symbol (e.g., "USDT", "SOL", "ETH")
   * @param logIndex Unique position in block/tx (prevents duplicate runs for multi-transfer transactions)
   * @param blockNumber Chronological block height (optional for account-polling networks like Solana & TON)
   */
  public static async processDeposit(
    blockchain: Blockchain,
    address: string,
    txHash: string,
    amount: string,
    asset: string,
    logIndex: number,
    blockNumber?: number,
  ): Promise<void> {
    const normalizedAddress = EVM_CHAINS.includes(blockchain)
      ? address.toLowerCase().trim()
      : address.trim();

    try {
      // Verify recipient wallet exists in our system
      const walletRecord = await Wallet.findOne({
        address: normalizedAddress,
        blockchain,
      });

      if (!walletRecord) {
        // Not our customer's address; ignore safely
        return;
      }

      // Persist transaction details
      // If blockNumber is undefined, it won't be appended, avoiding validation errors
      await Transaction.create({
        txHash,
        address: normalizedAddress,
        blockchain,
        amount,
        userId: walletRecord.userId,
        status: "detected",
        asset,
        logIndex,
        ...(blockNumber !== undefined && { blockNumber }),
      });

      // Generated once so it can be logged and reused for correlation
      const eventId = randomUUID();

      // Dispatch payload to the webhook background task queue (e.g., BullMQ)
      await queueDepositWebhook({
        eventId,
        userId: walletRecord.userId,
        blockchain,
        address: normalizedAddress,
        txHash,
        logIndex,
        amount,
        asset,
        ...(blockNumber !== undefined && { blockNumber }),
      });

      logger.info(
        {
          eventId,
          blockchain,
          userId: walletRecord.userId,
          amount,
          asset,
          txHash,
        },
        "deposit ingested",
      );
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === 11000
      ) {
        return;
      }

      logger.error(
        { err: error, blockchain, address: normalizedAddress, txHash },
        "Critical ingestion failure",
      );

      throw error;
    }
  }
}
