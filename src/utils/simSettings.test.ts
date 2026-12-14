import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "./ApiError";
import { applySimSettings, mergeReportedSims } from "./simSettings";

const currentSims = [
  {
    slot: 0,
    subscriptionId: "sim-1",
    carrier: "Carrier A",
    phoneNumber: null,
    networkType: "LTE",
    signalLevel: 4,
    enabled: true,
  },
  {
    slot: 1,
    subscriptionId: "sim-2",
    carrier: "Carrier B",
    phoneNumber: "+8801700000000",
    networkType: "LTE",
    signalLevel: 3,
    enabled: true,
  },
];

test("updates enabled SIM settings and validates the default", () => {
  const result = applySimSettings(currentSims, "sim-1", {
    sims: [{ subscriptionId: "sim-1", enabled: false }],
  });

  assert.equal(result.defaultSubscriptionId, "sim-2");
  assert.equal(result.sims[0].enabled, false);
  assert.equal(result.sims[1].enabled, true);
});

test("rejects selecting or retaining a disabled default SIM", () => {
  assert.throws(
    () =>
      applySimSettings(currentSims, "sim-1", {
        defaultSubscriptionId: "sim-1",
        sims: [{ subscriptionId: "sim-1", enabled: false }],
      }),
    (error: unknown) => error instanceof ApiError && error.statusCode === 400
  );
});

test("preserves enabled choices when heartbeat refreshes SIM inventory", () => {
  const result = mergeReportedSims(
    [{ ...currentSims[0], enabled: false }, currentSims[1]],
    "sim-2",
    [
      { ...currentSims[0], carrier: "New Carrier A" },
      currentSims[1],
    ]
  );

  assert.equal(result.defaultSubscriptionId, "sim-2");
  assert.equal(result.sims[0].enabled, false);
  assert.equal(result.sims[0].carrier, "New Carrier A");
});
