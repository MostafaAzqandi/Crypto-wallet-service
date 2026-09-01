import { queueDepositWebhook } from "./queue/webhookQueue.js";
import { randomUUID } from "crypto";
import { logger } from "../config/logger.js";
import type { ITransactionDocument } from "../models/Transaction.js";
import { webhookDeliveryTotal } from "../config/metrics.js";
import { AlertService } from "./alertService.js";

export class NotificationService {
  public static async notifyStatusChange(
    tx: ITransactionDocument,
  ): Promise<void> {
    try {
      // Reset before attempting - this is what makes retryMissedNotifications
      // detect a dropped notification for THIS status transition, not just
      // the document's very first one. Without this, a transaction that
      // already notified successfully once (e.g. "detected") stays
      // notifiedAt != null forever, even if a later transition's
      // ("confirmed"/"completed") enqueue silently fails.
      tx.notifiedAt = null;
      await tx.save();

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

      webhookDeliveryTotal.inc({ status: tx.status, result: "success" });
    } catch (err) {
      logger.error(
        { err, txHash: tx.txHash, status: tx.status },
        "Webhook enqueue failed - notification may be missing",
      );
      webhookDeliveryTotal.inc({ status: tx.status, result: "failure" });
      // Left with notifiedAt: null - see NotificationService.retryMissedNotifications
    }
  }

  /**
   * Finds transactions whose status was persisted but whose webhook never
   * confirmed as enqueued (notifiedAt is still null), and retries them.
   * Safe to call periodically - enqueueing is idempotent by job ID, so a
   * transaction that actually did notify successfully but failed only on
   * the notifiedAt save afterward won't cause a duplicate delivery.
   */
  public static async retryMissedNotifications(): Promise<void> {
    const { Transaction } = await import("../models/Transaction.js");

    const missed = await Transaction.find({
      status: { $in: ["detected", "confirmed", "failed", "completed"] },
      notifiedAt: null,
    });

    if (missed.length === 0) {
      AlertService.resolve("notification_backlog");
      return;
    }

    logger.info(
      { count: missed.length },
      "Retrying missed webhook notifications",
    );

    const backlogThreshold =
      Number(process.env.NOTIFICATION_BACKLOG_ALERT_THRESHOLD) || 20;
    if (missed.length > backlogThreshold) {
      await AlertService.fire(
        "notification_backlog",
        `${missed.length} status changes awaiting webhook delivery - exchange webhook endpoint may be down`,
        { count: missed.length, threshold: backlogThreshold },
      );
    }

    for (const tx of missed) {
      try {
        await this.notifyStatusChange(tx);
      } catch (err) {
        logger.error(
          { err, txHash: tx.txHash },
          "Retry notification failed - continuing with remaining",
        );
      }
    }
  }
}
