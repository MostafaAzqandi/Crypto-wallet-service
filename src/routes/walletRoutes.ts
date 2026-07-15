import { Router } from "express";
import { getOrCreateAddress } from "../controllers/walletController.js";
import { validateExchangeAccess, apiRateLimiter } from "../middlewares/auth.js";

const router = Router();

router.post(
  "/deposit-address",
  apiRateLimiter,
  validateExchangeAccess,
  getOrCreateAddress,
);

export { router as walletRouter };
