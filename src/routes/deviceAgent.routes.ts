import { Router } from "express";
import {
  pairDevice,
  enableGateway,
  disableGateway,
  getDeviceDashboard,
  updateDeviceGateway,
  renameAgentDevice,
  getDeviceSimSettings,
  updateDeviceSimSettings,
  getDeviceIncomingSmsConsent,
  updateDeviceIncomingSmsConsent,
} from "../controllers/deviceAgent.controller";
import { authenticateDevice } from "../middleware/deviceAuth.middleware";
import {
  sendHeartbeat,
  getDeviceStatus,
  selfDisconnect,
} from "../controllers/deviceAgent.controller";
import {
  fetchNextJob,
  reportJobStatus,
  reportIncomingSms,
  reportIncomingSmsBatch,
  getQueueStatus,
} from "../controllers/deviceAgentSms.controller";
import {
  getDeviceMessages,
  retryDeviceMessage,
} from "../controllers/deviceAgentMessages.controller";
import { pairingLimiter } from "../middleware/authRateLimit.middleware";
import { deviceAgentRateLimiter } from "../middleware/deviceAgentRateLimit.middleware";

const router = Router();

// Pairing is public (uses 6-digit code or QR)
router.post("/pair", pairingLimiter, pairDevice);

// All routes below require a valid device token
router.use(authenticateDevice, deviceAgentRateLimiter);

// Device management
router.get("/dashboard", getDeviceDashboard);
router.patch("/gateway", updateDeviceGateway);
router.patch("/device", renameAgentDevice);
router.get("/sims", getDeviceSimSettings);
router.patch("/sims", updateDeviceSimSettings);
router.get("/incoming-sms-consent", getDeviceIncomingSmsConsent);
router.patch("/incoming-sms-consent", updateDeviceIncomingSmsConsent);
router.post("/gateway/enable", enableGateway);
router.post("/gateway/disable", disableGateway);
router.post("/heartbeat", sendHeartbeat);
router.get("/status", getDeviceStatus);
router.post("/disconnect", selfDisconnect);

// SMS job processing
router.get("/sms/next", fetchNextJob);
router.post("/sms/report", reportJobStatus);
router.post("/sms/incoming", reportIncomingSms);
router.post("/sms/inbound", reportIncomingSmsBatch);
router.get("/sms/queue-status", getQueueStatus);
router.get("/messages", getDeviceMessages);
router.post("/messages/:id/retry", retryDeviceMessage);

export default router;