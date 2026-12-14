import { Request, Response } from "express";
import mongoose from "mongoose";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiError } from "../utils/ApiError";
import { IncomingSms } from "../models/IncomingSms";
import { SmsCampaign } from "../models/SmsCampaign";
import { SmsJob } from "../models/SmsJob";
import { SmsQueueService } from "../services/smsQueue.service";
import { SmsUsageService } from "../services/smsUsage.service";
import { SubscriptionService } from "../services/subscription.service";
import { decryptIncomingSmsBody } from "../utils/incomingSmsCrypto";
import { messagePreview, maskMessageText } from "../utils/messageLogPrivacy";
import { deviceMessagesQuerySchema } from "../validators/sms.validator";
import { logger } from "../utils/logger";

interface MessageCursor {
  timestamp: Date;
  id: mongoose.Types.ObjectId;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeCursor(cursor: string | undefined): MessageCursor | null {
  if (!cursor) return null;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8")
    );
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("timestamp" in parsed) ||
      !("id" in parsed) ||
      typeof parsed.timestamp !== "string" ||
      typeof parsed.id !== "string" ||
      !mongoose.Types.ObjectId.isValid(parsed.id)
    ) {
      throw new Error("Invalid cursor");
    }
    const timestamp = new Date(parsed.timestamp);
    if (Number.isNaN(timestamp.getTime())) throw new Error("Invalid cursor");
    return { timestamp, id: new mongoose.Types.ObjectId(parsed.id) };
  } catch {
    throw ApiError.badRequest("Invalid message cursor");
  }
}

function encodeCursor(timestamp: Date, id: mongoose.Types.ObjectId): string {
  return Buffer.from(
    JSON.stringify({ timestamp: timestamp.toISOString(), id: id.toString() })
  ).toString("base64url");
}

function addCursorFilter(
  filter: Record<string, any>,
  timestampField: string,
  cursor: MessageCursor | null
): void {
  if (!cursor) return;
  filter.$and = [
    ...(Array.isArray(filter.$and) ? filter.$and : []),
    {
      $or: [
        { [timestampField]: { $lt: cursor.timestamp } },
        { [timestampField]: cursor.timestamp, _id: { $lt: cursor.id } },
      ],
    },
  ];
}

function isKnownJobStatus(status: string): boolean {
  return ["queued", "assigned", "processing", "sending", "sent", "failed", "cancelled"].includes(status);
}

export const getDeviceMessages = asyncHandler(
  async (req: Request, res: Response) => {
    const device = req.device;
    if (!device) throw ApiError.unauthorized("Device authentication required");

    const query = deviceMessagesQuerySchema.parse(req.query);
    const cursor = decodeCursor(query.cursor);
    const searchRegex = query.search
      ? new RegExp(escapeRegex(query.search), "i")
      : null;
    const jobFilter: Record<string, any> = {
      userId: device.userId,
      deviceId: device.deviceId,
    };
    const incomingFilter: Record<string, any> = {
      userId: device.userId,
      deviceId: device.deviceId,
      $or: [
        { retentionExpiresAt: null },
        { retentionExpiresAt: { $gt: new Date() } },
      ],
    };

    if (query.filter === "sent") jobFilter.status = "sent";
    if (query.filter === "failed") jobFilter.status = "failed";
    if (query.filter === "received") {
      jobFilter._id = { $exists: false };
    }
    if (searchRegex) {
      jobFilter.$and = [
        {
          $or: [
            { recipient: searchRegex },
            { originalRecipient: searchRegex },
            { messageBody: searchRegex },
          ],
        },
      ];
      incomingFilter.$and = [
        {
          $or: [
            { senderNumber: searchRegex },
            { messageBody: searchRegex },
            {
              encryptedBody: { $exists: true },
              retentionExpiresAt: { $gt: new Date() },
            },
          ],
        },
      ];
    }

    addCursorFilter(jobFilter, "createdAt", cursor);
    addCursorFilter(incomingFilter, "receivedAt", cursor);

    const jobs =
      query.filter === "received"
        ? []
        : await SmsJob.find(jobFilter)
            .select(
              "campaignId recipient originalRecipient messageBody status failureReason simSubscriptionId actualSimSubscriptionId otpExpiresAt createdAt sentAt failedAt"
            )
            .sort({ createdAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .lean();

    const incoming =
      query.filter === "sent" || query.filter === "failed"
        ? []
        : await IncomingSms.find(incomingFilter)
            .select(
              "senderNumber messageBody encryptedBody encryptionIv encryptionAuthTag simSubscriptionId receivedAt retentionExpiresAt"
            )
            .sort({ receivedAt: -1, _id: -1 })
            .limit(searchRegex ? 0 : query.limit + 1)
            .lean();

    const matchedIncoming = searchRegex
      ? incoming.filter((item) => {
          const text = decryptIncomingSmsBody(item);
          return (
            searchRegex.test(item.senderNumber) ||
            searchRegex.test(text)
          );
        })
      : incoming;

    const campaignIds = [...new Set(jobs.map((job) => job.campaignId.toString()))];
    const campaigns = campaignIds.length
      ? await SmsCampaign.find({ _id: { $in: campaignIds } })
          .select("campaignName status cancelledAt")
          .lean()
      : [];
    const campaignById = new Map(
      campaigns.map((campaign) => [campaign._id.toString(), campaign])
    );

    const jobItems = jobs.map((job) => {
      const campaign = campaignById.get(job.campaignId.toString());
      const type: "otp" | "campaign" =
        campaign?.campaignName === "OTP Verification" || job.otpExpiresAt
          ? "otp"
          : "campaign";
      const status = isKnownJobStatus(job.status)
        ? job.status
        : "unknown";
      const timestamp = job.createdAt;

      return {
        id: job._id.toString(),
        direction: "sent",
        number: job.originalRecipient || job.recipient,
        maskedText: messagePreview(job.messageBody, type),
        status,
        failureReason: type === "otp"
          ? null
          : job.failureReason
          ? maskMessageText(job.failureReason)
          : null,
        simSubscriptionId:
          job.actualSimSubscriptionId ?? job.simSubscriptionId ?? null,
        timestamp,
        cursorTimestamp: job.createdAt,
        canRetry:
          status === "failed" &&
          Boolean(campaign) &&
          type !== "otp" &&
          campaign?.status !== "cancelled" &&
          !campaign?.cancelledAt,
        type,
        sortId: job._id,
      };
    });

    const incomingItems = matchedIncoming.map((item) => ({
      id: item._id.toString(),
      direction: "received",
      number: item.senderNumber,
      maskedText: messagePreview(
        decryptIncomingSmsBody(item),
        "received"
      ),
      status: "received",
      failureReason: null,
      simSubscriptionId: item.simSubscriptionId ?? null,
      timestamp: item.receivedAt,
      cursorTimestamp: item.receivedAt,
      canRetry: false,
      type: "received",
      sortId: item._id,
    }));

    const combined = [...jobItems, ...incomingItems].sort((a, b) => {
      const timeDifference =
        b.cursorTimestamp.getTime() - a.cursorTimestamp.getTime();
      if (timeDifference !== 0) return timeDifference;
      return b.sortId.toString().localeCompare(a.sortId.toString());
    });
    const hasMore = combined.length > query.limit;
    const pageItems = combined.slice(0, query.limit);
    const lastItem = pageItems[pageItems.length - 1];

    res.status(200).json({
      success: true,
      data: {
        items: pageItems.map(
          ({ sortId: _sortId, cursorTimestamp: _cursorTimestamp, ...item }) =>
            item
        ),
        nextCursor:
          hasMore && lastItem
            ? encodeCursor(lastItem.cursorTimestamp, lastItem.sortId)
            : null,
      },
    });
  }
);

export const retryDeviceMessage = asyncHandler(
  async (req: Request, res: Response) => {
    const deviceInfo = req.device;
    if (!deviceInfo) throw ApiError.unauthorized("Device authentication required");
    const jobId = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(jobId)) {
      throw ApiError.notFound("Message not found");
    }

    const job = await SmsJob.findOne({
      _id: jobId,
      userId: deviceInfo.userId,
      deviceId: deviceInfo.deviceId,
    });
    if (!job) throw ApiError.notFound("Message not found");

    const campaign = await SmsCampaign.findOne({
      _id: job.campaignId,
      userId: deviceInfo.userId,
      deviceId: deviceInfo.deviceId,
    });
    if (!campaign) throw ApiError.notFound("Message not found");
    if (campaign.status === "cancelled" || campaign.cancelledAt) {
      throw ApiError.conflict("Cancelled messages cannot be retried");
    }
    if (campaign.campaignName === "OTP Verification" || job.otpExpiresAt) {
      throw ApiError.forbidden("OTP messages must use the OTP resend flow");
    }
    if (job.status === "queued") {
      res.status(200).json({
        success: true,
        data: { jobId, status: "queued", alreadyQueued: true },
      });
      return;
    }
    if (job.status !== "failed") {
      throw ApiError.conflict("Only failed messages can be retried");
    }

    const limits = await SubscriptionService.getUserLimits(
      deviceInfo.userId
    );
    await SmsUsageService.reserve(
      deviceInfo.userId,
      1,
      limits.maxDailyMessages
    );

    let session: mongoose.ClientSession | undefined;
    let alreadyQueued = false;
    try {
      const transactionSession = await mongoose.startSession();
      session = transactionSession;
      await transactionSession.withTransaction(async () => {
        alreadyQueued = false;
        const queuedJob = await SmsJob.findOneAndUpdate(
          {
            _id: job._id,
            userId: deviceInfo.userId,
            deviceId: deviceInfo.deviceId,
            status: "failed",
          },
          {
            $set: {
              status: "queued",
              failedAt: null,
              failureReason: null,
              lockedAt: null,
              lockedBy: null,
              sentAt: null,
            },
          },
          { new: true, session: transactionSession }
        );

        if (!queuedJob) {
          const current = await SmsJob.findById(job._id).session(
            transactionSession
          );
          if (current?.status === "queued") {
            alreadyQueued = true;
            return;
          }
          throw ApiError.conflict("Only failed messages can be retried");
        }

        const updatedCampaign = await SmsCampaign.findOneAndUpdate(
          {
            _id: campaign._id,
            status: { $ne: "cancelled" },
            cancelledAt: null,
            failedCount: { $gte: 1 },
            processedCount: { $gte: 1 },
          },
          {
            $inc: { failedCount: -1, processedCount: -1 },
            $set: { status: "queued", completedAt: null },
          },
          { new: true, session: transactionSession }
        );
        if (!updatedCampaign) {
          throw ApiError.conflict(
            "The campaign changed and this message cannot be retried"
          );
        }
      });
    } catch (error) {
      await SmsUsageService.release(deviceInfo.userId, 1);
      throw error;
    } finally {
      await session?.endSession();
    }

    if (alreadyQueued) {
      await SmsUsageService.release(deviceInfo.userId, 1);
    }

    try {
      await SmsQueueService.enqueueJobs(deviceInfo.deviceId, [jobId]);
    } catch {
      logger.warn("Retried SMS remains queued in MongoDB for recovery", {
        jobId,
      });
    }

    res.status(200).json({
      success: true,
      data: { jobId, status: "queued", alreadyQueued },
    });
  }
);
