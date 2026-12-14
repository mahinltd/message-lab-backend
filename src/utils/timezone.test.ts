import assert from "node:assert/strict";
import test from "node:test";
import { getStartOfDayInTimeZone } from "./timezone";

test("calculates the local-day boundary in Asia/Dhaka", () => {
  const start = getStartOfDayInTimeZone(
    new Date("2026-06-25T18:00:00.000Z"),
    "Asia/Dhaka"
  );

  assert.equal(start.toISOString(), "2026-06-25T18:00:00.000Z");
});

test("accounts for daylight-saving offsets in stored time zones", () => {
  const start = getStartOfDayInTimeZone(
    new Date("2026-03-08T16:00:00.000Z"),
    "America/New_York"
  );

  assert.equal(start.toISOString(), "2026-03-08T05:00:00.000Z");
});
