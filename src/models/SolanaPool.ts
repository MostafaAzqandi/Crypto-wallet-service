import type { Document } from "mongoose";
import { Schema, model } from "mongoose";

export interface ISolanaPoolDocument extends Document {
  address: string;
  derivationIndex: number;
  isAllocated: boolean;
  assignedToUser: string | null;
  allocatedAt: Date | null;
}

const SolanaPoolSchema = new Schema<ISolanaPoolDocument>({
  address: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
  derivationIndex: {
    type: Number,
    required: true,
    unique: true,
  },
  isAllocated: {
    type: Boolean,
    default: false,
    index: true,
  },
  assignedToUser: {
    type: String,
    default: null,
    index: true,
  },
  allocatedAt: {
    type: Date,
    default: null,
  },
});

SolanaPoolSchema.pre("save", function () {
  if (this.isAllocated === false && this.assignedToUser !== null) {
    this.invalidate("assignedToUser", "assignedToUser must be null when isAllocated is false");
  }
  if (this.isAllocated === true && this.assignedToUser === null) {
    this.invalidate("assignedToUser", "assignedToUser must not be null when isAllocated is true");
  }
});

export const SolanaPool = model<ISolanaPoolDocument>("SolanaPool", SolanaPoolSchema);
