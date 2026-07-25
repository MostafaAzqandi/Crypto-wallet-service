import { queueDepositWebhook } from "./queue/webhookQueue.js";
import { randomUUID } from "crypto";
import { logger } from "../config/logger.js";
import { ITransactionDocument } from "../models/Transaction.js";

export class NotificationService {
  public static async notifyStatusChange(tx: ITransactionDocument): Promise<void> {
    try {
      await queueDepositWebhook({
        eventId: randomUUID(),
        userId: tx.userId,
        blockchain: tx.blockchain,
        address: tx.address,
        txHash: tx.txHash,
        logIndex: tx.logIndex,
        amount: tx.amount,
        asset: tx.asset,
        blockNumber: tx.blockNumber,
        status: tx.status,
      });

      tx.notifiedAt = new Date();
      await tx.save();
    } catch (err) {
      logger.error(
        { err, txHash: tx.txHash, status: tx.status },
        "Webhook enqueue failed - notification may be missing",
      );
      // Left with notifiedAt: null — see NotificationService.retryMissedNotifications
    }
  }

  /**
   * Finds transactions whose status was persisted but whose webhook never
   * confirmed as enqueued (notifiedAt is still null), and retries them.
   * Safe to call periodically — enqueueing is idempotent by job ID, so a
   * transaction that actually did notify successfully but failed only on
   * the notifiedAt save afterward won't cause a duplicate delivery.
   */
  public static async retryMissedNotifications(): Promise<void> {
    const { Transaction } = await import("../models/Transaction.js");

    const missed = await Transaction.find({
      status: { $in: ["confirmed", "failed", "completed"] },
      notifiedAt: null,
    });

    if (missed.length === 0) return;

    logger.info({ count: missed.length }, "Retrying missed webhook notifications");

    for (const tx of missed) {
      await this.notifyStatusChange(tx);
    }
  }
}