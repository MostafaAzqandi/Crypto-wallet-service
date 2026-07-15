import { Connection, PublicKey } from "@solana/web3.js";
import { redisClient } from "../../config/redis.js";
import { Wallet } from "../../models/Wallet.js";
import { Transaction } from "../../models/Transaction.js";
import { AssetConfig } from "../../models/AssetConfig.js";
import { queueDepositWebhook } from "../queue/webhookQueue.js";
import { randomUUID } from "crypto";
import { IBlockchainScanner, Blockchain } from "../../types/index.js";

export class SolanaScanner implements IBlockchainScanner {
  public blockchain: Blockchain = "SOLANA";
  private connection: Connection;
  private isRunning: boolean = false;
  private hasError: boolean = false;
  private pollIntervalMs: number;

  // Cache for dynamic token validation (Mint address mapping)
  private supportedTokens: Map<string, { symbol: string; decimals: number }> =
    new Map();

  constructor(rpcUrl: string, pollIntervalMs = 5000) {
    this.connection = new Connection(rpcUrl, "confirmed");
    this.pollIntervalMs = pollIntervalMs;
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.hasError = false;

    try {
      // 1. Load active configurations
      await this.syncSupportedTokens();

      // 2. Start scanning loops
      this.loop();
    } catch (err) {
      console.error(
        `[SOLANA SCANNER] Failed to initialize startup sequence:`,
        err,
      );
      this.isRunning = false;
      this.hasError = true;
      throw err;
    }
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
  }

  public status(): "running" | "stopped" | "error" {
    if (this.hasError) return "error";
    return this.isRunning ? "running" : "stopped";
  }

  private async syncSupportedTokens(): Promise<void> {
    const tokens = await AssetConfig.find({
      blockchain: this.blockchain,
      type: "TOKEN",
    });

    this.supportedTokens.clear();
    for (const token of tokens) {
      if (token.contractAddress) {
        this.supportedTokens.set(token.contractAddress, {
          symbol: token.symbol,
          decimals: token.decimals,
        });
      }
    }
  }

  private async loop(): Promise<void> {
    while (this.isRunning) {
      try {
        const redisKey = `scanner:addresses:${this.blockchain.toLowerCase()}`;
        const trackedAddresses = await redisClient.sMembers(redisKey);

        for (const address of trackedAddresses) {
          if (!this.isRunning) break;
          await this.processAccountSignatures(address);
        }

        this.hasError = false;
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      } catch (err) {
        console.error(`[SOLANA SCANNER] Sweeper loop error encountered:`, err);
        this.hasError = true;
        await new Promise((r) => setTimeout(r, 10000));
      }
    }
  }

  private async processAccountSignatures(address: string): Promise<void> {
    const pubkey = new PublicKey(address);
    const lastSeenSig = await redisClient.get(
      `scanner:last_sig:solana:${address}`,
    );

    const options: any = { limit: 10 };
    if (lastSeenSig) options.until = lastSeenSig;

    const signatures = await this.connection.getSignaturesForAddress(
      pubkey,
      options,
    );
    if (signatures.length === 0) return;

    for (const sigInfo of [...signatures].reverse()) {
      const tx = await this.connection.getParsedTransaction(sigInfo.signature, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      });

      if (!tx || tx.meta?.err) continue;

      await this.checkNativeSolDeposit(address, tx, sigInfo.signature);
      await this.checkSplTokenDeposit(address, tx, sigInfo.signature);
    }

    await redisClient.set(
      `scanner:last_sig:solana:${address}`,
      signatures[0].signature,
    );
  }

  private async checkNativeSolDeposit(
    address: string,
    tx: any,
    signature: string,
  ): Promise<void> {
    const accountIndex = tx.transaction.message.accountKeys.findIndex(
      (k: any) => k.pubkey.toBase58() === address,
    );
    if (accountIndex === -1) return;

    const preBalance = tx.meta.preBalances[accountIndex];
    const postBalance = tx.meta.postBalances[accountIndex];
    const netChange = postBalance - preBalance;

    if (netChange > 0) {
      const nativeConfig = await AssetConfig.findOne({
        blockchain: this.blockchain,
        type: "NATIVE",
      });
      if (nativeConfig) {
        const amount = (
          netChange / Math.pow(10, nativeConfig.decimals)
        ).toString();
        await this.ingest(address, signature, amount, nativeConfig.symbol, 0);
      }
    }
  }

  private async checkSplTokenDeposit(
    address: string,
    tx: any,
    signature: string,
  ): Promise<void> {
    const tokenBalances = tx.meta?.postTokenBalances;
    if (!tokenBalances || tokenBalances.length === 0) return;

    for (
      let balanceIndex = 0;
      balanceIndex < tokenBalances.length;
      balanceIndex++
    ) {
      const tokenBalance = tokenBalances[balanceIndex];
      const tokenConfig = this.supportedTokens.get(tokenBalance.mint);

      if (tokenConfig && tokenBalance.owner === address) {
        const accountIndex = tokenBalance.accountIndex;

        const preToken = tx.meta.preTokenBalances.find(
          (b: any) => b.accountIndex === accountIndex,
        );
        const preAmount = preToken ? BigInt(preToken.uiTokenAmount.amount) : 0n;
        const postAmount = BigInt(tokenBalance.uiTokenAmount.amount);
        const netChange = postAmount - preAmount;

        if (netChange > 0n) {
          const amount = (
            Number(netChange) / Math.pow(10, tokenConfig.decimals)
          ).toString();
          await this.ingest(
            address,
            signature,
            amount,
            tokenConfig.symbol,
            balanceIndex,
          );
        }
      }
    }
  }

  private async ingest(
    address: string,
    txHash: string,
    amount: string,
    asset: string,
    logIndex: number,
  ): Promise<void> {
    try {
      const walletRecord = await Wallet.findOne({
        address,
        blockchain: this.blockchain,
      });
      if (!walletRecord) return;

      await Transaction.create({
        txHash,
        address,
        blockchain: this.blockchain,
        amount,
        userId: walletRecord.userId,
        status: "detected",
        asset,
        logIndex,
      });

      await queueDepositWebhook({
        eventId: randomUUID(),
        userId: walletRecord.userId,
        blockchain: this.blockchain,
        address,
        txHash,
        logIndex,
        amount,
        asset,
      });
    } catch (e) {
      // Duplicates are squashed safely
    }
  }
}
