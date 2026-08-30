import type { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/AppError.js";
import crypto from "crypto";

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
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