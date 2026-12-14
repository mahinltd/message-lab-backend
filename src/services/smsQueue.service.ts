import { getRedisSafe } from "../lib/redis";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import { ApiError } from "../utils/ApiError";

/**
 * SMS Queue Service using Redis.
 * Manages device-specific queues and enforces minimum delay between sends.
 */

const QUEUE_PREFIX = "sms:queue:";
const QUEUE_MEMBERS_PREFIX = "sms:queue_members:";
const LAST_SEND_PREFIX = "sms:last_send:";
const DEVICE_LOCK_PREFIX = "sms:device_lock:";

const ENQUEUE_SCRIPT = `
local added = 0
for i = 1, #ARGV do
  if redis.call("SADD", KEYS[2], ARGV[i]) == 1 then
    redis.call("RPUSH", KEYS[1], ARGV[i])
    added = added + 1
  end
end
return added
`;

const POP_SCRIPT = `
local jobId = redis.call("LPOP", KEYS[1])
if jobId then
  redis.call("SREM", KEYS[2], jobId)
end
return jobId
`;

const CLEAR_QUEUE_SCRIPT = `
return redis.call("DEL", KEYS[1], KEYS[2])
`;

async function runRedisCommand<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch {
    throw ApiError.serviceUnavailable("SMS queue is unavailable");
  }
}

export class SmsQueueService {
  /**
   * Enqueue job IDs to a device's queue.
   */
  static async enqueueJobs(deviceId: string, jobIds: string[]): Promise<number> {
    const redis = getRedisSafe();
    if (!redis) {
      logger.error("Redis not configured. Jobs cannot be enqueued.", {
        deviceId,
        jobCount: jobIds.length,
      });
      throw ApiError.serviceUnavailable("SMS queue is unavailable");
    }

    if (jobIds.length === 0) return 0;

    const queueKey = `${QUEUE_PREFIX}${deviceId}`;
    const membersKey = `${QUEUE_MEMBERS_PREFIX}${deviceId}`;
    const addedCountResult: unknown = await runRedisCommand(() =>
      redis.eval(ENQUEUE_SCRIPT, 2, queueKey, membersKey, ...jobIds)
    );
    const addedCount = Number(addedCountResult);
    if (!Number.isSafeInteger(addedCount) || addedCount < 0) {
      throw ApiError.serviceUnavailable("SMS queue returned an invalid enqueue result");
    }

    if (addedCount > 0) {
      logger.info("Jobs enqueued", {
        deviceId,
        jobCount: addedCount,
        queueKey,
      });
    }
    return addedCount;
  }

  /**
   * Get the next job ID from a device's queue.
   * Respects the minimum delay between sends.
   * Returns null if queue is empty or delay has not elapsed.
   */
  static async getNextJobId(
    deviceId: string
  ): Promise<{ jobId: string | null; waitMs?: number }> {
    const redis = getRedisSafe();
    if (!redis) {
      throw ApiError.serviceUnavailable("SMS queue is unavailable");
    }

    const lastSendKey = `${LAST_SEND_PREFIX}${deviceId}`;
    const queueKey = `${QUEUE_PREFIX}${deviceId}`;
    const membersKey = `${QUEUE_MEMBERS_PREFIX}${deviceId}`;

    // Check minimum delay
    const lastSendStr = await runRedisCommand(() => redis.get(lastSendKey));

    if (lastSendStr) {
      const lastSendTime = parseInt(String(lastSendStr), 10);
      const elapsed = Date.now() - lastSendTime;
      const minDelay = env.SMS_MIN_DELAY_MS;

      if (elapsed < minDelay) {
        const waitMs = minDelay - elapsed;
        return { jobId: null, waitMs };
      }
    }

    const jobIdResult: unknown = await runRedisCommand(() =>
      redis.eval(POP_SCRIPT, 2, queueKey, membersKey)
    );
    if (jobIdResult !== null && typeof jobIdResult !== "string") {
      throw ApiError.serviceUnavailable("SMS queue returned an invalid job ID");
    }
    const jobId = jobIdResult;

    if (!jobId) {
      return { jobId: null };
    }

    // Record send timestamp
    await runRedisCommand(() =>
      redis.set(
        lastSendKey,
        String(Date.now()),
        "EX",
        Math.ceil(env.SMS_MIN_DELAY_MS / 1000) + 60
      )
    );

    return { jobId: String(jobId) };
  }

  /**
   * Get queue length for a device.
   */
  static async getQueueLength(deviceId: string): Promise<number> {
    const redis = getRedisSafe();
    if (!redis) {
      throw ApiError.serviceUnavailable("SMS queue is unavailable");
    }

    const queueKey = `${QUEUE_PREFIX}${deviceId}`;
    const length = await runRedisCommand(() => redis.llen(queueKey));
    return Number(length) || 0;
  }

  /**
   * Clear a device's queue (used when cancelling campaigns).
   */
  static async clearDeviceQueue(deviceId: string): Promise<void> {
    const redis = getRedisSafe();
    if (!redis) {
      logger.warn("Redis unavailable; MongoDB cancellation state remains authoritative", {
        deviceId,
      });
      return;
    }

    const queueKey = `${QUEUE_PREFIX}${deviceId}`;
    const membersKey = `${QUEUE_MEMBERS_PREFIX}${deviceId}`;
    try {
      await redis.eval(CLEAR_QUEUE_SCRIPT, 2, queueKey, membersKey);
    } catch {
      logger.warn("Redis queue cleanup failed; MongoDB cancellation state remains authoritative", {
        deviceId,
      });
      return;
    }

    logger.info("Device queue cleared", { deviceId });
  }

  /**
   * Acquire a processing lock for a device.
   * Prevents concurrent job processing on the same device.
   */
  static async acquireDeviceLock(
    deviceId: string,
    lockDurationMs: number = 30000
  ): Promise<boolean> {
    const redis = getRedisSafe();
    if (!redis) {
      throw ApiError.serviceUnavailable("SMS queue is unavailable");
    }

    const lockKey = `${DEVICE_LOCK_PREFIX}${deviceId}`;

    // SET NX with expiry
    const result = await runRedisCommand(() =>
      redis.set(lockKey, "1", "PX", lockDurationMs, "NX")
    );

    return result === "OK";
  }

  /**
   * Release the processing lock for a device.
   */
  static async releaseDeviceLock(deviceId: string): Promise<void> {
    const redis = getRedisSafe();
    if (!redis) {
      throw ApiError.serviceUnavailable("SMS queue is unavailable");
    }

    const lockKey = `${DEVICE_LOCK_PREFIX}${deviceId}`;
    await runRedisCommand(() => redis.del(lockKey));
  }
}