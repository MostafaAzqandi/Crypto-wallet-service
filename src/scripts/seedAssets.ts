import mongoose from "mongoose";
import { AssetConfig } from "../models/AssetConfig.js";
import type { IAssetConfig } from "../types/index.js";
import { logger } from "../config/logger.js";
import dotenv from "dotenv";
dotenv.config();

const assetsToSeed: IAssetConfig[] = [
  {
    symbol: "BTC",
    blockchain: "BITCOIN",
    type: "NATIVE",
    contractAddress: null,
    decimals: 8,
    minSweepThreshold: "0.001", // ~0.001 BTC
    estimatedGasLimit: 250, // VBytes for typical 2-input 2-output SegWit Tx
  },

  {
    symbol: "ETH",
    blockchain: "ETHEREUM",
    type: "NATIVE",
    contractAddress: null,
    decimals: 18,
    minSweepThreshold: "0.005",
    estimatedGasLimit: 21000, // Standard native transfer gas units
  },
  {
    symbol: "USDT",
    blockchain: "ETHEREUM",
    type: "TOKEN",
    // NOTE: this is the mainnet USDT contract. Real Sepolia transactions will
    // never reference it - swap in a Sepolia-deployed test token's address
    // if you need to exercise ERC20 detection against real testnet data.
    contractAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7",
    decimals: 6,
    minSweepThreshold: "10.0", // $10 min threshold
    estimatedGasLimit: 65000, // ERC20 transfer execution limit
  },
  {
    symbol: "USDC",
    blockchain: "ETHEREUM",
    type: "TOKEN",
    // NOTE: mainnet address - same caveat as USDT above.
    contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    decimals: 6,
    minSweepThreshold: "10.0",
    estimatedGasLimit: 65000,
  },

  {
    symbol: "BNB",
    blockchain: "BSC",
    type: "NATIVE",
    contractAddress: null,
    decimals: 18,
    minSweepThreshold: "0.01",
    estimatedGasLimit: 21000,
  },
  {
    symbol: "USDT",
    blockchain: "BSC",
    type: "TOKEN",
    // NOTE: mainnet address - same caveat as ETHEREUM USDT above.
    contractAddress: "0x55d398326f99059ff775485246999027b3197955",
    decimals: 18, // BEP20 USDT uses 18 decimals, unlike ERC20 USDT's 6
    minSweepThreshold: "5.0",
    estimatedGasLimit: 65000,
  },

  {
    symbol: "TRX",
    blockchain: "TRON",
    type: "NATIVE",
    contractAddress: null,
    decimals: 6,
    minSweepThreshold: "20.0", // ~20 TRX
    estimatedGasLimit: 0, // Tron charges bandwidth, not gas, for native transfers
  },
  {
    symbol: "USDT",
    blockchain: "TRON",
    type: "TOKEN",
    // TRON addresses are Base58 and case-sensitive - the AssetConfig schema's
    // contractAddress setter only lowercases EVM_CHAINS, so this casing is
    // preserved correctly as of the fixed schema.
    contractAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    decimals: 6,
    minSweepThreshold: "10.0",
    estimatedGasLimit: 32000000, // Energy fee limit ceiling
  },

  {
    symbol: "SOL",
    blockchain: "SOLANA",
    type: "NATIVE",
    contractAddress: null,
    decimals: 9,
    minSweepThreshold: "0.05",
    estimatedGasLimit: 5000, // Lamports compute units
  },

  {
    symbol: "TON",
    blockchain: "TON",
    type: "NATIVE",
    contractAddress: null,
    decimals: 9,
    minSweepThreshold: "0.5",
    estimatedGasLimit: 10000000, // Nanotons storage allocation fee limit
  },
];

async function seedDatabase(): Promise<void> {
  const mongoUri =
    process.env.MONGO_URI || "mongodb://127.0.0.1:27017/wallet_service";

  try {
    logger.info("Connecting to database for asset seed");
    await mongoose.connect(mongoUri);
    logger.info("MongoDB connection active");

    for (const asset of assetsToSeed) {
      // Wrapping the payload in $set solves the type-definition overload conflict
      await AssetConfig.findOneAndUpdate(
        { symbol: asset.symbol, blockchain: asset.blockchain },
        { $set: asset },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
      );
      logger.info(
        { symbol: asset.symbol, blockchain: asset.blockchain },
        "Synced asset config",
      );
    }

    logger.info(
      { count: assetsToSeed.length },
      "Asset seed completed successfully",
    );
  } catch (error) {
    logger.error({ err: error }, "Critical error during asset seed execution");
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
    logger.info("Database connection closed");
    process.exit();
  }
}

seedDatabase();
