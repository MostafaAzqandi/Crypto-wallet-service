// trigger-sweep.ts
import { SweeperEngine } from "./services/sweeperEngine.js";
import { connectDatabase } from "./config/database.js";
import dotenv from "dotenv";
dotenv.config();

async function mmd() {
  await connectDatabase();
  await SweeperEngine.sweepEthereumDeposit("6a5dacd2e7560b2429eebe62");
  process.exit(0);
}
mmd();