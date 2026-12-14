import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { ISmsJob, SmsJob } from "../models/SmsJob";
import { SmsCampaign } from "../models/SmsCampaign";
import { SmsQueueService } from "../services/smsQueue.service";
import {
  reportIncomingSmsSchema,
  reportJobStatusSchema,
} from "../validators/sms.validator";
import { ApiError } from "../utils/ApiError";
import { logger } from "../utils/logger";
import { IncomingSms } from "../models/IncomingSms";
import { OtpVerification } from "../models/OtpVerification";
import { isOtpJobExpired } from "../utils/otpExpiration";
import {
  encryptIncomingSmsBody,
  isIncomingSmsEncryptionConfigured,
} from "../utils/incomingSmsCrypto";
import {
  incomingSmsBatchItemSchema,
  incomingSmsClientMessageIdSchema,
  reportIncomingSmsBatchSchema,
} from "../validators/sms.validator";

async function failExpiredOtpJob(
  job: ISmsJob,
  now: Date
): Promise<void> {
  if (!job) return;

  const failedJob = await SmsJob.findOneAndUpdate(
    {
      _id: job._id,
      status: "processing",
      otpExpiresAt: { $lte: now },
    },
    {
      $set: {
        status: "failed",
        failedAt: now,
        failureReason: "OTP expired before delivery",
      },
    },
    { new: true }
  );
  if (!failedJob) return;

  await OtpVerification.updateOne(
    {
      smsCampaignId: job.campaignId,
      status: "pending",
      expiresAt: { $lte: now },
    },
    {
      $set: {
        status: "expired",
        failureReason: "OTP expired before delivery",
      },
    }
  );

  const campaign = await SmsCampaign.findByIdAndUpdate(
    job.campaignId,
    { $inc: { failedCount: 1, processedCount: 1 } },
    { new: true }
  );
  if (!campaign) return;

  const remainingJobs = await SmsJob.countDocuments({
    campaignId: campaign._id,
    status: { $in: ["queued", "assigned", "processing", "sending"] },
  });
  if (remainingJobs > 0) return;

  campaign.status =
    campaign.successCount === 0
      ? "failed"
      : campaign.failedCount === 0
        ? "completed"
        : "partially_failed";
  campaign.completedAt = now;
  await campaign.save();
}

/**
 * Fetch next SMS job for the device.
 * Called by the Android app to get the next message to send.
 * GET /api/v1/device-agent/sms/next
 * Authorization: DeviceToken <token>
 */
export const fetchNextJob = asyncHandler(
  async (req: Request, res: Response) => {
    const deviceInfo = req.device;

    if (!deviceInfo) {
      throw ApiError.unauthorized("Device authentication required");
    }

    const deviceId = deviceInfo.deviceId;

    if (deviceInfo.gatewayState === "off" || deviceInfo.status !== "active") {
      res.status(200).json({
        success: true,
        data: { job: null, waitMs: 0, message: "Gateway is off" },
      });
      return;
    }

    // Acquire device lock to prevent concurrent processing
    const hasLock = await SmsQueueService.acquireDeviceLock(deviceId);
    if (!hasLock) {
      res.status(200).json({
        success: true,
        data: {
          job: null,
          message: "Device is busy processing another job",
        },
      });
      return;
    }

    try {
      // Get next job from queue (respects delay)
      const queueResult = await SmsQueueService.getNextJobId(deviceId);

      if (!queueResult.jobId) {
        // Release lock if no job
        await SmsQueueService.releaseDeviceLock(deviceId);

        res.status(200).json({
          success: true,
          data: {
            job: null,
            waitMs: queueResult.waitMs || 0,
            message: queueResult.waitMs
              ? `Minimum delay not elapsed. Wait ${queueResult.waitMs}ms.`
              : "No jobs in queue",
          },
        });
        return;
      }

      const job = await SmsJob.findOneAndUpdate(
        {
          _id: queueResult.jobId,
          deviceId,
          status: "queued",
        },
        {
          $set: {
            status: "processing",
            lockedAt: new Date(),
            lockedBy: deviceId,
          },
          $inc: { attempts: 1 },
        },
        { new: true }
      );

      if (!job) {
        await SmsQueueService.releaseDeviceLock(deviceId);
        res.status(200).json({
          success: true,
          data: { job: null, message: "Job already claimed or processed" },
        });
        return;
      }

      const now = new Date();
      if (isOtpJobExpired(job.otpExpiresAt, now)) {
        await failExpiredOtpJob(job, now);
        await SmsQueueService.releaseDeviceLock(deviceId);
        res.status(200).json({
          success: true,
          data: { job: null, message: "OTP expired before delivery" },
        });
        return;
      }

      // Update campaign status to processing if not already
      await SmsCampaign.findByIdAndUpdate(job.campaignId, {
        $set: { status: "processing" },
        $setOnInsert: { startedAt: new Date() },
      });

      res.status(200).json({
        success: true,
        data: {
          job: {
            jobId: job._id.toString(),
            recipient: job.recipient,
            messageBody: job.messageBody,
            smsParts: job.smsParts,
            campaignId: job.campaignId.toString(),
            simSubscriptionId: job.simSubscriptionId ?? null,
            otpExpiresAt: job.otpExpiresAt?.toISOString() ?? null,
          },
        },
      });
    } catch (error) {
      await SmsQueueService.releaseDeviceLock(deviceId);
      throw error;
    }
  }
);

/**
 * Report job status (sent or failed).
 * Called by the Android app after attempting to send.
 * POST /api/v1/device-agent/sms/report
 * Authorization: DeviceToken <token>
 */
export const reportJobStatus = asyncHandler(
  async (req: Request, res: Response) => {
    const deviceInfo = req.device;

    if (!deviceInfo) {
      throw ApiError.unauthorized("Device authentication required");
    }

    const validatedData = reportJobStatusSchema.parse(req.body);
    const {
      jobId,
      status,
      failureReason,
      simSubscriptionId: actualSimSubscriptionId,
    } = validatedData;

    const job = await SmsJob.findById(jobId);

    if (!job) {
      throw ApiError.notFound("Job not found");
    }

    // Verify job belongs to this device
    if (job.deviceId.toString() !== deviceInfo.deviceId) {
      throw ApiError.forbidden("This job does not belong to your device");
    }

    // Prevent double reporting
    if (job.status === "sent" || job.status === "failed") {
      res.status(200).json({
        success: true,
        message: `Job already marked as ${job.status}`,
      });
      return;
    }

    if (status === "sent") {
      job.status = "sent";
      job.sentAt = new Date();
      job.failureReason = undefined;
      if (actualSimSubscriptionId !== undefined) {
        job.actualSimSubscriptionId = actualSimSubscriptionId;
      }

      // Update campaign counters
      await SmsCampaign.findByIdAndUpdate(job.campaignId, {
        $inc: { successCount: 1, processedCount: 1 },
      });
    } else {
      job.status = "failed";
      job.failedAt = new Date();
      job.failureReason = failureReason || "Unknown error";
      if (actualSimSubscriptionId !== undefined) {
        job.actualSimSubscriptionId = actualSimSubscriptionId;
      }

      // Update campaign counters
      await SmsCampaign.findByIdAndUpdate(job.campaignId, {
        $inc: { failedCount: 1, processedCount: 1 },
      });
    }

    await job.save();

    // Release device lock
    await SmsQueueService.releaseDeviceLock(deviceInfo.deviceId);

    // Check if campaign is complete
    const campaign = await SmsCampaign.findById(job.campaignId);
    if (campaign) {
      const remainingJobs = await SmsJob.countDocuments({
        campaignId: campaign._id,
        status: { $in: ["queued", "assigned", "processing", "sending"] },
      });

      if (remainingJobs === 0) {
        if (campaign.failedCount === 0) {
          campaign.status = "completed";
        } else if (campaign.successCount === 0) {
          campaign.status = "failed";
        } else {
          campaign.status = "partially_failed";
        }
        campaign.completedAt = new Date();
        await campaign.save();

        logger.info("Campaign completed", {
          campaignId: campaign._id.toString(),
          status: campaign.status,
          successCount: campaign.successCount,
          failedCount: campaign.failedCount,
        });
      }
    }

    res.status(200).json({
      success: true,
      message: `Job status reported: ${status}`,
    });
  }
);

/**
 * Get queue status for the device.
 * GET /api/v1/device-agent/sms/queue-status
 * Authorization: DeviceToken <token>
 */
export const getQueueStatus = asyncHandler(
  async (req: Request, res: Response) => {
    const deviceInfo = req.device;

    if (!deviceInfo) {
      throw ApiError.unauthorized("Device authentication required");
    }

    const queueLength = await SmsQueueService.getQueueLength(
      deviceInfo.deviceId
    );

    res.status(200).json({
      success: true,
      data: {
        deviceId: deviceInfo.deviceId,
        queueLength,
        minDelayMs: 3000,
      },
    });
  }
);

/**
 * Report an incoming SMS received on the device.
 * POST /api/v1/device-agent/sms/incoming
 * Authorization: DeviceToken <token>
 */
export const reportIncomingSms = asyncHandler(
  async (req: Request, res: Response) => {
    const deviceInfo = req.device;

    if (!deviceInfo) {
      throw ApiError.unauthorized("Device authentication required");
    }

    const data = reportIncomingSmsSchema.parse(req.body);

    if (!deviceInfo.incomingSmsForwardingEnabled) {
      throw ApiError.forbidden("Incoming SMS forwarding consent is required");
    }

    const encryptedBody = encryptIncomingSmsBody(data.messageBody);
    const receivedAt = data.receivedAt ? new Date(data.receivedAt) : new Date();
    const record = await IncomingSms.create({
      userId: deviceInfo.userId,
      deviceId: deviceInfo.deviceId,
      senderNumber: data.senderNumber,
      ...encryptedBody,
      receivedAt,
      retentionExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    res.status(201).json({
      success: true,
      message: "Incoming SMS recorded",
      data: { id: record._id.toString() },
    });
  }
);

export const reportIncomingSmsBatch = asyncHandler(
  async (req: Request, res: Response) => {
    const deviceInfo = req.device;
    if (!deviceInfo) {
      throw ApiError.unauthorized("Device authentication required");
    }
    if (!deviceInfo.incomingSmsForwardingEnabled) {
      throw ApiError.forbidden("Incoming SMS forwarding consent is required");
    }
    if (!isIncomingSmsEncryptionConfigured()) {
      throw ApiError.serviceUnavailable(
        "Incoming SMS encryption is not configured"
      );
    }

    const { messages } = reportIncomingSmsBatchSchema.parse(req.body);
    const accepted: string[] = [];
    const rejected: Array<{ clientMessageId: string; reason: string }> = [];
    const messagesById = new Map<
      string,
      { rawMessage: Record<string, unknown>; occurrences: number }
    >();

    for (const rawMessage of messages) {
      const parsedId = incomingSmsClientMessageIdSchema.safeParse(rawMessage);
      if (!parsedId.success) {
        throw ApiError.badRequest(
          "Each inbound SMS item must include a valid clientMessageId"
        );
      }

      const clientMessageId = parsedId.data.clientMessageId;
      const current = messagesById.get(clientMessageId);
      if (current) {
        current.occurrences += 1;
      } else {
        messagesById.set(clientMessageId, { rawMessage, occurrences: 1 });
      }
    }

    const clientMessageIds = [...messagesById.keys()];
    const existingMessages = await IncomingSms.find({
      deviceId: deviceInfo.deviceId,
      clientMessageId: { $in: clientMessageIds },
    })
      .select("clientMessageId")
      .lean();
    const existingIds = new Set(
      existingMessages.map((message) => message.clientMessageId)
    );

    for (const [clientMessageId, batchItem] of messagesById) {
      if (existingIds.has(clientMessageId)) {
        accepted.push(clientMessageId);
        continue;
      }
      if (batchItem.occurrences > 1) {
        rejected.push({
          clientMessageId,
          reason: "DUPLICATE_CLIENT_MESSAGE_ID",
        });
        continue;
      }

      const parsedMessage = incomingSmsBatchItemSchema.safeParse(
        batchItem.rawMessage
      );
      if (!parsedMessage.success) {
        rejected.push({ clientMessageId, reason: "INVALID_MESSAGE" });
        continue;
      }
      const message = parsedMessage.data;
      const receivedAt = message.receivedAt
        ? new Date(message.receivedAt)
        : new Date();
      const encryptedBody = encryptIncomingSmsBody(message.body);
      try {
        const record = await IncomingSms.findOneAndUpdate(
          {
            deviceId: deviceInfo.deviceId,
            clientMessageId: message.clientMessageId,
          },
          {
            $setOnInsert: {
              userId: deviceInfo.userId,
              deviceId: deviceInfo.deviceId,
              clientMessageId,
              senderNumber: message.sender,
              ...encryptedBody,
              simSubscriptionId: message.simSubscriptionId ?? null,
              receivedAt,
              retentionExpiresAt: new Date(
                Date.now() + 30 * 24 * 60 * 60 * 1000
              ),
            },
          },
          { upsert: true, new: true }
        ).select("_id");
        if (!record) {
          throw ApiError.internal("Inbound SMS could not be stored");
        }
        accepted.push(clientMessageId);
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
        const existing = await IncomingSms.findOne({
          deviceId: deviceInfo.deviceId,
          clientMessageId,
        }).select("_id");
        if (!existing) throw error;
        accepted.push(clientMessageId);
      }
    }

    res.status(200).json({
      success: true,
      data: { accepted, rejected },
    });
  }
);