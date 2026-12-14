import crypto from "crypto";
import mongoose from "mongoose";
import QRCode from "qrcode";
import {
  Device,
  IDevice,
  IDeviceSim,
  DeviceStatus,
} from "../models/Device";
import { DevicePairingCode } from "../models/DevicePairingCode";
import { IncomingSms } from "../models/IncomingSms";
import { ApiError } from "../utils/ApiError";
import { SecurityService } from "./security.service";
import { EmailService } from "./email.service";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import { Request } from "express";
import { PairDeviceInput, HeartbeatInput } from "../validators/device.validator";
import { SubscriptionService } from "./subscription.service";
import { SmsJob } from "../models/SmsJob";
import { SmsCampaign } from "../models/SmsCampaign";
import { SmsQueueService } from "./smsQueue.service";
import { User } from "../models/User";
import { getStartOfDayInTimeZone } from "../utils/timezone";
import { applySimSettings, mergeReportedSims } from "../utils/simSettings";
import { isIncomingSmsEncryptionConfigured } from "../utils/incomingSmsCrypto";
const DEVICE_OFFLINE_TIMEOUT_MS = 5 * 60 * 1000;

export function getEffectiveDeviceStatus(
  device: Pick<IDevice, "status" | "lastSeenAt">
): DeviceStatus {
  if (
    device.status === "active" &&
    (!device.lastSeenAt ||
      device.lastSeenAt.getTime() < Date.now() - DEVICE_OFFLINE_TIMEOUT_MS)
  ) {
    return "offline";
  }

  return device.status;
}

export interface PairingCodeResult {
  code: string;
  expiresAt: Date;
  qrCodeDataUrl: string;
}

export interface PairDeviceResult {
  deviceToken: string;
  deviceId: string;
  userId: string;
  deviceName: string;
  alreadyPaired: boolean;
  resumed?: boolean;
  status?: DeviceStatus;
  gatewayState?: "on" | "off";
}

export interface ResumeCodeResult {
  code: string;
  expiresAt: Date;
  qrCodeDataUrl: string;
}

function generateDeviceToken() {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto
    .createHash("sha256")
    .update(rawToken)
    .digest("hex");

  return { rawToken, tokenHash };
}

export class DeviceService {
  private static async buildQrCode(
    code: string,
    userId: mongoose.Types.ObjectId,
    deviceName: string,
    expiresAt: Date,
    targetDeviceId?: string
  ): Promise<string> {
    const qrPayload = JSON.stringify({
      type: "MESSAGELAB_PAIRING",
      code,
      userId: userId.toString(),
      deviceName,
      expiresAt: expiresAt.toISOString(),
      ...(targetDeviceId ? { targetDeviceId } : {}),
    });

    return QRCode.toDataURL(qrPayload, {
      width: 300,
      margin: 2,
      color: { dark: "#1a1a2e", light: "#ffffff" },
      errorCorrectionLevel: "M",
    });
  }

  /**
   * Generate a 6-digit pairing code and QR code for the user.
   * Invalidates any previous unused codes.
   */
  static async generatePairingCode(
    userId: mongoose.Types.ObjectId,
    deviceName: string,
    req: Request
  ): Promise<PairingCodeResult> {
    // Check device limit
    const [activeDeviceCount, limits] = await Promise.all([
      Device.countDocuments({
        userId,
        status: { $in: ["active", "offline", "paused"] },
      }),
      SubscriptionService.getUserLimits(userId.toString()),
    ]);
    if (activeDeviceCount >= limits.maxDevices) {
      throw ApiError.forbidden(
        `Device limit reached. Maximum ${limits.maxDevices} device(s) allowed on your current plan. Please disconnect an existing device first.`,
        { code: "DEVICE_LIMIT_REACHED" }
      );
    }

    // Invalidate previous unused codes
    await DevicePairingCode.updateMany(
      { userId, usedAt: null },
      { $set: { usedAt: new Date() } }
    );

    // Generate 6-digit code
    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    await DevicePairingCode.create({
      userId,
      code,
      expiresAt,
    });

    const qrCodeDataUrl = await this.buildQrCode(
      code,
      userId,
      deviceName,
      expiresAt
    );

    void SecurityService.recordAuditLog({
      userId,
      action: "DEVICE_PAIRING_CODE_GENERATED",
      entityType: "Device",
      req,
      metadata: { deviceName },
    });

    return { code, expiresAt, qrCodeDataUrl };
  }

  static async generateResumeCode(
    userId: string,
    deviceId: string,
    req: Request
  ): Promise<ResumeCodeResult> {
    const device = await Device.findOne({ _id: deviceId, userId });
    if (!device) throw ApiError.notFound("Device not found");
    if (device.status !== "disabled") {
      throw ApiError.conflict("Only disabled devices can be resumed");
    }

    await DevicePairingCode.updateMany(
      { userId, targetDeviceId: device._id, usedAt: null },
      { $set: { usedAt: new Date() } }
    );

    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await DevicePairingCode.create({
      userId,
      code,
      targetDeviceId: device._id,
      expiresAt,
    });

    const qrCodeDataUrl = await this.buildQrCode(
      code,
      new mongoose.Types.ObjectId(userId),
      device.deviceName,
      expiresAt,
      device._id.toString()
    );

    await SecurityService.recordAuditLog({
      userId: new mongoose.Types.ObjectId(userId),
      action: "DEVICE_RESUME_CODE_GENERATED",
      entityType: "Device",
      entityId: device._id.toString(),
      req,
    });

    return { code, expiresAt, qrCodeDataUrl };
  }

  /**
   * Verify pairing code and register the device.
   * Returns a raw device token (shown only once to the app).
   */
  static async pairDevice(
    input: PairDeviceInput,
    req: Request
  ): Promise<PairDeviceResult> {
    const now = new Date();

    const replayDevice = async (device: IDevice): Promise<PairDeviceResult> => {
      const { rawToken, tokenHash } = generateDeviceToken();
      device.deviceTokenHash = tokenHash;
      device.clientDeviceId = input.clientDeviceId;
      device.deviceName = input.deviceName;
      device.deviceModel = input.deviceModel || null;
      device.androidVersion = input.androidVersion || null;
      device.appVersion = input.appVersion || null;
      device.pairingIdempotencyKey = input.idempotencyKey || null;
      device.status = "active";
      device.gatewayState = "on";
      device.lastSeenAt = now;
      device.disconnectedAt = null;
      await device.save();

      logger.info("Idempotent device pairing replay returned existing device", {
        deviceId: device._id.toString(),
        userId: device.userId.toString(),
        idempotencyKey: input.idempotencyKey,
      });

      return {
        deviceToken: rawToken,
        deviceId: device._id.toString(),
        userId: device.userId.toString(),
        deviceName: device.deviceName,
        alreadyPaired: true,
      };
    };

    if (input.idempotencyKey) {
      const existingDevice = await Device.findOne({
        pairingIdempotencyKey: input.idempotencyKey,
      });

      if (existingDevice) {
        return replayDevice(existingDevice);
      }
    }

    const pairingRecord = await DevicePairingCode.findOneAndUpdate(
      {
        code: input.pairingCode,
        usedAt: null,
        expiresAt: { $gt: now },
      },
      {
        $set: {
          usedAt: now,
          idempotencyKey: input.idempotencyKey ?? null,
        },
      },
      { new: true }
    );

    if (!pairingRecord) {
      const existingCode = await DevicePairingCode.findOne({
        code: input.pairingCode,
      });

      if (!existingCode) {
        await SecurityService.recordSecurityEvent({
          eventType: "INVALID_DEVICE_PAIRING_CODE",
          severity: "medium",
          req,
          description: "Invalid device pairing code attempt",
        });

        throw ApiError.badRequest("Invalid pairing code", {
          code: "PAIRING_CODE_INVALID",
        });
      }

      if (existingCode.expiresAt <= now) {
        throw ApiError.badRequest(
          "Pairing code has expired. Please generate a new one.",
          { code: "PAIRING_CODE_EXPIRED" }
        );
      }

      if (
        input.idempotencyKey &&
        existingCode.usedAt &&
        existingCode.idempotencyKey === input.idempotencyKey
      ) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const device = await Device.findOne({
            pairingIdempotencyKey: input.idempotencyKey,
          });

          if (device) {
            return replayDevice(device);
          }

          if (attempt < 4) {
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }
      }

      if (
        existingCode.usedAt &&
        input.idempotencyKey &&
        existingCode.idempotencyKey !== input.idempotencyKey
      ) {
        throw ApiError.conflict("Pairing code has already been used", {
          code: "PAIRING_CODE_INVALID",
        });
      }

      throw ApiError.badRequest("Invalid pairing code", {
        code: "PAIRING_CODE_INVALID",
      });
    }

    let device: IDevice | null = null;
    let connectedDevice: IDevice | null = null;

    try {
      const { rawToken, tokenHash } = generateDeviceToken();

      if (pairingRecord.targetDeviceId) {
        const targetDevice = await Device.findOne({
          _id: pairingRecord.targetDeviceId,
          userId: pairingRecord.userId,
        });
        if (!targetDevice) throw ApiError.notFound("Resume target device not found");
        if (targetDevice.status === "suspended") {
          throw ApiError.forbidden("Device suspended by administrator");
        }

        targetDevice.deviceTokenHash = tokenHash;
        targetDevice.deviceName = input.deviceName;
        targetDevice.deviceModel = input.deviceModel || null;
        targetDevice.androidVersion = input.androidVersion || null;
        targetDevice.appVersion = input.appVersion || null;
        targetDevice.status = "active";
        targetDevice.gatewayState = "on";
        targetDevice.connectedAt = now;
        targetDevice.lastSeenAt = now;
        targetDevice.disconnectedAt = null;
        targetDevice.disabledReason = null;
        targetDevice.lastHeartbeat = {
          ...(targetDevice.lastHeartbeat || {}),
          lastSeenAt: now,
        };
        await targetDevice.save();

        void SecurityService.recordAuditLog({
          userId: pairingRecord.userId,
          action: "DEVICE_RECONNECTED",
          entityType: "Device",
          entityId: targetDevice._id.toString(),
          req,
        });

        return {
          deviceToken: rawToken,
          deviceId: targetDevice._id.toString(),
          userId: targetDevice.userId.toString(),
          deviceName: targetDevice.deviceName,
          alreadyPaired: true,
          resumed: true,
        };
      }

      const existingDevice = await Device.findOne({
        userId: pairingRecord.userId,
        clientDeviceId: input.clientDeviceId,
      });

      if (existingDevice) {
        if (existingDevice.status === "suspended") {
          throw ApiError.forbidden(
            "Device is suspended. Please contact support."
          );
        }

        existingDevice.deviceTokenHash = tokenHash;
        existingDevice.deviceName = input.deviceName;
        existingDevice.deviceModel = input.deviceModel || null;
        existingDevice.androidVersion = input.androidVersion || null;
        existingDevice.appVersion = input.appVersion || null;
        existingDevice.pairingIdempotencyKey = input.idempotencyKey || null;
        existingDevice.status = "active";
        existingDevice.gatewayState = "on";
        existingDevice.connectedAt = now;
        existingDevice.lastSeenAt = now;
        existingDevice.disconnectedAt = null;
        existingDevice.disabledReason = null;
        await existingDevice.save();

        pairingRecord.deviceId = existingDevice._id;
        await pairingRecord.save();

        return {
          deviceToken: rawToken,
          deviceId: existingDevice._id.toString(),
          userId: pairingRecord.userId.toString(),
          deviceName: existingDevice.deviceName,
          alreadyPaired: true,
        };
      }

      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const activeDeviceCount = await Device.countDocuments({
            userId: pairingRecord.userId,
            status: { $in: ["active", "offline", "paused"] },
          }).session(session);
          const limits = await SubscriptionService.getUserLimits(pairingRecord.userId.toString());
          if (activeDeviceCount >= limits.maxDevices) {
            throw ApiError.forbidden(
              `Device limit reached. Maximum ${limits.maxDevices} device(s) allowed on your current plan. Please disconnect an existing device first.`,
              { code: "DEVICE_LIMIT_REACHED" }
            );
          }

          const createdDevices = await Device.create([{
            userId: pairingRecord.userId,
            clientDeviceId: input.clientDeviceId,
            deviceName: input.deviceName,
            deviceModel: input.deviceModel || undefined,
            androidVersion: input.androidVersion || undefined,
            appVersion: input.appVersion || undefined,
            pairingIdempotencyKey: input.idempotencyKey || undefined,
            deviceTokenHash: tokenHash,
            status: "active",
            gatewayState: "on",
            connectedAt: now,
            lastSeenAt: now,
            lastHeartbeat: { lastSeenAt: now },
          }], { session });
          connectedDevice = createdDevices[0];
          device = connectedDevice;
          pairingRecord.deviceId = connectedDevice._id;
          await pairingRecord.save({ session });
        });
      } finally {
        await session.endSession();
      }
      if (!connectedDevice) throw ApiError.internal("Device could not be created");
      const committedDevice = connectedDevice as IDevice;

      void SecurityService.recordAuditLog({
        userId: pairingRecord.userId,
        action: "DEVICE_CONNECTED",
        entityType: "Device",
        entityId: committedDevice._id.toString(),
        req,
        metadata: {
          deviceName: input.deviceName,
          deviceModel: input.deviceModel,
          androidVersion: input.androidVersion,
          idempotencyKey: input.idempotencyKey,
        },
      });

      const UserModel = mongoose.model("User");
      void UserModel.findById(pairingRecord.userId).then((user) => {
        if (!user) return;
        return EmailService.sendDeviceAlertEmail(
          user.email,
          user.name,
          "connected",
          input.deviceName,
          `${env.FRONTEND_URL}/dashboard/devices`,
          req.ip,
        );
      }).catch((error) => logger.warn("Device alert email failed", { error }));

      logger.info("Device connected successfully", {
        userId: pairingRecord.userId.toString(),
        deviceId: committedDevice._id.toString(),
        deviceName: input.deviceName,
      });

      return {
        deviceToken: rawToken,
        deviceId: committedDevice._id.toString(),
        userId: pairingRecord.userId.toString(),
        deviceName: committedDevice.deviceName,
        alreadyPaired: false,
      };
    } catch (error) {
      await DevicePairingCode.updateOne(
        {
          _id: pairingRecord._id,
          usedAt: now,
          idempotencyKey: input.idempotencyKey ?? null,
        },
        {
          $set: { usedAt: null, idempotencyKey: null },
          $unset: { deviceId: 1 },
        }
      );

      const rollbackDevice = device as IDevice | null;
      if (rollbackDevice) {
        await Device.deleteOne({ _id: rollbackDevice._id });
      }

      throw error;
    }
  }

  /**
   * Process heartbeat from the Android device.
   */
  static async processHeartbeat(
    deviceId: string,
    input: HeartbeatInput
  ): Promise<{ status: string }> {
    const now = new Date();

    const currentDevice = await Device.findById(deviceId);
    if (!currentDevice) throw ApiError.notFound("Device not found");
    const simSettings =
      input.sims === undefined
        ? undefined
        : mergeReportedSims(
            currentDevice.sims || [],
            currentDevice.defaultSubscriptionId,
            input.sims
          );

    const device = await Device.findByIdAndUpdate(
      deviceId,
      {
        lastSeenAt: now,
        "lastHeartbeat.batteryLevel": input.batteryLevel,
        "lastHeartbeat.isCharging": input.isCharging,
        "lastHeartbeat.networkType": input.networkType,
        "lastHeartbeat.hasSim": input.hasSim,
        "lastHeartbeat.smsPermissionGranted": input.smsPermissionGranted,
        "lastHeartbeat.isSmsCapable": input.isSmsCapable,
        "lastHeartbeat.appVersion": input.appVersion,
        ...(input.backgroundAllowed !== undefined
          ? { "lastHeartbeat.backgroundAllowed": input.backgroundAllowed }
          : {}),
        "lastHeartbeat.lastSeenAt": now,
        status: "active",
        ...(simSettings !== undefined ? simSettings : {}),
      },
      { new: true }
    );

    if (!device) {
      throw ApiError.notFound("Device not found");
    }

    return { status: device.status };
  }

  static async enableGateway(deviceId: string, req: Request): Promise<PairDeviceResult> {
    const device = await Device.findById(deviceId);
    if (!device) throw ApiError.notFound("Device not found");
    if (device.status === "suspended") {
      throw ApiError.forbidden("Device suspended by administrator");
    }
    if (device.status === "disabled") {
      throw ApiError.forbidden(
        "Device was disconnected from the web dashboard. Reconnect using a resume code."
      );
    }

    const { rawToken, tokenHash } = generateDeviceToken();
    const now = new Date();
    device.deviceTokenHash = tokenHash;
    device.gatewayState = "on";
    device.status = "active";
    device.disconnectedAt = null;
    device.disabledReason = null;
    device.lastSeenAt = now;
    device.lastHeartbeat = {
      ...(device.lastHeartbeat || {}),
      lastSeenAt: now,
    };
    await device.save();

    await SecurityService.recordAuditLog({
      userId: device.userId,
      action: "DEVICE_GATEWAY_ENABLED",
      entityType: "Device",
      entityId: device._id.toString(),
      req,
    });

    return {
      deviceToken: rawToken,
      deviceId: device._id.toString(),
      userId: device.userId.toString(),
      deviceName: device.deviceName,
      status: "active",
      alreadyPaired: true,
      gatewayState: "on",
      resumed: true,
    };
  }

  static async disableGateway(deviceId: string, req: Request): Promise<void> {
    const device = await Device.findById(deviceId);
    if (!device) throw ApiError.notFound("Device not found");
    if (device.status === "suspended") {
      throw ApiError.forbidden("Device suspended by administrator");
    }

    device.gatewayState = "off";
    device.status = "paused";
    await device.save();
    await SecurityService.recordAuditLog({
      userId: device.userId,
      action: "DEVICE_GATEWAY_DISABLED",
      entityType: "Device",
      entityId: device._id.toString(),
      req,
    });
  }

  static async setGatewayEnabled(
    deviceId: string,
    enabled: boolean,
    req: Request
  ): Promise<{ enabled: boolean }> {
    const device = await Device.findById(deviceId);
    if (!device) throw ApiError.notFound("Device not found");
    if (device.status === "suspended") {
      throw ApiError.forbidden("Device suspended by administrator");
    }
    if (device.status === "disabled") {
      throw ApiError.forbidden("Device is disconnected");
    }

    device.gatewayState = enabled ? "on" : "off";
    if (enabled && device.status === "paused") {
      const lastSeenAt = device.lastSeenAt?.getTime() ?? 0;
      device.status =
        lastSeenAt >= Date.now() - DEVICE_OFFLINE_TIMEOUT_MS
          ? "active"
          : "offline";
    }
    await device.save();

    await SecurityService.recordAuditLog({
      userId: device.userId,
      action: enabled ? "DEVICE_GATEWAY_ENABLED" : "DEVICE_GATEWAY_DISABLED",
      entityType: "Device",
      entityId: device._id.toString(),
      req,
    });

    return { enabled: device.gatewayState === "on" };
  }

  static async renameDevice(
    deviceId: string,
    deviceName: string,
    req: Request
  ): Promise<{ deviceId: string; deviceName: string }> {
    const device = await Device.findById(deviceId);
    if (!device) throw ApiError.notFound("Device not found");
    if (device.status === "disabled") {
      throw ApiError.forbidden("Device is disconnected");
    }

    device.deviceName = deviceName;
    await device.save();

    await SecurityService.recordAuditLog({
      userId: device.userId,
      action: "DEVICE_RENAMED",
      entityType: "Device",
      entityId: device._id.toString(),
      req,
      metadata: { deviceName },
    });

    return { deviceId: device._id.toString(), deviceName: device.deviceName };
  }

  static async getDeviceDashboard(deviceId: string) {
    const device = await Device.findById(deviceId);
    if (!device) throw ApiError.notFound("Device not found");

    const user = await User.findById(device.userId).select("timeZone").lean();
    const now = new Date();
    let startOfDay: Date;
    try {
      startOfDay = getStartOfDayInTimeZone(
        now,
        user?.timeZone || "Asia/Dhaka"
      );
    } catch (error) {
      if (!(error instanceof RangeError) || !user?.timeZone) throw error;
      logger.warn("Invalid stored time zone; using Asia/Dhaka for dashboard counts", {
        userId: device.userId.toString(),
      });
      startOfDay = getStartOfDayInTimeZone(now, "Asia/Dhaka");
    }

    const [sent, received, failed, queueLength] = await Promise.all([
      SmsJob.countDocuments({
        deviceId: device._id,
        status: "sent",
        sentAt: { $gte: startOfDay, $lt: now },
      }),
      IncomingSms.countDocuments({
        userId: device.userId,
        deviceId: device._id,
        receivedAt: { $gte: startOfDay, $lt: now },
      }),
      SmsJob.countDocuments({
        deviceId: device._id,
        status: "failed",
        failedAt: { $gte: startOfDay, $lt: now },
      }),
      SmsQueueService.getQueueLength(device._id.toString()),
    ]);

    return {
      gateway: { enabled: device.gatewayState === "on" },
      device: {
        id: device._id.toString(),
        name: device.deviceName,
        status: getEffectiveDeviceStatus(device),
        lastHeartbeatAt:
          device.lastHeartbeat?.lastSeenAt ?? device.lastSeenAt ?? null,
      },
      today: {
        sent,
        received,
        failed,
        total: sent + received + failed,
      },
      queueLength,
      sims: device.sims.map((sim) => ({
        slot: sim.slot,
        subscriptionId: sim.subscriptionId,
        carrier: sim.carrier,
        phoneNumber: sim.phoneNumber,
        networkType: sim.networkType,
        signalLevel: sim.signalLevel,
      })),
      serverTime: now.toISOString(),
    };
  }

  static async getDeviceSimSettings(deviceId: string) {
    const device = await Device.findById(deviceId);
    if (!device) throw ApiError.notFound("Device not found");

    return {
      defaultSubscriptionId: device.defaultSubscriptionId ?? null,
      sims: device.sims.map((sim) => ({
        slot: sim.slot,
        subscriptionId: sim.subscriptionId,
        carrier: sim.carrier,
        phoneNumber: sim.phoneNumber,
        networkType: sim.networkType,
        signalLevel: sim.signalLevel,
        enabled: sim.enabled,
      })),
    };
  }

  static async updateDeviceSimSettings(
    deviceId: string,
    input: {
      defaultSubscriptionId?: string | null;
      sims?: Array<{ subscriptionId: string; enabled: boolean }>;
    },
    req: Request
  ) {
    const device = await Device.findById(deviceId);
    if (!device) throw ApiError.notFound("Device not found");

    const currentSims: IDeviceSim[] = device.sims.map((sim) => ({
      slot: sim.slot,
      subscriptionId: sim.subscriptionId,
      carrier: sim.carrier,
      phoneNumber: sim.phoneNumber,
      networkType: sim.networkType,
      signalLevel: sim.signalLevel,
      enabled: sim.enabled,
    }));
    const { sims, defaultSubscriptionId } = applySimSettings(
      currentSims,
      device.defaultSubscriptionId,
      input
    );

    device.sims = sims;
    device.defaultSubscriptionId = defaultSubscriptionId;
    await device.save();

    await SecurityService.recordAuditLog({
      userId: device.userId,
      action: "DEVICE_SIM_SETTINGS_UPDATED",
      entityType: "Device",
      entityId: device._id.toString(),
      req,
      metadata: {
        enabledSimCount: sims.filter((sim) => sim.enabled).length,
        hasDefaultSubscription: defaultSubscriptionId !== null,
      },
    });

    return {
      defaultSubscriptionId,
      sims: sims.map((sim) => ({ ...sim })),
    };
  }

  static async setIncomingSmsForwardingConsent(
    userId: string,
    deviceId: string,
    enabled: boolean,
    req: Request
  ): Promise<{ enabled: boolean }> {
    if (enabled && !isIncomingSmsEncryptionConfigured()) {
      throw ApiError.serviceUnavailable(
        "Incoming SMS encryption must be configured before forwarding is enabled"
      );
    }

    const device = await Device.findOne({ _id: deviceId, userId });
    if (!device) {
      throw ApiError.notFound("Device not found or does not belong to this account");
    }

    device.incomingSmsForwardingEnabled = enabled;
    await device.save();

    await SecurityService.recordAuditLog({
      userId: device.userId,
      action: enabled
        ? "INCOMING_SMS_FORWARDING_ENABLED"
        : "INCOMING_SMS_FORWARDING_DISABLED",
      entityType: "Device",
      entityId: device._id.toString(),
      req,
      metadata: { enabled },
    });

    return { enabled: device.incomingSmsForwardingEnabled };
  }

  static async getIncomingSmsForwardingConsent(
    userId: string,
    deviceId: string
  ): Promise<{ enabled: boolean }> {
    const device = await Device.findOne({ _id: deviceId, userId }).select(
      "incomingSmsForwardingEnabled"
    );
    if (!device) {
      throw ApiError.notFound("Device not found or does not belong to this account");
    }

    return { enabled: device.incomingSmsForwardingEnabled ?? false };
  }

  /**
   * Disconnect a device (user-initiated).
   */
  static async disconnectDevice(
    userId: string,
    deviceId: string,
    req: Request
  ): Promise<void> {
    const session = await mongoose.startSession();
    let cancelledJobs = 0;
    const disconnectedAt = new Date();

    try {
      await session.withTransaction(async () => {
        const device = await Device.findOne({ _id: deviceId, userId }).session(session);
        if (!device) {
          throw ApiError.notFound(
            "Device not found or does not belong to this account"
          );
        }

        device.status = "disabled";
        device.gatewayState = "off";
        device.disconnectedAt = disconnectedAt;
        device.disabledReason = "Disconnected by user";
        await device.save({ session });

        const queuedJobs = await SmsJob.find({
          deviceId: device._id,
          status: "queued",
        })
          .select("campaignId")
          .session(session)
          .lean();
        const campaignIds = [
          ...new Set(queuedJobs.map((job) => job.campaignId.toString())),
        ];

        const result = await SmsJob.updateMany(
          { deviceId: device._id, status: "queued" },
          {
            $set: {
              status: "cancelled",
              failureReason: "Device disconnected",
            },
          },
          { session }
        );
        cancelledJobs = result.modifiedCount;

        for (const campaignId of campaignIds) {
          const remainingJobs = await SmsJob.countDocuments({
            campaignId,
            status: { $in: ["queued", "assigned", "processing", "sending"] },
          }).session(session);

          if (remainingJobs === 0) {
            await SmsCampaign.updateOne(
              {
                _id: campaignId,
                status: { $in: ["queued", "processing", "paused"] },
              },
              {
                $set: {
                  status: "cancelled",
                  cancelledAt: disconnectedAt,
                  completedAt: disconnectedAt,
                  cancelReason: "Device disconnected",
                },
              },
              { session }
            );
          }
        }
      });
    } finally {
      await session.endSession();
    }

    const disconnectedDevice = await Device.findOne({ _id: deviceId, userId });
    if (!disconnectedDevice) {
      throw ApiError.notFound(
        "Device not found or does not belong to this account"
      );
    }

    await SmsQueueService.clearDeviceQueue(disconnectedDevice._id.toString());

    await SecurityService.recordAuditLog({
      userId: new mongoose.Types.ObjectId(userId),
      action: "DEVICE_DISCONNECTED",
      entityType: "Device",
      entityId: disconnectedDevice._id.toString(),
      req,
      metadata: { deviceName: disconnectedDevice.deviceName, cancelledJobs },
    });

    const user = await mongoose.model("User").findById(userId);
    if (user) {
      const emailSent = await EmailService.sendDeviceAlertEmail(
        user.email,
        user.name,
        "disconnected",
        disconnectedDevice.deviceName,
        `${env.FRONTEND_URL}/dashboard/devices`,
        req.ip
      );

      if (!emailSent) {
        logger.warn("Device disconnection email could not be sent", {
          deviceId,
          userId,
          email: user.email,
        });
      }
    }

    logger.info("Device disconnected", {
      userId,
      deviceId,
      deviceName: disconnectedDevice.deviceName,
    });
  }

  static async deleteDisabledDevice(
    userId: string,
    deviceId: string,
    req: Request
  ): Promise<void> {
    const device = await Device.findOne({ _id: deviceId, userId });
    if (!device) throw ApiError.notFound("Device not found");
    if (device.status !== "disabled") {
      throw ApiError.conflict("Only disabled devices can be deleted");
    }

    await IncomingSms.deleteMany({ deviceId: device._id });
    await DevicePairingCode.deleteMany({
      $or: [{ deviceId: device._id }, { targetDeviceId: device._id }],
    });
    await Device.deleteOne({ _id: device._id });
    await SecurityService.recordAuditLog({
      userId: new mongoose.Types.ObjectId(userId),
      action: "DEVICE_DELETED",
      entityType: "Device",
      entityId: deviceId,
      req,
    });
  }

  /**
   * Get all devices for a user.
   */
  static async getUserDevices(userId: string): Promise<IDevice[]> {
    const devices = await Device.find({ userId })
      .select("-deviceTokenHash -pairingIdempotencyKey")
      .sort({ createdAt: -1 })
      .lean();
    return devices.map((device) => ({
      ...device,
      gatewayState: device.gatewayState ?? "on",
      incomingSmsForwardingEnabled:
        device.incomingSmsForwardingEnabled ?? false,
      status: getEffectiveDeviceStatus(device),
    })) as unknown as IDevice[];
  }

  /**
   * Get a single device by ID (with ownership check).
   */
  static async getDeviceById(
    userId: string,
    deviceId: string
  ): Promise<IDevice | null> {
    const device = await Device.findOne({ _id: deviceId, userId })
      .select("-deviceTokenHash -pairingIdempotencyKey")
      .lean();
    return device
      ? ({
          ...device,
          gatewayState: device.gatewayState ?? "on",
          incomingSmsForwardingEnabled:
            device.incomingSmsForwardingEnabled ?? false,
          status: getEffectiveDeviceStatus(device),
        } as unknown as IDevice)
      : null;
  }

  /**
   * Mark stale devices as offline.
   * Devices without heartbeat for more than 5 minutes are considered offline.
   */
  static async markStaleDevicesOffline(): Promise<number> {
    const threshold = new Date(Date.now() - DEVICE_OFFLINE_TIMEOUT_MS);

    const result = await Device.updateMany(
      {
        status: "active",
        lastSeenAt: { $lt: threshold },
      },
      {
        $set: { status: "offline" },
      }
    );

    if (result.modifiedCount > 0) {
      logger.info("Marked stale devices as offline", {
        count: result.modifiedCount,
      });
    }

    return result.modifiedCount;
  }
}