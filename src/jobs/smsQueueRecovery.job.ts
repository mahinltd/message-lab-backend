import { SmsJob } from "../models/SmsJob";
import { SmsQueueService } from "../services/smsQueue.service";
import { JobResult } from "../services/jobRunner.service";

const BATCH_SIZE = 500;

export async function runSmsQueueRecoveryJob(): Promise<JobResult> {
  let recoveredCount = 0;
  let scannedCount = 0;
  const pendingByDevice = new Map<string, string[]>();

  const flush = async (): Promise<void> => {
    for (const [deviceId, jobIds] of pendingByDevice) {
      recoveredCount += await SmsQueueService.enqueueJobs(deviceId, jobIds);
    }
    pendingByDevice.clear();
  };

  try {
    const cursor = SmsJob.find({ status: "queued" })
      .select("_id deviceId")
      .lean()
      .cursor();

    for await (const job of cursor) {
      const deviceId = job.deviceId.toString();
      const jobIds = pendingByDevice.get(deviceId) || [];
      jobIds.push(job._id.toString());
      pendingByDevice.set(deviceId, jobIds);
      scannedCount += 1;

      if (scannedCount % BATCH_SIZE === 0) {
        await flush();
      }
    }

    await flush();

    return {
      success: true,
      message: `Recovered ${recoveredCount} queued SMS job(s) from ${scannedCount} MongoDB record(s)`,
      affectedCount: recoveredCount,
    };
  } catch {
    return {
      success: false,
      message: "SMS queue recovery failed",
      error: "Queue or database unavailable",
    };
  }
}
