// src/validators/webhookValidators.ts
import { z } from "zod";

export const replayWebhookParamSchema = z.object({
  txHash: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9]+$/),
});

export const replayWebhookQuerySchema = z.object({
  userId: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).optional(),
});

export const replayWebhookRequiredQuerySchema = z.object({
  userId: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
});