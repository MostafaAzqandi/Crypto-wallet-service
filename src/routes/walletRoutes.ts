import { Router } from "express";
import { getOrCreateAddress } from "../controllers/walletController.js";
import { validateExchangeAccess, apiRateLimiter } from "../middlewares/auth.js";
import { validate } from "../middlewares/validate.js";
import { depositAddressSchema } from "../validators/walletValidators.js";

const router = Router();

router.post(
  "/deposit-address",
  apiRateLimiter,
  validateExchangeAccess,
  validate(depositAddressSchema),
  getOrCreateAddress,
);

export { router as walletRouter };
