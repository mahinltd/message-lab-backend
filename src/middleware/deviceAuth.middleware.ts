import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { Device } from "../models/Device";
import { ApiError } from "../utils/ApiError";
import { getEffectiveDeviceStatus } from "../services/device.service";
import { getRedisSafe } from "../lib/redis";
import { getClientIp } from "../utils/ip";
import { logger } from "../utils/logger";

const INVALID_DEVICE_AUTH_LIMIT = 300;
const INVALID_DEVICE_AUTH_WINDOW_SECONDS = 15 * 60;

async function checkInvalidDeviceAuthLimit(ip: string): Promise<void> {
  const redis = getRedisSafe();
  if (!redis) {
    throw ApiError.serviceUnavailable("Device authentication is unavailable");
  }

  try {
    const failures = Number(
      await redis.get(`rate_limit:device_auth_fail:${ip}`)
    ) || 0;
    if (failures >= INVALID_DEVICE_AUTH_LIMIT) {
      throw ApiError.tooManyRequests("Too many invalid device authentication attempts");
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error("Device authentication failure limit could not be checked");
    throw ApiError.serviceUnavailable("Device authentication is unavailable");
  }
}

async function recordInvalidDeviceAuth(ip: string): Promise<void> {
  const redis = getRedisSafe();
  if (!redis) {
    throw ApiError.serviceUnavailable("Device authentication is unavailable");
  }

  try {
    const key = `rate_limit:device_auth_fail:${ip}`;
    const failures = await redis.incr(key);
    const ttl = Number(await redis.ttl(key));
    if (failures === 1 || ttl < 0) {
      await redis.expire(key, INVALID_DEVICE_AUTH_WINDOW_SECONDS);
    }
  } catch {
    logger.error("Device authentication failure could not be recorded");
    throw ApiError.serviceUnavailable("Device authentication is unavailable");
  }
}

/**
 * Device authentication middleware.
 * Validates the device token sent in the Authorization header.
 * Expected format: Authorization: DeviceToken <token>
 */
export const authenticateDevice = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("DeviceToken ")) {
      throw ApiError.unauthorized("Device token is required");
    }

    const ip = getClientIp(req);
    await checkInvalidDeviceAuthLimit(ip);

    const rawToken = authHeader.split(" ")[1];

    if (!rawToken || rawToken.trim().length === 0) {
      await recordInvalidDeviceAuth(ip);
      throw ApiError.unauthorized("Device token is required");
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(rawToken)
      .digest("hex");

    const device = await Device.findOne({ deviceTokenHash: tokenHash });

    if (!device) {
      await recordInvalidDeviceAuth(ip);
      throw ApiError.unauthorized("Invalid device token");
    }

    const status = getEffectiveDeviceStatus(device);

    const isGatewayEnable = req.path === "/gateway/enable";
    if (!isGatewayEnable && (status === "disabled" || status === "suspended")) {
      await recordInvalidDeviceAuth(ip);
      throw ApiError.forbidden(
        `Device is ${status}. Please reconnect or contact support.`
      );
    }

    // Attach device to request (type-safe via express.d.ts)
    req.device = {
      deviceId: device._id.toString(),
      userId: device.userId.toString(),
      deviceName: device.deviceName,
      status,
      gatewayState: device.gatewayState ?? "on",
      incomingSmsForwardingEnabled:
        device.incomingSmsForwardingEnabled ?? false,
    };

    next();
  } catch (error) {
    next(error);
  }
};