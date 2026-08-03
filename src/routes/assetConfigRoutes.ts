import { Router } from "express";
import { apiRateLimiter } from "../middlewares/rateLimiter.js";
import { validateExchangeAccess } from "../middlewares/auth.js";
import { validate } from "../middlewares/validate.js";
import { upsertAssetConfigSchema } from "../validators/assetConfigValidators.js";
import {
  upsertAssetConfig,
  listAssetConfigs,
} from "../controllers/assetConfigController.js";
import { optionalBlockchainQuerySchema } from "../validators/commonValidators.js";

export const assetConfigRouter = Router();

assetConfigRouter.get(
  "/",
  apiRateLimiter,
  validateExchangeAccess,
  validate(optionalBlockchainQuerySchema, "query"),
  listAssetConfigs,
);
assetConfigRouter.post(
  "/",
  apiRateLimiter,
  validateExchangeAccess,
  validate(upsertAssetConfigSchema),
  upsertAssetConfig,
);
