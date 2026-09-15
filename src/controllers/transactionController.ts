import type { Request, Response } from "express";
import { Transaction } from "../models/Transaction.js";
import { AppError } from "../utils/AppError.js";

export async function listUserTransactions(
  req: Request,
  res: Response,
): Promise<void> {
  const { userId } = req.params;
  const { page, limit, blockchain, status } = req.query as unknown as {
    page: number;
    limit: number;
    blockchain?: string;
    status?: string;
  };

  const filter: Record<string, unknown> = { userId };
  if (blockchain) filter.blockchain = blockchain;
  if (status) filter.status = status;

  const [transactions, total] = await Promise.all([
    Transaction.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Transaction.countDocuments(filter),
  ]);

  res.status(200).json({
    userId,
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
    transactions: transactions.map((tx) => ({
      txHash: tx.txHash,
      blockchain: tx.blockchain,
      address: tx.address,
      amount: tx.amount,
      asset: tx.asset,
      status: tx.status,
      blockNumber: tx.blockNumber,
      createdAt: tx.createdAt,
    })),
  });
}

export async function getTransactionByHash(
  req: Request,
  res: Response,
): Promise<void> {
  const { txHash } = req.params;
  const { userId } = req.query as { userId?: string };

  if (!userId) throw new AppError("userId query parameter is required", 400);

  const transaction = await Transaction.findOne({ txHash, userId });

  if (!transaction) {
    throw new AppError("Transaction not found", 404);
  }

  res.status(200).json({
    txHash: transaction.txHash,
    blockchain: transaction.blockchain,
    address: transaction.address,
    userId: transaction.userId,
    amount: transaction.amount,
    asset: transaction.asset,
    status: transaction.status,
    logIndex: transaction.logIndex,
    blockNumber: transaction.blockNumber,
    createdAt: transaction.createdAt,
  });
}
