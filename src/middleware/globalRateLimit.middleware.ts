import { Request, Response, NextFunction } from "express";
import { getRedisSafe } from "../lib/redis";
import { env } from "../config/env";
import { ApiError } from "../utils/ApiError";
import { getClientIp } from "../utils/ip";
import { SecurityService } from "../services/security.service";
import { logger } from "../utils/logger";

function applyRateLimit(
  current: number,
  resetAt: number,
  max: number,
  res: Response,
  next: NextFunction,
  req: Request
): void {
  res.setHeader("X-RateLimit-Limit", max);
  res.setHeader("X-RateLimit-Remaining", Math.max(0, max - current));
  res.setHeader("X-RateLimit-Reset", resetAt);

  if (current > max) {
    SecurityService.recordSecurityEvent({
      eventType: "RATE_LIMIT_EXCEEDED",
      severity: "medium",
      req,
      description: `Global rate limit exceeded for IP: ${getClientIp(req)}`,
    }).catch(() => {});

    next(ApiError.tooManyRequests("Too many requests, please try again later."));
    return;
  }

  next();
}

export const globalRateLimiter = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const authorization = req.headers.authorization;
  if (
    req.path.startsWith("/api/v1/device-agent/") &&
    req.path !== "/api/v1/device-agent/pair" &&
    authorization?.startsWith("DeviceToken ") &&
    Boolean(authorization.slice("DeviceToken ".length).trim())
  ) {
    next();
    return;
  }

  const ip = getClientIp(req);
  const redis = getRedisSafe();
  const now = Date.now();
  const windowSec = Math.ceil(env.RATE_LIMIT_WINDOW_MS / 1000);
  const max = env.RATE_LIMIT_MAX;

  if (!redis) {
    logger.error("Global rate limiter Redis client is unavailable");
    next(ApiError.serviceUnavailable("Global rate limiting is unavailable"));
    return;
  }

  const key = `rate_limit:global:${ip}`;

  try {
    const current = await redis.incr(key);
    if (current === 1) {
      await redis.expire(key, windowSec);
    }

    const ttl = await redis.ttl(key);
    const resetAt = now + (ttl > 0 ? ttl * 1000 : windowSec * 1000);
    applyRateLimit(current, resetAt, max, res, next, req);
  } catch (error) {
    if (error instanceof ApiError) {
      return next(error);
    }

    logger.error("Global rate limiter Redis operation failed");
    next(ApiError.serviceUnavailable("Global rate limiting is unavailable"));
  }
};
