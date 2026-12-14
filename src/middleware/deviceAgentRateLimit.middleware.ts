import { NextFunction, Request, Response } from "express";
import { getRedisSafe } from "../lib/redis";
import { ApiError } from "../utils/ApiError";
import { logger } from "../utils/logger";

const DEVICE_REQUEST_LIMIT = 1000;
const WINDOW_SECONDS = 15 * 60;

interface RateLimitRedisClient {
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  ttl(key: string): Promise<number>;
}

interface DeviceAgentRateLimitOptions {
  getRedis?: () => RateLimitRedisClient | null;
  limit?: number;
  windowSeconds?: number;
}

export function createDeviceAgentRateLimiter(
  options: DeviceAgentRateLimitOptions = {}
) {
  const getRedis = options.getRedis || getRedisSafe;
  const limit = options.limit ?? DEVICE_REQUEST_LIMIT;
  const windowSeconds = options.windowSeconds ?? WINDOW_SECONDS;

  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const deviceId = req.device?.deviceId;
    if (!deviceId) {
      next(ApiError.unauthorized("Device authentication required"));
      return;
    }

    const redis = getRedis();
    if (!redis) {
      next(ApiError.serviceUnavailable("Device rate limiting is unavailable"));
      return;
    }

    try {
      const key = `rate_limit:device_agent:${deviceId}`;
      const current = await redis.incr(key);
      let ttl = Number(await redis.ttl(key));
      if (current === 1 || ttl < 0) {
        await redis.expire(key, windowSeconds);
        ttl = Number(await redis.ttl(key));
      }

      res.setHeader("X-RateLimit-Limit", limit);
      res.setHeader("X-RateLimit-Remaining", Math.max(0, limit - current));
      res.setHeader(
        "X-RateLimit-Reset",
        Date.now() + (ttl > 0 ? ttl * 1000 : windowSeconds * 1000)
      );

      if (current > limit) {
        res.setHeader(
          "Retry-After",
          Math.max(1, ttl > 0 ? ttl : windowSeconds)
        );
        next(ApiError.tooManyRequests("Device request limit exceeded"));
        return;
      }

      next();
    } catch {
      logger.error("Device-agent rate limiter Redis operation failed");
      next(ApiError.serviceUnavailable("Device rate limiting is unavailable"));
    }
  };
}

export const deviceAgentRateLimiter = createDeviceAgentRateLimiter();
