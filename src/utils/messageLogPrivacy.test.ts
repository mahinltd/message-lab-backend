import assert from "node:assert/strict";
import test from "node:test";
import { messagePreview } from "./messageLogPrivacy";

test("redacts digit sequences from message previews", () => {
  assert.equal(
    messagePreview("Your code is 123456; call 5550100", "campaign"),
    "Your code is [redacted]; call [redacted]"
  );
});

test("does not expose OTP message content", () => {
  assert.equal(
    messagePreview("Your MessageLab verification code is 123456", "otp"),
    "[OTP message hidden]"
  );
});
