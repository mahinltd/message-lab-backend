import assert from "node:assert/strict";
import test from "node:test";
import { getProductionErrorDetails, serializeError } from "./error.middleware";
import { ApiError } from "../utils/ApiError";

test("does not serialize secret-bearing validation error details", () => {
  const error = new Error('{"code":"123456","pairingCode":"654321"}');
  error.name = "ZodError";

  assert.deepEqual(serializeError(error), {
    name: "ZodError",
    message: "Request validation failed",
  });
});

test("exposes only the contract pairing error codes in production", () => {
  assert.deepEqual(
    getProductionErrorDetails(
      ApiError.badRequest("Invalid pairing code", {
        code: "PAIRING_CODE_INVALID",
        submittedCode: "123456",
      })
    ),
    { code: "PAIRING_CODE_INVALID" }
  );
  assert.equal(
    getProductionErrorDetails(
      ApiError.badRequest("Other error", { code: "INTERNAL_DETAIL" })
    ),
    undefined
  );
});
