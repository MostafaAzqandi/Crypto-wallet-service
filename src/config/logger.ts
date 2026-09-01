import pino from "pino";

export const logger = pino({
  level: process.env.NODE_ENV === "production" ? "info" : "debug",
  redact: ["*.apiKey", "*.xpub", "*.secret", "req.headers.x-api-key", "req.headers.authorization", "*.privateKey", "*.password", "*.token"],
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty" }
      : undefined,
});
