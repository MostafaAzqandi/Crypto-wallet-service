import { Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";

export const apiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: "Too many requests from this IP, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

export const validateExchangeAccess = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const apiKey = req.headers["x-api-key"];
  const clientIp = req.ip || req.socket.remoteAddress;

  const EXPECTED_API_KEY = process.env.INTERNAL_API_SECRET;
  const ALLOWED_IPS = process.env.ALLOWED_EXCHANGE_IPS?.split(",") || [
    "127.0.0.1",
    "::1",
  ];

  if (!apiKey || apiKey !== EXPECTED_API_KEY) {
    res
      .status(401)
      .json({ error: "Unauthorized: Invalid or missing API Key." });
    return;
  }

  if (
    process.env.NODE_ENV !== "development" &&
    clientIp &&
    !ALLOWED_IPS.includes(clientIp)
  ) {
    res
      .status(403)
      .json({ error: `Forbidden: IP ${clientIp} is not whitelisted.` });
    return;
  }

  next();
};
