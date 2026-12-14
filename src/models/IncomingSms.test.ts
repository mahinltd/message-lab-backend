import assert from "node:assert/strict";
import test from "node:test";
import { IncomingSms } from "./IncomingSms";

test("keeps encrypted payload fields out of default model queries", () => {
  for (const field of ["encryptedBody", "encryptionIv", "encryptionAuthTag"]) {
    assert.equal(IncomingSms.schema.path(field)?.options.select, false);
  }
});

test("indexes device message IDs idempotently and expires retained messages", () => {
  const indexes = IncomingSms.schema.indexes();
  const uniqueClientIdIndex = indexes.find(
    ([keys]) => keys.deviceId === 1 && keys.clientMessageId === 1
  );
  const retentionIndex = indexes.find(
    ([keys]) => keys.retentionExpiresAt === 1
  );

  assert.equal(uniqueClientIdIndex?.[1].unique, true);
  assert.deepEqual(uniqueClientIdIndex?.[1].partialFilterExpression, {
    clientMessageId: { $type: "string" },
  });
  assert.equal(retentionIndex?.[1].expireAfterSeconds, 0);
});
