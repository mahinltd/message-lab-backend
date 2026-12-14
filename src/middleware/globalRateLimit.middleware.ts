import { Request, Response, NextFunction } from "express";
import { getRedisSafe } from "../lib/redis";
import { env } from "../config/env";
import { ApiError } from "../utils/ApiError";
import { getClientIp } from "../utils/ip";
import { SecurityService } from "../services/security.service";
import { logger } from "../utils/logger";

interface MemoryCounter {
  count: number;
  resetAt: number;
}

const memoryCounters = new Map<string, MemoryCounter>();
const MAX_MEMORY_COUNTERS = 10_000;
let usingMemoryFallback = false;

function logMemoryFallback(): void {
  if (usingMemoryFallback) return;
  usingMemoryFallback = true;
  logger.warn("Redis unavailable; using process-local global rate limiting");
}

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

function applyInMemoryRateLimit(
  ip: string,
  now: number,
  windowMs: number,
  max: number,
  res: Response,
  next: NextFunction,
  req: Request
): void {
  let counter = memoryCounters.get(ip);

  if (!counter || counter.resetAt <= now) {
    for (const [key, value] of memoryCounters) {
      if (value.resetAt <= now) memoryCounters.delete(key);
    }

    if (!counter && memoryCounters.size >= MAX_MEMORY_COUNTERS) {
      next(ApiError.serviceUnavailable("Global rate limiting is temporarily unavailable"));
      return;
    }

    counter = { count: 0, resetAt: now + windowMs };
  }

  counter.count += 1;
  memoryCounters.set(ip, counter);
  applyRateLimit(counter.count, counter.resetAt, max, res, next, req);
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
    logMemoryFallback();
    applyInMemoryRateLimit(
      ip,
      now,
      env.RATE_LIMIT_WINDOW_MS,
      max,
      res,
      next,
      req
    );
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
    usingMemoryFallback = false;
    applyRateLimit(current, resetAt, max, res, next, req);
  } catch (error) {
    if (error instanceof ApiError) {
      return next(error);
    }

    logMemoryFallback();
    applyInMemoryRateLimit(
      ip,
      now,
      env.RATE_LIMIT_WINDOW_MS,
      max,
      res,
      next,
      req
    );
  }
};
