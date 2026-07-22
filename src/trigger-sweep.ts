import { SweeperEngine } from "./services/sweeperEngine.js";
import { connectDatabase } from "./config/database.js";
import dotenv from "dotenv";
dotenv.config();

async function mmd() {
  await connectDatabase();
  await SweeperEngine.sweepBitcoinDeposit("6a606956035971e541481a85");
  process.exit(0);
}
mmd();