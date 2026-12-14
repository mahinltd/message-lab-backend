import assert from "node:assert/strict";
import test from "node:test";
import { isOtpJobExpired } from "./otpExpiration";

test("treats an OTP job as expired at its exact expiration time", () => {
  const now = new Date("2026-03-01T10:00:00.000Z");

  assert.equal(isOtpJobExpired(now, now), true);
  assert.equal(
    isOtpJobExpired(new Date(now.getTime() + 1), now),
    false
  );
  assert.equal(isOtpJobExpired(null, now), false);
});
