import { Router } from "express";
import { apiRateLimiter } from "../middlewares/rateLimiter.js";
import { validateExchangeAccess } from "../middlewares/auth.js";
import { validate } from "../middlewares/validate.js";
import { replayWebhookParamSchema, replayWebhookRequiredQuerySchema } from "../validators/webhookValidators.js";
import { replayWebhook } from "../controllers/webhookController.js";

export const webhookRouter = Router();

webhookRouter.post(
  "/replay/:txHash",
  apiRateLimiter,
  validateExchangeAccess,
  validate(replayWebhookParamSchema, "params"),
  validate(replayWebhookRequiredQuerySchema, "query"),
  replayWebhook,
);
