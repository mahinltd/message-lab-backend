import crypto from "node:crypto";
import mongoose from "mongoose";
import { OtpVerification } from "../models/OtpVerification";
import { Device } from "../models/Device";
import { ApiError } from "../utils/ApiError";
import { resolveSimSubscriptionId } from "../utils/simSelection";
import { SubscriptionService } from "./subscription.service";
import { SmsService } from "./sms.service";
import { SecurityService } from "./security.service";
import { Request } from "express";
import { OtpDailyUsage } from "../models/OtpDailyUsage";
import { getRedisSafe } from "../lib/redis";
import { logger } from "../utils/logger";

const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_PHONE_REQUESTS_PER_DAY = 5;
const MAX_RESENDS = 3;

function hashCode(code: string, salt: string): Buffer {
  return crypto.createHash("sha256").update(`${salt}:${code}`).digest();
}

function createCode() {
  const code = String(crypto.randomInt(100000, 1000000));
  const salt = crypto.randomBytes(16).toString("hex");
  return { code, salt, otpHash: hashCode(code, salt).toString("hex") };
}

async function ensureOtpLimitStoreAvailable(): Promise<void> {
  const redis = getRedisSafe();
  if (!redis) {
    throw ApiError.serviceUnavailable("OTP rate limiting is unavailable");
  }

  try {
    await redis.ping();
  } catch {
    logger.warn("OTP rate limiting Redis check failed");
    throw ApiError.serviceUnavailable("OTP rate limiting is unavailable");
  }
}

async function checkOtpLimit<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error("OTP request limits could not be checked");
    throw ApiError.serviceUnavailable("OTP rate limiting is unavailable");
  }
}

export class OtpService {
  private static async reserveQuota(userId: string, limit: number) {
    const day = new Date().toISOString().slice(0, 10);
    try {
      const updated = await OtpDailyUsage.findOneAndUpdate({ userId, day, $expr: { $lte: [{ $add: ["$requestCount", 1] }, limit] } }, { $inc: { requestCount: 1 } }, { new: true });
      if (updated) return;
      await OtpDailyUsage.create({ userId, day, requestCount: 1 });
    } catch (error: unknown) {
      if ((error as { code?: number })?.code !== 11000) throw error;
      const updated = await OtpDailyUsage.findOneAndUpdate({ userId, day, $expr: { $lte: [{ $add: ["$requestCount", 1] }, limit] } }, { $inc: { requestCount: 1 } }, { new: true });
      if (!updated) throw ApiError.forbidden("Your daily OTP request limit has been reached");
    }
  }

  private static async getDevice(userId: string) {
    const device = await Device.findOne({
      userId,
      status: "active",
      gatewayState: "on",
      lastSeenAt: { $gte: new Date(Date.now() - 5 * 60 * 1000) },
    });
    if (device) return device;

    const pausedDevice = await Device.exists({
      userId,
      status: { $in: ["active", "paused"] },
      gatewayState: "off",
    });
    if (pausedDevice) {
      throw ApiError.badRequest("Gateway is paused; enable it before requesting an OTP");
    }
    throw ApiError.badRequest("No active gateway device is available");
  }

  static async create(userId: string, credentialId: string, input: { recipient: string; reference?: string; metadata?: Record<string, unknown>; simSubscriptionId?: string | null }, req: Request, idempotencyKey?: string) {
    await ensureOtpLimitStoreAvailable();
    if (idempotencyKey) {
      const existing = await OtpVerification.findOne({ userId, idempotencyKey }).lean();
      if (existing) return { requestId: existing.requestId, expiresAt: existing.expiresAt, status: existing.status };
    }
    const limits = await SubscriptionService.getUserLimits(userId);
    if (!limits.apiAccess || !limits.otpEnabled || limits.maxDailyOtpRequests <= 0) throw ApiError.forbidden("OTP API access is not enabled for your plan");
    const phoneRequests = await checkOtpLimit(() =>
      OtpVerification.countDocuments({
        userId,
        recipient: input.recipient,
        createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      })
    );
    if (phoneRequests >= MAX_PHONE_REQUESTS_PER_DAY) throw ApiError.tooManyRequests("Too many OTP requests for this phone number");
    const device = await this.getDevice(userId);
    const simSubscriptionId = resolveSimSubscriptionId(
      device.sims || [],
      device.defaultSubscriptionId,
      input.simSubscriptionId
    );
    await checkOtpLimit(() =>
      this.reserveQuota(userId, limits.maxDailyOtpRequests)
    );
    const { code, salt, otpHash } = createCode();
    const requestId = `otp_${crypto.randomBytes(18).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);
    const record = await OtpVerification.create({ requestId, userId, apiCredentialId: credentialId, recipient: input.recipient, otpHash, otpSalt: salt, reference: input.reference || null, metadata: input.metadata || {}, expiresAt, deviceId: device._id, simSubscriptionId, idempotencyKey: idempotencyKey || null });
    try {
      const campaign = await SmsService.createBulkCampaign(userId, device._id.toString(), { campaignName: "OTP Verification", recipients: input.recipient, messageBody: `Your MessageLab verification code is ${code}. It expires in 5 minutes.`, simSubscriptionId }, req, undefined, record.expiresAt);
      record.smsCampaignId = new mongoose.Types.ObjectId(campaign.campaignId);
      await record.save();
    } catch (error) {
      record.status = "failed";
      record.failureReason = "SMS could not be queued";
      await record.save();
      throw error;
    }
    await SecurityService.recordAuditLog({ userId, action: "OTP_CREATED", entityType: "OtpVerification", entityId: record._id.toString(), req, metadata: { requestId } });
    return { requestId, expiresAt: record.expiresAt, status: record.status };
  }

  static async resend(userId: string, requestId: string, req: Request) {
    await ensureOtpLimitStoreAvailable();
    const record = await OtpVerification.findOne({ requestId, userId });
    if (!record) throw ApiError.notFound("Verification request not found");
    if (record.status === "verified" || record.status === "failed") throw ApiError.badRequest("This verification request cannot be resent");
    if (record.resendCount >= MAX_RESENDS) throw ApiError.tooManyRequests("Maximum OTP resend attempts reached");
    const recentPhoneRequests = await checkOtpLimit(() =>
      OtpVerification.countDocuments({
        userId,
        recipient: record.recipient,
        createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      })
    );
    if (recentPhoneRequests >= MAX_PHONE_REQUESTS_PER_DAY) throw ApiError.tooManyRequests("Too many OTP requests for this phone number");
    const limits = await SubscriptionService.getUserLimits(userId);
    if (!limits.apiAccess || !limits.otpEnabled || limits.maxDailyOtpRequests <= 0) throw ApiError.forbidden("OTP API access is not enabled for your plan");
    const device = await this.getDevice(userId);
    const simSubscriptionId = resolveSimSubscriptionId(
      device.sims || [],
      device.defaultSubscriptionId,
      record.simSubscriptionId
    );
    await checkOtpLimit(() =>
      this.reserveQuota(userId, limits.maxDailyOtpRequests)
    );
    const { code, salt, otpHash } = createCode();
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);
    const campaign = await SmsService.createBulkCampaign(userId, device._id.toString(), { campaignName: "OTP Verification", recipients: record.recipient, messageBody: `Your MessageLab verification code is ${code}. It expires in 5 minutes.`, simSubscriptionId }, req, undefined, expiresAt);
    record.otpHash = otpHash;
    record.otpSalt = salt;
    record.expiresAt = expiresAt;
    record.status = "pending";
    record.attempts = 0;
    record.resendCount += 1;
    record.smsCampaignId = new mongoose.Types.ObjectId(campaign.campaignId);
    record.deviceId = device._id;
    record.simSubscriptionId = simSubscriptionId;
    await record.save();
    await SecurityService.recordAuditLog({ userId, action: "OTP_RESENT", entityType: "OtpVerification", entityId: record._id.toString(), req, metadata: { requestId } });
    return { requestId, expiresAt: record.expiresAt, resendCount: record.resendCount, status: record.status };
  }

  static async status(userId: string, requestId: string) {
    const record = await OtpVerification.findOne({ requestId, userId }).lean();
    if (!record) throw ApiError.notFound("Verification request not found");
    let deliveryStatus = "created";
    if (record.smsCampaignId) {
      const campaign = await SmsService.getCampaignById(userId, record.smsCampaignId.toString());
      deliveryStatus = campaign.status;
    }
    return { requestId, status: record.status, deliveryStatus, expiresAt: record.expiresAt, attempts: record.attempts, resendCount: record.resendCount };
  }

  static async verify(userId: string, requestId: string, code: string, req: Request) {
    await ensureOtpLimitStoreAvailable();

    for (let retry = 0; retry < 10; retry += 1) {
      const record = await OtpVerification.findOne({ requestId, userId });
      if (!record) throw ApiError.notFound("Verification request not found");
      if (record.status !== "pending") {
        return { verified: record.status === "verified", status: record.status };
      }

      const now = new Date();
      if (record.expiresAt <= now) {
        const expired = await OtpVerification.findOneAndUpdate(
          {
            _id: record._id,
            status: "pending",
            expiresAt: { $lte: now },
          },
          { $set: { status: "expired" } },
          { new: true }
        );
        if (expired) return { verified: false, status: "expired" };
        continue;
      }

      if (record.attempts >= MAX_ATTEMPTS) {
        const failed = await OtpVerification.findOneAndUpdate(
          { _id: record._id, status: "pending", attempts: { $gte: MAX_ATTEMPTS } },
          {
            $set: {
              status: "failed",
              failureReason: "Maximum verification attempts exceeded",
            },
          },
          { new: true }
        );
        if (failed) return { verified: false, status: "failed" };
        continue;
      }

      const expected = Buffer.from(record.otpHash, "hex");
      const actual = hashCode(code, record.otpSalt);
      const isCorrect =
        expected.length === actual.length &&
        crypto.timingSafeEqual(expected, actual);
      const nextAttempts = record.attempts + 1;
      const update: {
        $inc: { attempts: number };
        $set?: Record<string, unknown>;
      } = {
        $inc: { attempts: 1 },
      };

      if (isCorrect) {
        update.$set = { status: "verified", verifiedAt: now };
      } else if (nextAttempts >= MAX_ATTEMPTS) {
        update.$set = {
          status: "failed",
          failureReason: "Maximum verification attempts exceeded",
        };
      }

      const updated = await OtpVerification.findOneAndUpdate(
        {
          _id: record._id,
          status: "pending",
          expiresAt: { $gt: now },
          attempts: record.attempts,
          otpHash: record.otpHash,
          otpSalt: record.otpSalt,
        },
        update,
        { new: true }
      );

      if (!updated) continue;

      if (isCorrect) {
        await SecurityService.recordAuditLog({
          userId,
          action: "OTP_VERIFIED",
          entityType: "OtpVerification",
          entityId: record._id.toString(),
          req,
          metadata: { requestId },
        });
        return { verified: true, status: "verified" };
      }

      return {
        verified: false,
        status: updated.status,
        attemptsRemaining: Math.max(0, MAX_ATTEMPTS - updated.attempts),
      };
    }

    throw ApiError.serviceUnavailable("OTP verification is busy; please retry");
  }
}