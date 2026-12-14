import assert from "node:assert/strict";
import test from "node:test";
import { redactOtpCampaign } from "./messagePrivacy";

test("redacts legacy OTP campaign text without mutating stored data", () => {
  const campaign = {
    campaignName: "OTP Verification",
    messageBody: "Your verification code is 123456",
    status: "queued",
  };

  const response = redactOtpCampaign(campaign);

  assert.equal(response.messageBody, "[OTP message hidden]");
  assert.equal(response.status, "queued");
  assert.equal(campaign.messageBody, "Your verification code is 123456");
});

test("keeps ordinary campaign text unchanged", () => {
  const campaign = {
    campaignName: "Order updates",
    messageBody: "Your order has shipped",
  };

  assert.equal(redactOtpCampaign(campaign), campaign);
});
