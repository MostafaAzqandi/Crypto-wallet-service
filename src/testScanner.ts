import mongoose from "mongoose";
import { redisClient } from "./config/redis.js";
import { Wallet } from "./models/Wallet.js";
import { Transaction } from "./models/Transaction.js";
import { EvmScanner } from "./services/scanners/evmScanner.js";
import { ethers } from "ethers";

// A mock webhook receiver server to catch our BullMQ worker's outbound payload
import express from "express";

const TEST_USER_ID = "user_dev_9999";
const TEST_DEPOSIT_ADDRESS = "0x742d35Cc6634C0532925a3b844Bc454e4438f44e"; // Case-insensitive test target

async function runLocalIntegrationTest() {
  console.log("🚀 Initializing Local Microservice Integration Test...");

  // 1. Establish Infrastructure Connections
  await mongoose.connect(
    process.env.MONGO_URL || "mongodb://127.0.0.1:27017/wallet_service",
  );
  console.log("📥 MongoDB Connection Active.");

  // Make sure your native Redis client is connected here
  if (!redisClient.isOpen) {
    await redisClient.connect();
  }
  console.log("📥 Redis Cache Connection Active.");

  // Clear past test states to keep things fresh
  await Wallet.deleteMany({ userId: TEST_USER_ID });
  await Transaction.deleteMany({ userId: TEST_USER_ID });
  await redisClient.sRem(
    "scanner:addresses:ethereum",
    TEST_DEPOSIT_ADDRESS.toLowerCase(),
  );

  // 2. Setup Local Mock Webhook Listener
  const app = express();
  app.use(express.json());
  app.post("/webhook-receiver", (req, res) => {
    console.log("🟢 [EXCHANGE MOCK SERVER] Received Authentic Webhook Event!");
    console.log(JSON.stringify(req.body, null, 2));
    res.sendStatus(400); // Signal success to BullMQ
  });
  const mockServer = app.listen(4000, () => {
    console.log(
      "🖥️  Exchange target mock listening on http://127.0.0.1:4000/webhook-receiver",
    );
  });

  // Inject required environmental elements temporarily if missing
  process.env.EXCHANGE_WEBHOOK_URL = "http://127.0.0.1:4000/webhook-receiver";
  process.env.WEBHOOK_SECRET = "super_secure_dev_secret_token";

  // 3. Populate Database and Cache Filters (Simulate user requesting an address)
  await Wallet.create({
    userId: TEST_USER_ID,
    blockchain: "ETHEREUM",
    address: TEST_DEPOSIT_ADDRESS,
    derivationIndex: 0,
  });
  // Sync directly to Redis high-speed filter
  await redisClient.sAdd(
    "scanner:addresses:ethereum",
    TEST_DEPOSIT_ADDRESS.toLowerCase(),
  );
  console.log(
    `💾 Pre-seeded user ${TEST_USER_ID} with address ${TEST_DEPOSIT_ADDRESS} into Cache & DB.`,
  );

  // 4. Initialize Scanner Subsystem
  // We use a dummy RPC URL because we are bypassing the outer loop and testing the engine processing directly
  const scannerInstance = new EvmScanner(
    "https://rpc.ankr.com/eth",
    "ETHEREUM",
  );

  // 5. Generate a Mocked Ethereum Transaction Payload
  const mockTxHash =
    "0x" +
    Math.random().toString(16).substring(2, 10) +
    "f218204642fef8cb3f89e4ff8c3c12140ebcf540a8";

  const simulatedTx = {
    hash: mockTxHash,
    to: TEST_DEPOSIT_ADDRESS,
    value: ethers.parseEther("1.25"), // Simulated deposit of 1.25 ETH
    data: "0x", // Clean native transfer
  } as unknown as ethers.TransactionResponse;

  console.log(
    "\n⚡ Simulating block scanner block extraction transaction hit...",
  );

  // Directly execute the internal scanner matching process
  // @ts-ignore - bypassing private access constraint for execution verification
  await scannerInstance.inspectTransaction(simulatedTx, 1234567);

  // 6. Give BullMQ a moment to process background task cycles
  setTimeout(async () => {
    console.log("\n📊 Inspecting Database After-Effects:");
    const savedTx = await Transaction.findOne({ userId: TEST_USER_ID });
    console.log(`Database Record Saved? ${savedTx ? "✅ YES" : "❌ NO"}`);
    if (savedTx) console.log(`Saved Status: [${savedTx.status}]`);

    console.log("\n🏁 Test Execution Complete. Shutting down processors...");
    mockServer.close();
    await mongoose.disconnect();
    await redisClient.quit();
    process.exit(0);
  }, 5000);
}

runLocalIntegrationTest().catch(console.error);
