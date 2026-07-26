import { SweeperEngine } from "./services/sweeperEngine.js";
import { connectDatabase } from "./config/database.js";
import dotenv from "dotenv";
dotenv.config();

async function mmd() {
  await connectDatabase();
  await SweeperEngine.sweepBep20Deposit("6a65b3f154e410ee6b9fa7d4",  "USDT");
  process.exit(0);
}
mmd();