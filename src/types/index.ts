import type { Types } from "mongoose";

/**
 * Core supported blockchain networks in Phase 1
 */
export const BLOCKCHAIN_VALUES = ["ETHEREUM", "BSC", "TRON", "BITCOIN", "SOLANA", "TON"] as const;

export type Blockchain = (typeof BLOCKCHAIN_VALUES)[number];

export const EVM_CHAINS: readonly Blockchain[] = ["ETHEREUM", "BSC"];
/**
 * Standard asset types handled by the platform ledger
 */
export type AssetType = "NATIVE" | "TOKEN";

/**
 * Valid states of an incoming transaction inside our ledger
 *
 * 'detected': Scanner found it, saved it to DB, and enqueued webhook notification.
 * 'Met required confirmation depth (safe to credit user/start sweep)
 * 'seeding_gas': For tokens (USDT). Central vault has sent gas fuel to user address, waiting for block confirmation.
 * 'completed': Funds have been swept out of user address into central storage.
 * 'failed': Transaction processing encountered a permanent failure.
 */
export type TransactionStatus =
  | "detected"
  | "confirmed"
  | "seeding_gas"
  | "completed"
  | "failed";

/**
 * Uniform payload definition passed into the BullMQ Webhook Queue
 */
export interface IWebhookPayload {
  eventId: string;
  userId: string;
  blockchain: Blockchain;
  address: string;
  txHash: string;
  logIndex: number;
  amount: string;
  asset: string;
  blockNumber?: number;
  status: TransactionStatus;
}
/**
 * Sweep Payload
 */
export interface ISweepPayload {
  wallet: {
    _id: Types.ObjectId | string;
    blockchain: Blockchain;
  };
  blockchain: Blockchain;
  asset: string;
  amount?: number;
}

/**
 * Interface blueprint that every blockchain scanning module MUST implement
 */
export interface IBlockchainScanner {
  blockchain: Blockchain;
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): "running" | "stopped" | "error";
}

/**
 * Structural definition for asset configurations loaded out of database
 */
export interface IAssetConfig {
  symbol: string;
  blockchain: Blockchain;
  type: AssetType;
  contractAddress: string | null; // Null for native network assets (ETH, BNB, TRX, etc.)
  decimals: number;
  minSweepThreshold: string; // Prevents dusty addresses from draining gas vault values
  estimatedGasLimit: number;
}
