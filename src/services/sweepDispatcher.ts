import { SweeperEngine } from "./sweeperEngine.js";
import { AssetConfig } from "../models/AssetConfig.js";
import type { ISweepPayload } from "../types/index.js";
import { logger } from "../config/logger.js";
import { sweepAttemptsTotal } from "../config/metrics.js";

export class SweepDispatcher {
  public static async sweep(params: ISweepPayload): Promise<void> {
    if (process.env.ENABLE_SWEEPERS !== "true") {
      logger.debug(
        { blockchain: params.blockchain, asset: params.asset },
        "Sweep skipped - ENABLE_SWEEPERS is not true",
      );
      sweepAttemptsTotal.inc({
        blockchain: params.blockchain,
        result: "skipped",
      });
      return;
    }

    const { wallet, blockchain, asset, amount } = params;
    const walletId = wallet._id.toString(); // SweeperEngine's methods take a plain string id

    try {
      if (amount !== undefined) {
        const config = await AssetConfig.findOne({ blockchain, symbol: asset });
        if (config && amount < parseFloat(config.minSweepThreshold)) {
          logger.info(
            { blockchain, asset, amount, threshold: config.minSweepThreshold },
            "Deposit below minSweepThreshold - skipping event-mode sweep",
          );
          sweepAttemptsTotal.inc({ blockchain, result: "skipped" });
          return;
        }
      }

      const isNativeAsset = this.isNativeSymbol(blockchain, asset);

      logger.debug({ blockchain, asset, isNativeAsset: this.isNativeSymbol(blockchain, asset), walletId: wallet._id?.toString() }, "Sweep routing decision");

      switch (blockchain) {
        case "ETHEREUM":
          if (isNativeAsset) {
            await SweeperEngine.sweepEthereumDeposit(walletId);
          } else {
            await SweeperEngine.sweepErc20Deposit(walletId, "ETHEREUM", asset);
          }
          break;
        case "BSC":
          if (isNativeAsset) {
            await SweeperEngine.sweepBscDeposit(walletId);
          } else {
            await SweeperEngine.sweepErc20Deposit(walletId, "BSC", asset);
          }
          break;
        case "TRON":
          if (isNativeAsset) {
            await SweeperEngine.sweepTronDeposit(walletId);
          } else {
            await SweeperEngine.sweepTrc20Deposit(walletId, asset);
          }
          break;
        case "BITCOIN":
          await SweeperEngine.sweepBitcoinDeposit(walletId);
          break;
        case "SOLANA":
          await SweeperEngine.sweepSolanaDeposit(walletId);
          break;
        case "TON":
          await SweeperEngine.sweepTonDeposit(walletId);
          break;
      }

      sweepAttemptsTotal.inc({ blockchain, result: "success" });
    } catch (err) {
      logger.error(
        { err, blockchain, asset, walletId },
        "Sweep attempt failed",
      );
      sweepAttemptsTotal.inc({ blockchain, result: "failure" });
    }
  }

  private static isNativeSymbol(blockchain: string, symbol: string): boolean {
    const nativeSymbols: Record<string, string> = {
      ETHEREUM: "ETH",
      BSC: "BNB",
      TRON: "TRX",
      BITCOIN: "BTC",
      SOLANA: "SOL",
      TON: "TON",
    };
    return nativeSymbols[blockchain] === symbol;
  }
}
