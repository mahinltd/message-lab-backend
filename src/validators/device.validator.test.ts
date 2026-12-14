import assert from "node:assert/strict";
import test from "node:test";
import {
  deviceGatewaySchema,
  incomingSmsConsentSchema,
  reportedSimsSchema,
  renameDeviceSchema,
} from "./device.validator";

test("validates gateway state and trims a non-empty device name", () => {
  assert.deepEqual(deviceGatewaySchema.parse({ enabled: false }), {
    enabled: false,
  });
  assert.deepEqual(renameDeviceSchema.parse({ deviceName: "  Pixel  " }), {
    deviceName: "Pixel",
  });
});

test("rejects malformed gateway settings and blank device names", () => {
  assert.equal(deviceGatewaySchema.safeParse({ enabled: "false" }).success, false);
  assert.equal(renameDeviceSchema.safeParse({ deviceName: "  " }).success, false);
});

test("validates an explicit boolean for incoming SMS consent", () => {
  assert.deepEqual(incomingSmsConsentSchema.parse({ enabled: true }), {
    enabled: true,
  });
  assert.equal(
    incomingSmsConsentSchema.safeParse({ enabled: "true" }).success,
    false
  );
});

test("validates SIM reports and normalizes numeric Android subscription IDs", () => {
  const result = reportedSimsSchema.parse([
    {
      slot: 0,
      subscriptionId: 123,
      carrier: "Carrier",
      phoneNumber: null,
      networkType: "LTE",
      signalLevel: 4,
    },
  ]);
  assert.equal(result[0].subscriptionId, "123");
  assert.equal(result[0].phoneNumber, null);
  assert.equal(
    reportedSimsSchema.safeParse([
      {
        slot: 0,
        subscriptionId: "1",
        carrier: "A",
        phoneNumber: null,
        networkType: "LTE",
        signalLevel: 5,
      },
    ]).success,
    false
  );
  assert.equal(
    reportedSimsSchema.safeParse([
      {
        slot: 0,
        subscriptionId: "same",
        carrier: "A",
        phoneNumber: null,
        networkType: "LTE",
        signalLevel: 3,
      },
      {
        slot: 1,
        subscriptionId: "same",
        carrier: "B",
        phoneNumber: null,
        networkType: "LTE",
        signalLevel: 2,
      },
    ]).success,
    false
  );
});
