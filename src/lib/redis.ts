import Redis from "ioredis";
import { env } from "../config/env";
import { logger } from "../utils/logger";

let redisClient: Redis | null = null;
let redisDownAlerted = false;

function alertRedisUnavailable(): void {
  if (redisDownAlerted) return;
  redisDownAlerted = true;
  logger.error("Redis is unavailable; Redis-backed operations will fail closed");
}

export function initializeRedis(): void {
  if (redisClient) return;

  if (!env.REDIS_URL) {
    alertRedisUnavailable();
    return;
  }

  const client = new Redis(env.REDIS_URL, {
    connectTimeout: 5000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => Math.min(attempt * 250, 3000),
  });
  redisClient = client;

  const alertForActiveClient = () => {
    if (redisClient === client) alertRedisUnavailable();
  };
  client.on("error", alertForActiveClient);
  client.on("close", alertForActiveClient);
  client.on("reconnecting", alertForActiveClient);
  client.on("ready", () => {
    if (redisClient !== client) return;
    if (redisDownAlerted) {
      logger.info("Redis connection recovered");
      redisDownAlerted = false;
      return;
    }
    logger.info("Redis connection ready");
  });
}

export function getRedis(): Redis {
  if (!redisClient) {
    throw new Error("Redis client is not initialized. Configure REDIS_URL.");
  }

  return redisClient;
}

export function getRedisSafe(): Redis | null {
  return redisClient;
}

export function disconnectRedis(): void {
  const client = redisClient;
  redisClient = null;
  if (!client) return;
  client.disconnect();
}

export async function checkRedisHealth(): Promise<
  "connected" | "not_configured" | "error"
> {
  if (!redisClient) {
    return "not_configured";
  }

  try {
    const response = await redisClient.ping();
    if (response !== "PONG") throw new Error("Redis health check returned an unexpected response");
    return "connected";
  } catch {
    alertRedisUnavailable();
    return "error";
  }
}
