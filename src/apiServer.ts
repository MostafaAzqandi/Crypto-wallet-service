import dotenv from "dotenv";
dotenv.config();
import { reloadLogLevel } from "./config/logger.js";
reloadLogLevel();
import type { Request, Response } from "express";
import express from "express";
import mongoose from "mongoose";
import { validateEnvironment } from "./config/env.js";
validateEnvironment("api");
import { bootstrapInfrastructure } from "./bootstrap.js";
import { redisClient } from "./config/redis.js";
import { walletRouter } from "./routes/walletRoutes.js";
import { transactionRouter } from "./routes/transactionRoutes.js";
import { webhookRouter } from "./routes/webhookRoutes.js";
import { assetConfigRouter } from "./routes/assetConfigRoutes.js";
import { globalErrorHandler } from "./middlewares/errorHandler.js";
import { validateMetricsAccess } from "./middlewares/validateMetricsAccess.js";
import {
  metricsRegistry,
  checkMonitoringStack,
  checkScrapeTargetHealth,
} from "./config/metrics.js";
import { logger } from "./config/logger.js";

const PORT: number = Number(process.env.PORT) || 5000;
const app = express();

// TRUST_PROXY: deliberately not set by default. The correct value depends
// entirely on the exchange's actual deployment topology (whether this
// service sits behind a load balancer/reverse proxy, and which one) -
// something outside this repo's control, so it isn't guessed here.
//
// Set TRUST_PROXY in .env once that topology is known:
//   - Behind exactly one proxy you control (nginx, a single ALB): "1"
//   - Behind a known, fixed proxy IP/CIDR range: the IP or CIDR itself
//   - Not behind any proxy (direct connections): leave unset entirely
//
// Do NOT set this speculatively - an incorrect value is a security
// regression in either direction: too permissive makes X-Forwarded-For
// spoofable (defeats the IP whitelist in auth.ts), too strict rejects
// legitimate traffic. See security.md's "IP whitelisting" row.
if (process.env.TRUST_PROXY) {
  app.set("trust proxy", process.env.TRUST_PROXY);
}

app.use(express.json());

// Routes
app.use("/api/v1/wallets", walletRouter);
app.use("/api/v1/transactions", transactionRouter);
app.use("/api/v1/webhooks", webhookRouter);
app.use("/api/v1/assets", assetConfigRouter);

// Simplified health check - no scanners live in this process anymore.
// Scanner health is reported by scannerWorker's own metrics
// (scanner_status), scraped by Prometheus as a separate job.
app.get("/health", (req: Request, res: Response) => {
  res.status(200).json({
    status: "success",
    process: "api",
    timestamp: new Date().toISOString(),
  });
});

// Metrics for THIS process only (webhook delivery counts, deposit
// ingestion, etc. that originate from API-triggered code paths).
// Scanner/sweep metrics are served separately by scannerWorker.ts.
app.get("/metrics", validateMetricsAccess, async (req, res) => {
  res.set("Content-Type", metricsRegistry.contentType);
  res.end(await metricsRegistry.metrics());
});

// Errorhandler - must be registered once, after every route
app.use(globalErrorHandler);

let httpServer: ReturnType<typeof app.listen> | undefined;

function registerShutdownHandlers(): void {
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info(
      { signal },
      "Shutdown signal received - starting graceful shutdown",
    );

    const forceExitTimer = setTimeout(() => {
      logger.error("Graceful shutdown timed out - forcing exit");
      process.exit(1);
    }, 15000);
    forceExitTimer.unref();

    try {
      httpServer?.close();
      logger.info("HTTP server stopped accepting new connections");

      await mongoose.connection.close();
      logger.info("MongoDB connection closed");

      await redisClient.quit();
      logger.info("Redis connection closed");

      clearTimeout(forceExitTimer);
      logger.info("Graceful shutdown complete");
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "Error during graceful shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

const startServer = async (): Promise<void> => {
  try {
    await bootstrapInfrastructure();

    const monitoringStackStatus = await checkMonitoringStack();

    logger.info(
      {
        metricsEndpoint: "/metrics",
        prometheusReachable: monitoringStackStatus.prometheus,
        grafanaReachable: monitoringStackStatus.grafana,
      },
      "API server monitoring active",
    );

    if (monitoringStackStatus.prometheus === false) {
      logger.warn(
        "PROMETHEUS_URL is configured but Prometheus did not respond healthy",
      );
    }
    if (monitoringStackStatus.grafana === false) {
      logger.warn(
        "GRAFANA_URL is configured but Grafana did not respond healthy",
      );
    }

    // Give Prometheus at least two scrape cycles to have actually hit this
    // process's /metrics before checking - checking immediately would just
    // report "not scraped yet" as a false negative.
    setTimeout(async () => {
      const scrapeStatus = await checkScrapeTargetHealth();

      if (!("api" in scrapeStatus)) {
        // not_configured - PROMETHEUS_URL not set, nothing to check
        return;
      }

      const { status, detail } = scrapeStatus.api;
      if (status === "confirmed_up") {
        logger.info(
          { lastScrape: detail },
          "Confirmed: Prometheus is actively scraping the API server",
        );
      } else {
        logger.warn(
          { status, detail },
          "Prometheus scrape-target verification did not confirm healthy scraping for the API server",
        );
      }
    }, 30000);

    httpServer = app.listen(PORT, () => {
      logger.info(
        { port: PORT, env: process.env.NODE_ENV },
        "API server running",
      );
    });

    registerShutdownHandlers();
  } catch (error) {
    logger.fatal({ err: error }, "Bootstrap failure during startup sequence");
    process.exit(1);
  }
};

startServer();
