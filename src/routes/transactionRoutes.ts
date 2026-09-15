import { Router } from "express";
import { validateExchangeAccess} from "../middlewares/auth.js";
import { apiRateLimiter } from "../middlewares/rateLimiter.js"
import { validate } from "../middlewares/validate.js";
import {
  userIdParamSchema,
  txHashParamSchema,
  paginationQuerySchema,
  requiredUserIdQuerySchema,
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
  validate(requiredUserIdQuerySchema, "query"),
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
