import { z } from "zod";
import { blockchainSchema } from "./commonValidators.js";

export const depositAddressSchema = z.object({
  userId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+$/),
  blockchain: blockchainSchema,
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
  txHash: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9]+$/),
});

export const optionalUserIdQuerySchema = z.object({
  userId: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).optional(),
});

export const requiredUserIdQuerySchema = z.object({
  userId: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
});

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  blockchain: blockchainSchema.optional(),
  status: z
    .enum(["detected", "confirmed", "seeding_gas", "completed", "failed"])
    .optional(),
});
