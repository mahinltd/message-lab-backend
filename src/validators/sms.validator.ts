import { z } from "zod";
import { simSubscriptionIdSchema } from "./device.validator";

export const sendBulkSmsSchema = z.object({
  campaignName: z.string().max(100).optional().or(z.literal("")),
  recipients: z
    .string()
    .min(1, "Recipients are required")
    .max(50000, "Recipient list is too long"),
  messageBody: z
    .string()
    .min(1, "Message body is required")
    .max(2000, "Message must not exceed 2000 characters"),
  simSubscriptionId: simSubscriptionIdSchema.nullable().optional(),
});

export const sendSingleSmsSchema = z.object({
  recipient: z
    .string()
    .min(1, "Recipient is required")
    .max(20, "Invalid recipient"),
  messageBody: z
    .string()
    .min(1, "Message body is required")
    .max(2000, "Message must not exceed 2000 characters"),
  simSubscriptionId: simSubscriptionIdSchema.nullable().optional(),
});

export const reportJobStatusSchema = z.object({
  jobId: z.string().min(1, "Job ID is required"),
  status: z.enum(["sent", "failed"]),
  failureReason: z.string().max(500).optional().or(z.literal("")),
  simSubscriptionId: simSubscriptionIdSchema.nullable().optional(),
});

export const fetchJobsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(10).default(1),
});

export type SendBulkSmsInput = z.infer<typeof sendBulkSmsSchema>;
export type SendSingleSmsInput = z.infer<typeof sendSingleSmsSchema>;
export type ReportJobStatusInput = z.infer<typeof reportJobStatusSchema>;
export type FetchJobsInput = z.infer<typeof fetchJobsSchema>;

export const reportIncomingSmsSchema = z.object({
  senderNumber: z.string().min(5, "Sender number required").max(20),
  messageBody: z.string().min(1, "Message body required").max(2000),
  receivedAt: z.string().optional(),
});

export type ReportIncomingSmsInput = z.infer<typeof reportIncomingSmsSchema>;

export const incomingSmsBatchItemSchema = z.object({
  clientMessageId: z.string().trim().min(1).max(128),
  sender: z.string().trim().min(5).max(20),
  body: z.string().min(1).max(2000),
  receivedAt: z.string().datetime().optional(),
  simSubscriptionId: simSubscriptionIdSchema.nullable().optional(),
});

export const reportIncomingSmsBatchSchema = z.object({
  messages: z.array(z.record(z.string(), z.unknown())).min(1).max(100),
});

export const incomingSmsClientMessageIdSchema = z.object({
  clientMessageId: z.string().trim().min(1).max(128),
});

export const deviceMessagesQuerySchema = z.object({
  filter: z.enum(["all", "sent", "received", "failed"]).default("all"),
  search: z.string().trim().max(100).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export type IncomingSmsBatchItem = z.infer<typeof incomingSmsBatchItemSchema>;