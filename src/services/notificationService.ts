import { queueDepositWebhook } from "./queue/webhookQueue.js";
import { randomUUID } from "crypto";
import { logger } from "../config/logger.js";
import { ITransactionDocument } from "../models/Transaction.js"; // adjust to your actual exported type

export class NotificationService {
  /**
   * Notifies the exchange backend of a transaction's current status
   * (detected / confirmed / failed / completed / TODO: seeding_gas). Never throws — a webhook
   * failure is logged, not propagated, so it can't block or corrupt the
   * caller's own state transition. See notifiedAt note below for the
   * recovery gap this still leaves open.
   */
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
    } catch (err) {
      logger.error(
        { err, txHash: tx.txHash, status: tx.status },
        "Webhook enqueue failed - notification may be missing",
      );
      // TODO: no retry path exists for this today. A `notifiedAt` field on
      // Transaction, set only on successful enqueue, would let a future
      // pass detect "status changed but never notified" and retry —
      // worth adding before this runs unattended in production.
    }
  }
}