import { createClient } from 'redis';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

export const redisClient = createClient({
  url: redisUrl,
});

redisClient.on('error', (err) => console.error(`Redis Client Client Runtime Error: ${err}`));
redisClient.on('connect', () => console.log('Redis client initiating handshake.'));
redisClient.on('ready', () => console.log('Redis client connected and memory engine is ready.'));

export const connectRedis = async (): Promise<void> => {
  try {
    await redisClient.connect();
  } catch (error) {
    console.error(`CRITICAL: Failed to connect to Redis engine: ${error}`);
    process.exit(1);
  }
};