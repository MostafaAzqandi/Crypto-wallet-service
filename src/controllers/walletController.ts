import { Request, Response } from "express";
import { WalletService } from "../services/walletService.js";
import { Wallet } from "../models/Wallet.js";

export const getOrCreateAddress = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { userId, blockchain } = req.body;

  const address = await WalletService.getOrCreateAddress(userId, blockchain);

  res.status(200).json({
    userId: userId,
    address: address,
    blockchain: blockchain,
  });
};

export async function listUserWallets(
  req: Request,
  res: Response,
): Promise<void> {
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
      ...(w.memo && { memo: w.memo }),
      createdAt: w.createdAt,
    })),
  });
}
