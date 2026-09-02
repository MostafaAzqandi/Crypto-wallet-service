import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  redact: ["*.apiKey", "*.xpub", "*.secret", "req.headers.x-api-key", "req.headers.authorization", "*.privateKey", "*.password", "*.token"],
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty" }
      : undefined,
});

/**
 * Re-read LOG_LEVEL after dotenv.config() has loaded .env into process.env.
 * Call this once in each entry point (apiServer.ts, scannerWorker.ts) right
 * after dotenv.config().
 */
export function reloadLogLevel(): void {
  if (process.env.LOG_LEVEL) {
    logger.level = process.env.LOG_LEVEL;
  }
}
