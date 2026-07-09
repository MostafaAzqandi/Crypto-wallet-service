import { Schema, model, Document } from 'mongoose';

export interface IWallet extends Document {
  userId: string;
  blockchain: 'TRON' | 'ETHEREUM' | 'BSC' | 'BITCOIN' | 'TON' | 'SOLANA';
  address: string;
  derivationIndex: number;
  createdAt: Date;
}

const WalletSchema = new Schema<IWallet>({
  userId: { 
    type: String, 
    required: true, 
    index: true 
  },
  blockchain: { 
    type: String, 
    required: true, 
    enum: ['TRON', 'ETHEREUM', 'BSC', 'BITCOIN', 'TON', 'SOLANA'] 
  },
  address: { 
    type: String, 
    required: true, 
    unique: true, 
    index: true 
  },
  derivationIndex: { 
    type: Number, 
    required: true 
  },
  createdAt: { 
    type: Date, 
    default: Date.now 
  }
});

WalletSchema.index({ userId: 1, blockchain: 1 }, { unique: true });

export const Wallet = model<IWallet>('Wallet', WalletSchema);