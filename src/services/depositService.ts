import { Wallet } from "../models/Wallet.js";
import { Transaction } from "../models/Transaction.js";
import { NotificationService } from "./notificationService.js";
import type { Blockchain} from "../types/index.js";
import { EVM_CHAINS } from "../types/index.js";
import { logger } from "../config/logger.js";
import { depositsDetectedTotal } from "../config/metrics.js";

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
   * @param memo Disambiguates users sharing one on-chain address (TON only - every other chain omits this)
   */
  public static async processDeposit(
    blockchain: Blockchain,
    address: string,
    txHash: string,
    amount: string,
    asset: string,
    logIndex: number,
    blockNumber?: number,
    memo?: string,
  ): Promise<void> {
    const normalizedAddress = EVM_CHAINS.includes(blockchain)
      ? address.toLowerCase().trim()
      : address.trim();

    // Validate amount: must be a non-negative finite number string.
    // Prevents NaN/Infinity from scanners bypassing sweep thresholds.
    const parsedAmount = parseFloat(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
      logger.warn(
        { blockchain, txHash, amount, asset },
        "Deposit rejected: invalid amount",
      );
      return;
    }

    try {
      // Verify recipient wallet exists in our system.
      // For memo-based chains (TON), the address alone is shared across every
      // user - memo is the actual disambiguator, and MUST be included in the
      // lookup or this will silently match an arbitrary wallet on that address.
      const walletQuery: Record<string, unknown> = {
        address: normalizedAddress,
        blockchain,
      };
      if (memo !== undefined) {
        walletQuery.memo = memo;
      }

      const walletRecord = await Wallet.findOne(walletQuery);

      logger.debug({ blockchain, address: normalizedAddress, memo, walletFound: !!walletRecord }, "Deposit wallet lookup result");

      if (!walletRecord) {
        // Not our customer's address (or, for TON, no wallet matches this
        // memo specifically); ignore safely
        return;
      }

      // Persist transaction details
      // If blockNumber is undefined, it won't be appended, avoiding validation errors
      const createdTransaction = await Transaction.create({
        txHash,
        address: normalizedAddress,
        blockchain,
        amount,
        userId: walletRecord.userId,
        status: "detected",
        asset,
        logIndex,
        ...(blockNumber !== undefined && { blockNumber }),
        ...(memo !== undefined && { memo }),
      });

      depositsDetectedTotal.inc({ blockchain, asset });

      await NotificationService.notifyStatusChange(createdTransaction);

      logger.info(
        {
          blockchain,
          userId: walletRecord.userId,
          amount,
          asset,
          txHash,
          ...(memo !== undefined && { memo }),
        },
        "deposit ingested",
      );
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === 11000 &&
        "keyPattern" in error &&
        error.keyPattern &&
        typeof error.keyPattern === "object" &&
        "txHash" in error.keyPattern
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
