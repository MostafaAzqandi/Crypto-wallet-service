import mongoose, { Schema } from "mongoose";
import type { Document } from "mongoose";

export interface IScannerCursorDocument extends Document {
  key: string;
  value: string;
  updatedAt: Date;
}

const ScannerCursorSchema = new Schema<IScannerCursorDocument>(
  {
    key: { type: String, required: true, unique: true, index: true },
    value: { type: String, required: true },
  },
  { timestamps: true },
);

export const ScannerCursor = mongoose.model<IScannerCursorDocument>(
  "ScannerCursor",
  ScannerCursorSchema,
);
