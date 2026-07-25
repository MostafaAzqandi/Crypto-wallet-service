import { z } from "zod";

// Mirrors the Blockchain union in types/index.ts — keep these in sync if a
// new chain is ever added (same discipline as EVM_CHAINS elsewhere).
const BLOCKCHAIN_VALUES = ["ETHEREUM", "BSC", "TRON", "BITCOIN", "SOLANA", "TON"] as const;

export const depositAddressSchema = z.object({
  userId: z
    .string()
    .trim()
    .min(1, "userId cannot be empty")
    .max(128, "userId is too long")
    .regex(/^[a-zA-Z0-9_-]+$/, "userId contains invalid characters"),
  blockchain: z.enum(BLOCKCHAIN_VALUES),
});