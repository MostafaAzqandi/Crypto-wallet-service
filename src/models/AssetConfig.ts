import { Schema, model } from "mongoose";
import { IAssetConfig } from "../types/index.js"; // Pulls in core interface!

const AssetConfigSchema = new Schema<IAssetConfig>({
  symbol: {
    type: String,
    required: true,
    uppercase: true,
  },
  blockchain: {
    type: String,
    required: true,
    enum: ["ETHEREUM", "BSC", "TRON", "BITCOIN", "SOLANA", "TON"], // Enforces exact Blockchain type
  },
  type: {
    type: String,
    required: true,
    enum: ["NATIVE", "TOKEN"],
  },
  contractAddress: {
    type: String,
    default: null,
    lowercase: true, // Keeps EVM contract address comparisons perfectly consistent
  },
  decimals: {
    type: Number,
    required: true,
  },
  minSweepThreshold: {
    type: String,
    required: true,
  },
  estimatedGasLimit: {
    type: Schema.Types.Mixed, // Allows BigInt or large numeric storage
    required: true,
  },
});

// Create a compound index so can't accidentally add the same asset twice on the same chain
AssetConfigSchema.index({ symbol: 1, blockchain: 1 }, { unique: true });

export const AssetConfig = model<IAssetConfig>(
  "AssetConfig",
  AssetConfigSchema,
);
