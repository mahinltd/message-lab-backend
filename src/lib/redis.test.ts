import assert from "node:assert/strict";
import test from "node:test";

test("does not construct or fall back to another Redis provider without REDIS_URL", async () => {
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI = "mongodb://127.0.0.1/messagelab-test";
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-characters";
  process.env.REDIS_URL = "";

  const { checkRedisHealth, getRedis, getRedisSafe } = await import("./redis");

  assert.equal(getRedisSafe(), null);
  assert.equal(await checkRedisHealth(), "not_configured");
  assert.throws(() => getRedis(), /Configure REDIS_URL/);
});
