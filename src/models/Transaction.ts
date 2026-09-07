import type { Document } from "mongoose";
import mongoose, { Schema } from "mongoose";
import type { Blockchain, TransactionStatus } from "../types/index.js";

export interface ITransactionDocument extends Document {
  txHash: string;
  logIndex: number;
  address: string;
  memo?: string; // Capture the incoming memo
  blockchain: Blockchain;
  amount: string;
  userId: string;
  status: TransactionStatus;
  asset: string;
  blockNumber?: number;
  notifiedAt: Date | null;
  createdAt: Date;
}

const TransactionSchema = new Schema<ITransactionDocument>(
  {
    txHash: { type: String, required: true, trim: true, index: true },
    logIndex: { type: Number, required: true, default: 0 },
    address: { type: String, required: true, index: true }, // Keep original case for TON central address
    memo: { type: String, default: null, index: true },
    blockchain: {
      type: String,
      required: true,
      uppercase: true,
      enum: { values: ["BITCOIN", "ETHEREUM", "BSC", "TRON", "SOLANA", "TON"], message: "blockchain must be BITCOIN, ETHEREUM, BSC, TRON, SOLANA, or TON" },
    },
    amount: { type: String, required: true },
    userId: { type: String, required: true, index: true },
    status: {
      type: String,
      required: true,
      default: "detected",
      enum: { values: ["detected", "confirmed", "seeding_gas", "completed", "failed"], message: "status must be detected, confirmed, seeding_gas, completed, or failed" },
    },
    asset: { type: String, required: true, uppercase: true },
    blockNumber: { type: Number },
    notifiedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// Idempotency: Protects against processing the same tx twice.
// For TON, this ensures the specific combination of txHash and the matched memo is locked down.
TransactionSchema.index(
  { txHash: 1, address: 1, logIndex: 1, memo: 1 },
  { unique: true },
);

// Performance: Confirmation tracker and sweep scheduler query by status frequently.
TransactionSchema.index({ status: 1, createdAt: 1 });

export const Transaction = mongoose.model<ITransactionDocument>(
  "Transaction",
  TransactionSchema,
);
