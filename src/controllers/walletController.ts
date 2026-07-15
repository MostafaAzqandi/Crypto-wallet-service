import { Request, Response } from "express";
import { WalletService } from "../services/walletService.js";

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
