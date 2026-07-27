import { z } from "zod";
import {BLOCKCHAIN_VALUES} from "../types/index.js"

export const depositAddressSchema = z.object({
  userId: z
    .string()
    .trim()
    .min(1, "userId cannot be empty")
    .max(128, "userId is too long")
    .regex(/^[a-zA-Z0-9_-]+$/, "userId contains invalid characters"),
  blockchain: z.enum(BLOCKCHAIN_VALUES),
});