import { z } from "zod";
import { BLOCKCHAIN_VALUES, TransactionStatus } from "../types/index.js";

export const depositAddressSchema = z.object({
  userId: z
    .string()
    .trim()
    .min(1, "userId cannot be empty")
    .max(128, "userId is too long")
    .regex(/^[a-zA-Z0-9_-]+$/, "userId contains invalid characters"),
  blockchain: z.enum(BLOCKCHAIN_VALUES),
});

export const userIdParamSchema = z.object({
  userId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+$/),
});

export const txHashParamSchema = z.object({
  txHash: z.string().trim().min(1).max(128),
});

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  blockchain: z.enum(BLOCKCHAIN_VALUES).optional(),
  status: z
    .enum(["detected", "confirmed", "seeding_gas", "completed", "failed"])
    .optional(),
});
