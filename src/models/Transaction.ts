import { Schema, model } from "mongoose";

// Ensure your interface includes userId if you are using one:
export interface ITransaction {
  txHash: string;
  address: string;
  blockchain: string;
  amount: string;
  userId: string; // <--- Add this to your type/interface if present
  status: "detected" | "seeding_gas" | "sweeping" | "completed" | "failed";
}

const transactionSchema = new Schema<ITransaction>({
  txHash: { type: String, required: true, lowercase: true },
  address: { type: String, required: true, lowercase: true },
  blockchain: { type: String, required: true },
  amount: { type: String, required: true },
  userId: { type: String, required: true, index: true }, // <--- ADD THIS LINE HERE
  status: {
    type: String,
    required: true,
    enum: ["detected", "seeding_gas", "sweeping", "completed", "failed"],
  },
});

// Compound unique index to prevent double-crediting
transactionSchema.index({ txHash: 1, address: 1 }, { unique: true });

export const Transaction = model<ITransaction>(
  "Transaction",
  transactionSchema,
);
