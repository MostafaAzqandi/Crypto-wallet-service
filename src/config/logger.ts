import pino from "pino";

const defaultLevel = process.env.NODE_ENV === "production" ? "info" : "info";

export const logger = pino({
  level: process.env.LOG_LEVEL || defaultLevel,
  redact: ["*.apiKey", "*.xpub", "*.secret", "req.headers.x-api-key", "req.headers.authorization", "*.privateKey", "*.password", "*.token"],
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty" }
      : undefined,
});
