import { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/AppError.js";
import crypto from "crypto";

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);

  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const validateExchangeAccess = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const providedKey = req.headers["x-api-key"];
  const expectedKey = process.env.INTERNAL_API_SECRET;

  if (!expectedKey) {
    return next(
      new AppError("Server misconfiguration: INTERNAL_API_SECRET not set", 500),
    );
  }

  if (
    typeof providedKey !== "string" ||
    !timingSafeEqualStrings(providedKey, expectedKey)
  ) {
    return next(new AppError("Unauthorized: Invalid or missing API Key.", 401));
  }

  const clientIp = req.ip || req.socket.remoteAddress;
  const allowedIps = process.env.ALLOWED_EXCHANGE_IPS?.split(",") || [
    "127.0.0.1",
    "::1",
  ];

  if (
    process.env.NODE_ENV !== "development" &&
    clientIp &&
    !allowedIps.includes(clientIp)
  ) {
    return next(
      new AppError(`Forbidden: IP ${clientIp} is not whitelisted.`, 403),
    );
  }

  next();
};
