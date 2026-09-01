import type { Request, Response, NextFunction } from "express";
import { WalletService } from "../services/walletService.js";
import { Wallet } from "../models/Wallet.js";

export const getOrCreateAddress = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { userId, blockchain } = req.body;

    const { address, memo } = await WalletService.getOrCreateAddress(
      userId,
      blockchain,
    );

    res.status(200).json({
      userId: userId,
      blockchain: blockchain,
      address: address,
      memo: memo,
    });
  } catch (err) {
    next(err);
  }
};

export async function listUserWallets(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { userId } = req.params;

    const wallets = await Wallet.find(
      { userId },
      { address: 1, blockchain: 1, memo: 1, createdAt: 1, _id: 0 },
    );

    res.status(200).json({
      userId,
      wallets: wallets.map((w) => ({
        blockchain: w.blockchain,
        address: w.address,
        memo: w.memo ?? null,
        createdAt: w.createdAt,
      })),
    });
  } catch (err) {
    next(err);
  }
}
