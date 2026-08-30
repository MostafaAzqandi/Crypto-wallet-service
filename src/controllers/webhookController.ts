import type { Request, Response } from "express";
import { Transaction } from "../models/Transaction.js";
import { NotificationService } from "../services/notificationService.js";
import { AppError } from "../utils/AppError.js";

export async function replayWebhook(
  req: Request,
  res: Response,
): Promise<void> {
  const { txHash } = req.params;

  const transaction = await Transaction.findOne({ txHash });

  if (!transaction) {
    throw new AppError("Transaction not found", 404);
  }

  await NotificationService.notifyStatusChange(transaction);

  res.status(200).json({
    status: "success",
    message: "Webhook replay enqueued",
    txHash: transaction.txHash,
    currentStatus: transaction.status,
  });
}
