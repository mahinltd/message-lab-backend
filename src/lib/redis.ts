import Redis from "ioredis";
import { env } from "../config/env";
import { logger } from "../utils/logger";

let redisClient: Redis | null = null;

export function initializeRedis(): Redis {
  if (redisClient) return redisClient;

  redisClient = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    retryStrategy(times: number) {
      return Math.min(times * 250, 3000);
    },
  });

  redisClient.on("connect", () => {
    logger.info("Redis TCP connection established");
  });
  redisClient.on("ready", () => {
    logger.info("Redis client ready");
  });
  redisClient.on("error", (error) => {
    logger.error("Redis connection error", error);
  });
  redisClient.on("close", () => {
    logger.warn("Redis connection closed");
  });

  return redisClient;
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

export async function checkRedisHealth(): Promise<"connected" | "error"> {
  if (!redisClient) return "error";

  try {
    const response = await redisClient.ping();
    return response === "PONG" ? "connected" : "error";
  } catch (error) {
    logger.error("Redis health check failed", error);
    return "error";
  }
}

export async function disconnectRedis(): Promise<void> {
  if (!redisClient) return;
  await redisClient.quit();
  redisClient = null;
}