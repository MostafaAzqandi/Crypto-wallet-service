import type { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/AppError.js";
import crypto from "crypto";
import ipaddr from "ipaddr.js";

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);

  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Normalizes an IP for allowlist comparison. Node/Express commonly surface
 * connections from IPv4 clients as IPv6-mapped addresses (e.g.
 * "::ffff:127.0.0.1"), which fails a plain string comparison against a
 * whitelist entry written as "127.0.0.1". Collapsing the mapped form back
 * to its IPv4 representation makes both forms compare equal.
 */
function normalizeIp(ip: string): string {
  try {
    const parsed = ipaddr.parse(ip);
    if (parsed.kind() === "ipv6") {
      const v6 = parsed as ipaddr.IPv6;
      if (v6.isIPv4MappedAddress()) {
        return v6.toIPv4Address().toString();
      }
    }
    return parsed.toString();
  } catch {
    // Unparseable input - return it unchanged. It simply won't match any
    // allowlist entry, which is the correct (fail-closed) outcome.
    return ip;
  }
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

  if (process.env.NODE_ENV === "development") {
    return next(); // IP whitelist deliberately bypassed in dev, same as before
  }

  const rawClientIp = req.ip || req.socket.remoteAddress;

  // Fail closed: if the client IP can't be determined at all (e.g. an
  // unconfigured TRUST_PROXY dropping req.ip behind certain reverse-proxy
  // topologies), reject rather than silently treating the whitelist check
  // as satisfied. The previous `clientIp && ...` guard skipped enforcement
  // entirely in exactly this case.
  if (!rawClientIp) {
    return next(
      new AppError("Forbidden: unable to determine client IP.", 403),
    );
  }

  const allowedIps = (
    process.env.ALLOWED_EXCHANGE_IPS?.split(",") || ["127.0.0.1", "::1"]
  ).map((ip) => normalizeIp(ip.trim()));

  const clientIp = normalizeIp(rawClientIp);

  if (!allowedIps.includes(clientIp)) {
    return next(
      new AppError(`Forbidden: IP ${clientIp} is not whitelisted.`, 403),
    );
  }

  next();
};
