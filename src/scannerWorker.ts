import dotenv from "dotenv";
dotenv.config();
import { reloadLogLevel } from "./config/logger.js";
reloadLogLevel();
import express from "express";
import mongoose from "mongoose";
import { validateEnvironment } from "./config/env.js";
validateEnvironment("worker");
import { bootstrapInfrastructure } from "./bootstrap.js";
import { redisClient } from "./config/redis.js";
import { Wallet } from "./models/Wallet.js";
import { WalletService } from "./services/walletService.js";
import { ConfirmationTracker } from "./services/confirmationTracker.js";
import { SweepScheduler } from "./services/sweepScheduler.js";
import { logger } from "./config/logger.js";
import { EvmScanner } from "./services/scanners/evmScanner.js";
import { SolanaScanner } from "./services/scanners/solanaScanner.js";
import { TonScanner } from "./services/scanners/tonScanner.js";
import { BtcScanner } from "./services/scanners/btcScanner.js";
import { TronScanner } from "./services/scanners/tronScanner.js";
import type { IBlockchainScanner } from "./types/index.js";
import webhookWorker from "./services/queue/webhookWorker.js";
import {
  metricsRegistry,
  checkMonitoringStack,
  checkScrapeTargetHealth,
} from "./config/metrics.js";
import { validateMetricsAccess } from "./middlewares/validateMetricsAccess.js";
import { globalErrorHandler } from "./middlewares/errorHandler.js";
import { parseRpcUrls } from "./config/rpcResilience.js";

const confirmationTracker = new ConfirmationTracker();
let sweepScheduler: SweepScheduler | null = null;
let scanners: IBlockchainScanner[] = [];
let metricsServer: ReturnType<typeof express.application.listen> | undefined;

const seedRedisAddressCache = async (): Promise<void> => {
  const wallets = await Wallet.find({}, { address: 1, blockchain: 1 });

  if (wallets.length === 0) {
    logger.info("No existing wallets to seed into Redis");
    return;
  }

  const byChain = new Map<string, string[]>();
  for (const wallet of wallets) {
    const formatted = WalletService.formatScannerAddress(
      wallet.address,
      wallet.blockchain,
    );
    const list = byChain.get(wallet.blockchain) ?? [];
    list.push(formatted);
    byChain.set(wallet.blockchain, list);
  }

  for (const [blockchain, addresses] of byChain) {
    const cacheKey = `scanner:addresses:${blockchain.toLowerCase()}`;
    await redisClient.sAdd(cacheKey, addresses);
    logger.info(
      { blockchain, count: addresses.length },
      "Seeded Redis address cache for chain",
    );
  }

  logger.info(
    { totalWallets: wallets.length, chains: byChain.size },
    "Redis address cache seeding complete",
  );
};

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
      metricsServer?.close();
      logger.info("Scanner worker metrics endpoint stopped");

      confirmationTracker.stop();
      sweepScheduler?.stop();
      for (const scanner of scanners) {
        await scanner.stop();
      }
      logger.info(
        "Scanners, confirmation tracker, and sweep scheduler signaled to stop",
      );

      await new Promise((r) => setTimeout(r, 2000));

      await webhookWorker.close();
      logger.info("Webhook worker closed");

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

  // Catch unhandled errors so the process dies cleanly instead of leaking
  // connections and leaving BullMQ jobs in a zombie state.
  process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "Uncaught exception - shutting down");
    shutdown("uncaughtException");
  });
  process.on("unhandledRejection", (reason) => {
    logger.fatal({ reason }, "Unhandled promise rejection - shutting down");
    shutdown("unhandledRejection");
  });
}

const startWorker = async (): Promise<void> => {
  try {
    await bootstrapInfrastructure();

    await seedRedisAddressCache();

    confirmationTracker.start();

    if (process.env.ENABLE_SWEEPERS === "true") {
      sweepScheduler = new SweepScheduler();
      sweepScheduler.start();
      logger.info(
        {
          enabled: process.env.ENABLE_SWEEPERS,
          mode: process.env.SWEEPER_MODE,
        },
        "Sweeper configuration",
      );
    } else {
      logger.warn(
        "ENABLE_SWEEPERS is not true - no sweeps will run, including catch-up for already-confirmed deposits",
      );
    }

    if (process.env.ENABLE_SCANNERS === "true") {
      scanners = [];

      if (process.env.ETH_RPC_URL) {
        const urls = parseRpcUrls(process.env.ETH_RPC_URL);
        scanners.push(new EvmScanner(urls, "ETHEREUM"));
      }
      if (process.env.BSC_RPC_URL) {
        const urls = parseRpcUrls(process.env.BSC_RPC_URL);
        scanners.push(new EvmScanner(urls, "BSC"));
      }
      if (process.env.SOLANA_RPC_URL) {
        const urls = parseRpcUrls(process.env.SOLANA_RPC_URL);
        scanners.push(new SolanaScanner(urls));
      }
      if (process.env.TON_RPC_URL) {
        const urls = parseRpcUrls(process.env.TON_RPC_URL);
        scanners.push(new TonScanner(urls));
      }
      if (process.env.BTC_RPC_URL) {
        const urls = parseRpcUrls(process.env.BTC_RPC_URL);
        scanners.push(new BtcScanner(urls));
      }
      if (process.env.TRON_RPC_URL) {
        const urls = parseRpcUrls(process.env.TRON_RPC_URL);
        scanners.push(new TronScanner(urls));
      }

      logger.info(
        { enabledChains: scanners.map((s) => s.blockchain) },
        "Scanners configured",
      );
      for (const scanner of scanners) {
        scanner
          .start()
          .catch((err) =>
            logger.error(
              { err, blockchain: scanner.blockchain },
              "Scanner crashed",
            ),
          );
      }
      logger.info(
        { scannerCount: scanners.length },
        "All blockchain background scanners initiated",
      );
    } else {
      logger.warn("ENABLE_SCANNERS is not true - no scans will run");
    }

    const metricsApp = express();

    // This is what let you catch the BSC-scanner outage a few turns back by
    // eye on the dashboard - without it, a crashed/stuck worker process has
    // no external signal for whatever's supposed to restart or alert on it
    // (docker healthcheck, k8s liveness probe, etc).
    metricsApp.get("/health", (req, res) => {
      const scannerStatuses = scanners.map((s) => ({
        blockchain: s.blockchain,
        status: s.status(),
      }));
      const isHealthy = scannerStatuses.every((s) => s.status === "running");

      res.status(isHealthy ? 200 : 503).json({
        status: isHealthy ? "success" : "degraded",
        process: "worker",
        scanners: scannerStatuses,
        timestamp: new Date().toISOString(),
      });
    });

    metricsApp.get("/metrics", validateMetricsAccess, async (req, res) => {
      res.set("Content-Type", metricsRegistry.contentType);
      res.end(await metricsRegistry.metrics());
    });

    metricsApp.use(globalErrorHandler);

    const metricsPort = Number(process.env.WORKER_METRICS_PORT) || 5001;
    metricsServer = metricsApp.listen(metricsPort, () => {
      logger.info(
        { port: metricsPort },
        "Scanner worker metrics endpoint running",
      );
    });

    const monitoringStackStatus = await checkMonitoringStack();

    logger.info(
      {
        alertingConfigured: Boolean(process.env.ALERT_WEBHOOK_URL),
        alertCooldownMs:
          Number(process.env.ALERT_COOLDOWN_MS) || 15 * 60 * 1000,
        prometheusReachable: monitoringStackStatus.prometheus,
        grafanaReachable: monitoringStackStatus.grafana,
      },
      "Scanner worker monitoring active",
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
      try {
        const scrapeStatus = await checkScrapeTargetHealth();

        if (!("worker" in scrapeStatus)) {
          // not_configured - PROMETHEUS_URL not set, nothing to check
          return;
        }

        const { status, detail } = scrapeStatus.worker;
        if (status === "confirmed_up") {
          logger.info(
            { lastScrape: detail },
            "Confirmed: Prometheus is actively scraping the scanner worker",
          );
        } else {
          logger.warn(
            { status, detail },
            "Prometheus scrape-target verification did not confirm healthy scraping for the scanner worker",
          );
        }
      } catch (err) {
        logger.error({ err }, "Scrape target health check failed");
      }
    }, 30000);

    logger.info("Scanner worker running");

    registerShutdownHandlers();
  } catch (error) {
    logger.fatal({ err: error }, "Bootstrap failure during startup sequence");
    process.exit(1);
  }
};

startWorker();