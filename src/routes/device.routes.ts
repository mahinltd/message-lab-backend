import { Router } from "express";
import { authenticate } from "../middleware/auth.middleware";
import {
  generatePairingCode,
  getMyDevices,
  getDeviceById,
  disconnectDevice,
  deleteDevice,
  generateResumeCode,
  updateIncomingSmsConsent,
} from "../controllers/device.controller";

const router = Router();

// All device management routes require user authentication
router.use(authenticate);

router.post("/pairing-code", generatePairingCode);
router.post("/:deviceId/resume-code", generateResumeCode);
router.post("/:deviceId/disconnect", disconnectDevice);
router.patch("/:deviceId/incoming-sms-consent", updateIncomingSmsConsent);
router.get("/", getMyDevices);
router.get("/:deviceId", getDeviceById);
router.delete("/:deviceId", deleteDevice);

export default router;