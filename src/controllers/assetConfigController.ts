// src/controllers/assetConfigController.ts
import { Request, Response } from "express";
import { AssetConfig } from "../models/AssetConfig.js";
import { logger } from "../config/logger.js";
import { Blockchain } from "../types/index.js";

export async function upsertAssetConfig(
  req: Request,
  res: Response,
): Promise<void> {
  const {
    symbol,
    blockchain,
    type,
    contractAddress,
    decimals,
    minSweepThreshold,
    estimatedGasLimit,
  } = req.body;

  const config = await AssetConfig.findOneAndUpdate(
    { symbol, blockchain },
    {
      $set: {
        type,
        contractAddress: contractAddress ?? null,
        decimals,
        minSweepThreshold,
        estimatedGasLimit,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  logger.info(
    { symbol, blockchain, type },
    "AssetConfig upserted via admin endpoint",
  );

  res.status(200).json({
    symbol: config.symbol,
    blockchain: config.blockchain,
    type: config.type,
    contractAddress: config.contractAddress,
    decimals: config.decimals,
    minSweepThreshold: config.minSweepThreshold,
    estimatedGasLimit: config.estimatedGasLimit,
  });
}

export async function listAssetConfigs(
  req: Request,
  res: Response,
): Promise<void> {
  // Already validated and narrowed to Blockchain | undefined by
  // optionalBlockchainQuerySchema at the route level - no inline
  // guard needed here anymore.
  const { blockchain } = req.query as { blockchain?: Blockchain };

  const filter: { blockchain?: Blockchain } = {};
  if (blockchain) filter.blockchain = blockchain;

  const configs = await AssetConfig.find(filter);

  res.status(200).json({
    assets: configs.map((c) => ({
      symbol: c.symbol,
      blockchain: c.blockchain,
      type: c.type,
      contractAddress: c.contractAddress,
      decimals: c.decimals,
      minSweepThreshold: c.minSweepThreshold,
      estimatedGasLimit: c.estimatedGasLimit,
    })),
  });
}