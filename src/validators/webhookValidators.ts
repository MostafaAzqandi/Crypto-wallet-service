// src/validators/webhookValidators.ts
import { z } from "zod";

export const replayWebhookParamSchema = z.object({
  txHash: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9]+$/),
});