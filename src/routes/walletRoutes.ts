import { Router } from "express";
import {
  getOrCreateAddress,
  listUserWallets,
} from "../controllers/walletController.js";
import { validateExchangeAccess, apiRateLimiter } from "../middlewares/auth.js";
import { validate } from "../middlewares/validate.js";
import {
  userIdParamSchema,
  depositAddressSchema,
} from "../validators/walletValidators.js";

const router = Router();

router.post(
  "/deposit-address",
  apiRateLimiter,
  validateExchangeAccess,
  validate(depositAddressSchema),
  getOrCreateAddress,
);

router.get(
  "/:userId",
  apiRateLimiter,
  validateExchangeAccess,
  validate(userIdParamSchema, "params"),
  listUserWallets,
);

export { router as walletRouter };
