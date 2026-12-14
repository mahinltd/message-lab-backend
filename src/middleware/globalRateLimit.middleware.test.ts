import assert from "node:assert/strict";
import test from "node:test";
import { NextFunction, Request, Response } from "express";
import { globalRateLimiter } from "./globalRateLimit.middleware";

test("fails closed instead of using process-local limits without Redis", async () => {
  let forwardedError: unknown;
  const req = {
    headers: {},
    path: "/api/v1/example",
    ip: "127.0.0.1",
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as Request;
  const res = {} as Response;
  const next: NextFunction = (error?: unknown) => {
    forwardedError = error;
  };

  await globalRateLimiter(req, res, next);

  assert.equal((forwardedError as { statusCode: number }).statusCode, 503);
});
