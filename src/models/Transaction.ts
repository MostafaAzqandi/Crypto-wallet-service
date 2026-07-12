import { Schema, model, Document } from "mongoose";

export interface ITransaction extends Document {
  txHash: string;
  address: string;
  amount: number;
  asset: "USDT" | "TRX" | "ETH" | "BNB" | "BTC" | "TON" | "SOL";
  blockchain: "TRON" | "ETHEREUM" | "BSC" | "BITCOIN" | "TON" | "SOLANA";
  confirmations: number;
  status: "detected" | "seeding_gas" | "sweeping" | "completed" | "failed";
  createdAt: Date;
  updatedAt: Date;
}

const TransactionSchema = new Schema<ITransaction>(
  {
    txHash: {
      type: String,
      required: true,
      index: true,
    },
    address: {
      type: String,
      required: true,
      index: true,
    },
    amount: {
      type: Number,
      required: true,
    },
    asset: {
      type: String,
      required: true,
      enum: ["USDT", "TRX", "ETH", "BNB", "BTC", "TON", "SOL"],
    },
    blockchain: {
      type: String,
      required: true,
      enum: ["TRON", "ETHEREUM", "BSC", "BITCOIN", "TON", "SOLANA"],
    },
    confirmations: {
      type: Number,
      default: 0,
    },
    status: {
      type: String,
      required: true,
      enum: ["detected", "seeding_gas", "sweeping", "completed", "failed"],
      default: "detected",
    },
  },
  {
    timestamps: true,
  },
);

TransactionSchema.index({ txHash: 1, address: 1 }, { unique: true });

export const Transaction = model<ITransaction>(
  "Transaction",
  TransactionSchema,
);
