import type { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/AppError.js";
import crypto from "crypto";

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  const expectedLen = Math.max(bufA.length, bufB.length);
  const paddedA = Buffer.alloc(expectedLen);
  const paddedB = Buffer.alloc(expectedLen);
  bufA.copy(paddedA);
  bufB.copy(paddedB);
  const match = crypto.timingSafeEqual(paddedA, paddedB);
  return match && bufA.length === bufB.length;
}

export const validateMetricsAccess = (req: Request, res: Response, next: NextFunction): void => {
  const expectedToken = process.env.METRICS_ACCESS_TOKEN;

  if (!expectedToken) {
    return next(new AppError("Server misconfiguration: METRICS_ACCESS_TOKEN not set", 500));
  }

  const authHeader = req.headers.authorization;
  const providedToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;

  if (!providedToken || !timingSafeEqualStrings(providedToken, expectedToken)) {
    return next(new AppError("Unauthorized", 401));
  }

  next();
};