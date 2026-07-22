import { SweeperEngine } from "./services/sweeperEngine.js";
import { connectDatabase } from "./config/database.js";
import dotenv from "dotenv";
dotenv.config();

async function mmd() {
  await connectDatabase();
  await SweeperEngine.sweepSolanaDeposit("6a609190705e825cdc139a17");
  process.exit(0);
}
mmd();