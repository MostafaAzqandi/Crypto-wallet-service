import type { Document } from "mongoose";
import mongoose, { Schema } from "mongoose";
import type { IAssetConfig} from "../types/index.js";
import { EVM_CHAINS, BLOCKCHAIN_VALUES} from "../types/index.js"; // wherever it's currently defined

export interface IAssetConfigDocument extends IAssetConfig, Document {}
const AssetConfigSchema = new Schema<IAssetConfigDocument>({
  symbol: {
    type: String,
    required: true,
    uppercase: true,
  },
  blockchain: {
    type: String,
    required: true,
    enum: BLOCKCHAIN_VALUES
  },
  type: {
    type: String,
    required: true,
    enum: { values: ["NATIVE", "TOKEN"], message: "type must be NATIVE or TOKEN" },
  },
  contractAddress: {
    type: String,
    default: null,
    set: function (this: IAssetConfigDocument, val: string) {
      if (!val) return val;
      return EVM_CHAINS.includes(this.blockchain) ? val.toLowerCase() : val;
    },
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
    type: Number,
    required: true,
  },
});

// Create a compound index so can't accidentally add the same asset twice on the same chain
AssetConfigSchema.index({ symbol: 1, blockchain: 1 }, { unique: true });

export const AssetConfig = mongoose.model<IAssetConfigDocument>(
  "AssetConfig",
  AssetConfigSchema,
);
