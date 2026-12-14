import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "./ApiError";
import { resolveSimSubscriptionId } from "./simSelection";

const sims = [
  { subscriptionId: "sim-1", enabled: true },
  { subscriptionId: "sim-2", enabled: false },
];

test("uses the configured default or explicit enabled SIM", () => {
  assert.equal(resolveSimSubscriptionId(sims, "sim-1", null), "sim-1");
  assert.equal(resolveSimSubscriptionId(sims, "sim-1", "sim-1"), "sim-1");
});

test("preserves old-app behavior when no SIM inventory is known", () => {
  assert.equal(resolveSimSubscriptionId([], null, undefined), null);
});

test("rejects unavailable, disabled, or unconfigured SIM selections", () => {
  const cases: Array<() => string | null> = [
    () => resolveSimSubscriptionId(sims, "sim-1", "sim-2"),
    () => resolveSimSubscriptionId(sims, null, null),
    () => resolveSimSubscriptionId(
      [{ subscriptionId: "sim-1", enabled: false }],
      "sim-1",
      null
    ),
    () => resolveSimSubscriptionId([], null, "sim-1"),
  ];

  for (const select of cases) {
    assert.throws(select, (error: unknown) =>
      error instanceof ApiError && error.statusCode === 400
    );
  }
});
