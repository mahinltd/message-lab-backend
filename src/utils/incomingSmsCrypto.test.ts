import assert from "node:assert/strict";
import test from "node:test";

test("encrypts new inbound SMS with authenticated encryption", async () => {
  process.env.NODE_ENV = "test";
  process.env.MONGODB_URI = "mongodb://127.0.0.1/messagelab-test";
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-characters";
  process.env.INCOMING_SMS_ENCRYPTION_KEY = "a".repeat(64);

  const { decryptIncomingSmsBody, encryptIncomingSmsBody } = await import(
    "./incomingSmsCrypto"
  );
  const encrypted = encryptIncomingSmsBody("Your code is 492817");

  assert.equal(
    decryptIncomingSmsBody(encrypted),
    "Your code is 492817"
  );
  assert.notEqual(encrypted.encryptedBody, "Your code is 492817");

  assert.throws(
    () =>
      decryptIncomingSmsBody({
        ...encrypted,
        encryptionAuthTag: Buffer.alloc(16).toString("base64"),
      }),
    (error: { statusCode?: number }) => error.statusCode === 503
  );
});
