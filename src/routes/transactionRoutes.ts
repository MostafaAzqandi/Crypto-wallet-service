import { Router } from "express";
import { validateExchangeAccess, apiRateLimiter } from "../middlewares/auth.js";
import { validate } from "../middlewares/validate.js";
import {
  userIdParamSchema,
  txHashParamSchema,
  paginationQuerySchema,
} from "../validators/walletValidators.js";
import {
  listUserTransactions,
  getTransactionByHash,
} from "../controllers/transactionController.js";

export const transactionRouter = Router();

transactionRouter.get(
  "/tx/:txHash",
  apiRateLimiter,
  validateExchangeAccess,
  validate(txHashParamSchema, "params"),
  getTransactionByHash,
);

transactionRouter.get(
  "/:userId",
  apiRateLimiter,
  validateExchangeAccess,
  validate(userIdParamSchema, "params"),
  validate(paginationQuerySchema, "query"),
  listUserTransactions,
);
