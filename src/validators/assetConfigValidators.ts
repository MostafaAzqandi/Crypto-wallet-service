import { z } from "zod";
import { blockchainSchema } from "./commonValidators.js";

export const upsertAssetConfigSchema = z
  .object({
    symbol: z.string().trim().min(1).max(20).toUpperCase(),
    blockchain: blockchainSchema,
    type: z.enum(["NATIVE", "TOKEN"]),
    contractAddress: z.string().trim().nullable().optional(),
    decimals: z.number().int().min(0).max(30),
    minSweepThreshold: z.string().trim().regex(/^\d+(\.\d+)?$/, "minSweepThreshold must be a numeric string"),
    estimatedGasLimit: z.number().int().min(1),
  })
  .refine(
    (data) =>
      data.type === "NATIVE"
        ? data.contractAddress == null
        : Boolean(data.contractAddress),
    {
      message:
        "contractAddress must be null for NATIVE assets and set for TOKEN assets",
    },
  );
