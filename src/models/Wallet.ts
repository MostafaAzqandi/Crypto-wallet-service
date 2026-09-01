import type { Document } from "mongoose";
import mongoose, { Schema } from "mongoose";
import type { Blockchain} from "../types/index.js";
import { EVM_CHAINS } from "../types/index.js";

export interface IWalletDocument extends Document {
  userId: string;
  blockchain: Blockchain;
  address: string;
  memo?: string; // Stored as a string (can be a unique numeric ID like "4820194")
  derivationIndex: number; // For non-memo chains (or the index used to derive the central TON wallet itself)
  createdAt: Date;
}

const WalletSchema = new Schema<IWalletDocument>(
  {
    userId: { type: String, required: true },
    blockchain: {
      type: String,
      required: true,
      uppercase: true,
      enum: { values: ["BITCOIN", "ETHEREUM", "BSC", "TRON", "SOLANA", "TON"], message: "blockchain must be BITCOIN, ETHEREUM, BSC, TRON, SOLANA, or TON" },
    },
    address: {
      type: String,
      required: true,
      trim: true,
      set: function (val: string) {
        const chain = this.blockchain as Blockchain | undefined;
        if (chain && EVM_CHAINS.includes(chain)) {
          return val.toLowerCase();
        }
        return val;
      },
    },
    memo: { type: String, default: null, index: true },
    derivationIndex: { type: Number, required: true },
  },
  { timestamps: true },
);

// need a unique constraint that supports both models:
// For normal chains: Address must be unique per blockchain.
// For TON (Memo strategy): The combination of Address + Memo must be unique per blockchain.
WalletSchema.index({ blockchain: 1, address: 1, memo: 1 }, { unique: true });
WalletSchema.index({ userId: 1, blockchain: 1 }, { unique: true });

export const Wallet = mongoose.model<IWalletDocument>("Wallet", WalletSchema);
