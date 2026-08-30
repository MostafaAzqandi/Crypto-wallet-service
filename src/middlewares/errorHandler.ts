import type { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/AppError.js";
import { logger } from "../config/logger.js";

// Express 5 auto-forwards rejected promises/thrown errors to this handler; no catchAsync wrapper needed on route handlers
export const globalErrorHandler = (
  err: unknown,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  next: NextFunction,
): void => {
  const isAppError = err instanceof AppError;
  const statusCode = isAppError ? err.statusCode : 500;
  const message = err instanceof Error ? err.message : "Internal Server Error";

  const logContext = {
    err,
    method: req.method,
    path: req.path,
    statusCode,
  };

  if (process.env.NODE_ENV === "development") {
    logger.error(logContext, "Request failed");
    res.status(statusCode).json({
      status: "fail",
      message,
      stack: err instanceof Error ? err.stack : undefined,
    });
    return;
  }

  if (isAppError && err.isOperational) {
    // Expected client/business logic error (e.g., "Wallet already exists")
    logger.warn(logContext, "Operational error");
    res.status(statusCode).json({
      status: "fail",
      message,
    });
  } else {
    // Critical systemic error or programming bug (don't leak internals to users)
    logger.error(logContext, "Critical system failure");
    res.status(500).json({
      status: "error",
      message:
        "A critical backend event occurred. System administrators have been notified.",
    });
  }
};
