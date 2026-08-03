import { z } from "zod";
import { BLOCKCHAIN_VALUES } from "../types/index.js";

export const blockchainSchema = z.enum(BLOCKCHAIN_VALUES);
export const optionalBlockchainQuerySchema = z.object({
  blockchain: blockchainSchema.optional(),
});
