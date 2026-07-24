import { SweeperEngine } from "./services/sweeperEngine.js";
import { connectDatabase } from "./config/database.js";
import dotenv from "dotenv";
dotenv.config();

async function mmd() {
  await connectDatabase();
  await SweeperEngine.sweepTonDeposit("6a6232ae04698108878caf34");
  process.exit(0);
}
mmd();