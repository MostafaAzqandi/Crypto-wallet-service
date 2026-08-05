import express, { Request, Response } from "express";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { connectDatabase } from "./config/database.js";
import { connectRedis } from "./config/redis.js";
import { walletRouter } from "./routes/walletRoutes.js";
import { transactionRouter } from "./routes/transactionRoutes.js";
import { webhookRouter } from "./routes/webhookRoutes.js";
import { assetConfigRouter } from "./routes/assetConfigRoutes.js";
import { Wallet } from "./models/Wallet.js";
import { WalletService } from "./services/walletService.js";
import { redisClient } from "./config/redis.js";
import { ConfirmationTracker } from "./services/confirmationTracker.js";
import { logger } from "./config/logger.js";
import { EvmScanner } from "./services/scanners/evmScanner.js";
import { SolanaScanner } from "./services/scanners/solanaScanner.js";
import { TonScanner } from "./services/scanners/tonScanner.js";
import { BtcScanner } from "./services/scanners/btcScanner.js";
import { TronScanner } from "./services/scanners/tronScanner.js";
import { IBlockchainScanner } from "./types/index.js";
import webhookWorker from "./services/queue/webhookWorker.js";
import { globalErrorHandler } from "./middlewares/errorHandler.js";
import { SweepScheduler } from "./services/sweepScheduler.js";
import { checkMonitoringStack, metricsRegistry } from "./config/metrics.js";
import { validateMetricsAccess } from "./middlewares/validateMetricsAccess.js";
dotenv.config();

const confirmationTracker = new ConfirmationTracker();
let sweepScheduler: SweepScheduler | null = null;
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

// Registry to keep track of running scanners
let scanners: IBlockchainScanner[] = [];

app.use(express.json());

// Routes
app.use("/api/v1/wallets", walletRouter);
app.use("/api/v1/transactions", transactionRouter);
app.use("/api/v1/webhooks", webhookRouter);
app.use("/api/v1/assets", assetConfigRouter);

// Upgraded Health Check
app.get("/health", (req: Request, res: Response) => {
  const scannerStatuses = scanners.map((s) => ({
    blockchain: s.blockchain,
    status: s.status(),
  }));
  const isHealthy = scannerStatuses.every((s) => s.status === "running");

  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? "success" : "degraded",
    scanners: scannerStatuses,
    timestamp: new Date().toISOString(),
  });
});

// Metrics
app.get("/metrics", validateMetricsAccess, async (req, res) => {
  res.set("Content-Type", metricsRegistry.contentType);
  res.end(await metricsRegistry.metrics());
});

// Errorhandler
app.use(globalErrorHandler);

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
    // sAdd accepts an array - one round trip per chain instead of one per address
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

let httpServer: ReturnType<typeof app.listen> | undefined;

function registerShutdownHandlers(): void {
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return; // ignore a second SIGTERM/SIGINT while already shutting down
    shuttingDown = true;

    logger.info(
      { signal },
      "Shutdown signal received - starting graceful shutdown",
    );

    const forceExitTimer = setTimeout(() => {
      logger.error("Graceful shutdown timed out - forcing exit");
      process.exit(1);
    }, 15000);
    forceExitTimer.unref(); // don't let this timer itself keep the process alive

    try {
      httpServer?.close();
      logger.info("HTTP server stopped accepting new connections");

      confirmationTracker.stop();
      sweepScheduler?.stop();
      for (const scanner of scanners) {
        await scanner.stop();
      }
      logger.info(
        "Scanners, confirmation tracker, and sweep scheduler signaled to stop",
      );

      // Give in-flight loop iterations a moment to notice isRunning flipped
      // and exit their current cycle cleanly, rather than force-killing mid-iteration.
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
}

const startServer = async (): Promise<void> => {
  try {
    // Initialize Infrastructure
    await connectDatabase();
    await connectRedis();
    logger.info("Data layers initialized successfully");

    // Seed cache before starting scanners
    await seedRedisAddressCache();

    // Initialize confirmationtraker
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

    // Initialize Scanners
    if (process.env.ENABLE_SCANNERS === "true") {
      scanners = [];

      if (process.env.ETH_RPC_URL) {
        scanners.push(new EvmScanner(process.env.ETH_RPC_URL, "ETHEREUM"));
      }
      if (process.env.BSC_RPC_URL) {
        scanners.push(new EvmScanner(process.env.BSC_RPC_URL, "BSC"));
      }
      if (process.env.SOLANA_RPC_URL) {
        scanners.push(new SolanaScanner(process.env.SOLANA_RPC_URL));
      }
      if (process.env.TON_RPC_URL) {
        scanners.push(new TonScanner(process.env.TON_RPC_URL));
      }
      if (process.env.BTC_RPC_URL) {
        scanners.push(new BtcScanner(process.env.BTC_RPC_URL));
      }
      if (process.env.TRON_RPC_URL) {
        scanners.push(new TronScanner(process.env.TRON_RPC_URL));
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

    const monitoringStackStatus = await checkMonitoringStack();

    logger.info(
      {
        metricsEndpoint: "/metrics",
        alertingConfigured: Boolean(process.env.ALERT_WEBHOOK_URL),
        alertCooldownMs:
          Number(process.env.ALERT_COOLDOWN_MS) || 15 * 60 * 1000,
        prometheusReachable: monitoringStackStatus.prometheus,
        grafanaReachable: monitoringStackStatus.grafana,
      },
      "Monitoring active",
    );

    if (monitoringStackStatus.prometheus === false) {
      logger.warn(
        "PROMETHEUS_URL is configured but Prometheus did not respond healthy - metrics may not be scraped",
      );
    }
    if (monitoringStackStatus.grafana === false) {
      logger.warn(
        "GRAFANA_URL is configured but Grafana did not respond healthy",
      );
    }
    
    // Start HTTP Server
    httpServer = app.listen(PORT, () => {
      logger.info(
        { port: PORT, env: process.env.NODE_ENV },
        "Wallet server running",
      );
    });

    registerShutdownHandlers();
  } catch (error) {
    logger.fatal({ err: error }, "Bootstrap failure during startup sequence");
    process.exit(1);
  }
};

startServer();
