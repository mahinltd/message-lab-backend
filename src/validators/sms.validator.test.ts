import assert from "node:assert/strict";
import test from "node:test";
import {
  incomingSmsBatchItemSchema,
  incomingSmsClientMessageIdSchema,
  reportIncomingSmsBatchSchema,
  reportJobStatusSchema,
  sendBulkSmsSchema,
} from "./sms.validator";

test("accepts optional SIM selection on sends and actual SIM on reports", () => {
  const send = sendBulkSmsSchema.parse({
    recipients: "+8801712345678",
    messageBody: "Hello",
    simSubscriptionId: 12,
  });
  const report = reportJobStatusSchema.parse({
    jobId: "job-id",
    status: "sent",
    simSubscriptionId: "12",
  });

  assert.equal(send.simSubscriptionId, "12");
  assert.equal(report.simSubscriptionId, "12");
});

test("preserves compatibility for send and report requests from old apps", () => {
  const send = sendBulkSmsSchema.parse({
    recipients: "+8801712345678",
    messageBody: "Hello",
  });
  const report = reportJobStatusSchema.parse({
    jobId: "job-id",
    status: "sent",
  });

  assert.equal(send.simSubscriptionId, undefined);
  assert.equal(report.simSubscriptionId, undefined);
});

test("validates inbound SMS batches with client IDs and a bounded batch size", () => {
  const batch = reportIncomingSmsBatchSchema.parse({
    messages: [
      {
        clientMessageId: "message-1",
        sender: "+8801712345678",
        body: "Your code is 492817",
        simSubscriptionId: 12,
      },
    ],
  });
  assert.equal(
    incomingSmsBatchItemSchema.parse(batch.messages[0]).simSubscriptionId,
    "12"
  );
  assert.equal(
    incomingSmsBatchItemSchema.safeParse({
      clientMessageId: "message-2",
      sender: "+8801712345678",
      body: "",
    }).success,
    false
  );
  assert.throws(() =>
    reportIncomingSmsBatchSchema.parse({
      messages: Array.from({ length: 101 }, (_, index) => ({
        clientMessageId: `message-${index}`,
        sender: "+8801712345678",
        body: "A message",
      })),
    })
  );
  assert.equal(
    incomingSmsClientMessageIdSchema.safeParse({
      senderNumber: "+8801712345678",
      messageBody: "Missing ID",
    }).success,
    false
  );
});
