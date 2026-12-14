import assert from "node:assert/strict";
import test from "node:test";
import { NextFunction, Request, Response } from "express";
import { createDeviceAgentRateLimiter } from "./deviceAgentRateLimit.middleware";

test("enforces 1,000 requests per 15 minutes independently per device", async () => {
  const counters = new Map<string, number>();
  counters.set("rate_limit:device_agent:device-a", 999);
  const store = {
    async incr(key: string): Promise<number> {
      const current = (counters.get(key) || 0) + 1;
      counters.set(key, current);
      return current;
    },
    async expire(): Promise<number> {
      return 1;
    },
    async ttl(): Promise<number> {
      return 900;
    },
  };
  const middleware = createDeviceAgentRateLimiter({ getRedis: () => store });

  const run = async (deviceId: string) => {
    const headers: Record<string, string | number> = {};
    let forwardedError: unknown;
    let passed = false;
    const req = { device: { deviceId } } as Request;
    const res = {
      setHeader(name: string, value: string | number) {
        headers[name] = value;
      },
    } as Response;
    const next: NextFunction = (error?: unknown) => {
      forwardedError = error;
      passed = error === undefined;
    };

    await middleware(req, res, next);
    return { headers, forwardedError, passed };
  };

  const limitRequest = await run("device-a");
  assert.equal(limitRequest.passed, true);
  assert.equal(limitRequest.headers["X-RateLimit-Limit"], 1000);
  const overLimit = await run("device-a");
  assert.equal(overLimit.passed, false);
  assert.equal((overLimit.forwardedError as { statusCode: number }).statusCode, 429);
  assert.equal((await run("device-b")).passed, true);
  assert.equal(counters.get("rate_limit:device_agent:device-a"), 1001);
  assert.equal(counters.get("rate_limit:device_agent:device-b"), 1);
});

test("fails closed when the device rate-limit store is unavailable", async () => {
  const middleware = createDeviceAgentRateLimiter({ getRedis: () => null });
  let forwardedError: unknown;
  const req = { device: { deviceId: "device-a" } } as Request;
  const res = {
    setHeader(_name: string, _value: string | number) {},
  } as Response;
  const next: NextFunction = (error?: unknown) => {
    forwardedError = error;
  };

  await middleware(req, res, next);

  assert.equal((forwardedError as { statusCode: number }).statusCode, 503);
});
