import express, { Request, Response } from "express";
import dotenv from "dotenv";
dotenv.config();

import { connectDatabase } from "./config/database.js";
import { connectRedis } from "./config/redis.js";
import { walletRouter } from "./routes/walletRoutes.js";
import { ConfirmationTracker } from "./services/confirmationTracker.js";
import { logger } from "./config/logger.js";

// Scanner Imports
import { EvmScanner } from "./services/scanners/evmScanner.js";
import { SolanaScanner } from "./services/scanners/solanaScanner.js";
import { TonScanner } from "./services/scanners/tonScanner.js";
import { BtcScanner } from "./services/scanners/btcScanner.js";
import { TronScanner } from "./services/scanners/tronScanner.js";
import { IBlockchainScanner } from "./types/index.js";

import "./services/queue/webhookWorker.js";

const confirmationTracker = new ConfirmationTracker();
const PORT: number = Number(process.env.PORT) || 5000;
const app = express();

// Registry to keep track of running scanners
let scanners: IBlockchainScanner[] = [];

app.use(express.json());

// Routes
app.use("/api/v1/wallets", walletRouter);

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

const seedRedisAddressCache = async (): Promise<void> => {
  // Logic to fetch all wallet addresses from Mongo and populate Redis sets
  // e.g., redisClient.sAdd(`scanner:addresses:${chain}`, address)
  logger.info("Redis address cache seeding complete");
};

const startServer = async (): Promise<void> => {
  try {
    // 1. Initialize Infrastructure
    await connectDatabase();
    await connectRedis();
    logger.info("Data layers initialized successfully");

    // 2. Seed cache before starting scanners
    await seedRedisAddressCache();

    confirmationTracker.start();
    
    // 3. Initialize Scanners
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
    }

    // 4. Start HTTP Server
    app.listen(PORT, () => {
      logger.info(
        { port: PORT, env: process.env.NODE_ENV },
        "Wallet server running",
      );
    });
  } catch (error) {
    logger.fatal({ err: error }, "Bootstrap failure during startup sequence");
    process.exit(1);
  }
};

startServer();
