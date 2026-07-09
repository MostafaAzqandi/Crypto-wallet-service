import http from 'http';
import dotenv from 'dotenv';
// Load environment variables immediately at boot runtime
dotenv.config();

import { connectDatabase } from './config/database.js';
import { connectRedis } from './config/redis.js';

const PORT: number = Number(process.env.PORT) || 5000;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ message: "Wallet server database tier is live." }));
});

const startServer = async (): Promise<void> => {
  // Initialize data layers sequentially
  await connectDatabase();
  await connectRedis();

  server.listen(PORT, () => {
    console.log(`Wallet Server running on http://localhost:${PORT} in ${process.env.NODE_ENV} mode.`);
  });
};

// Fire up the startup cycle
startServer().catch((error) => {
  console.error(`Bootstrap failure: ${error}`);
  process.exit(1);
});