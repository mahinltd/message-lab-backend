import { Router } from "express";
import {
  register,
  login,
  googleLogin,
  logout,
  forgotPassword,
  resetPassword,
  updateProfile,
  changePassword,
  uploadProfilePicture,
  requestEmailChange,
  confirmEmailChange,
} from "../controllers/auth.controller";
import multer from "multer";
import {
  verifyEmail,
  resendVerificationEmail,
} from "../controllers/verification.controller";
import { refreshTokens } from "../controllers/token.controller";
import { getCurrentUser } from "../controllers/user.controller";
import {
  forgotLimiter,
  loginLimiter,
  refreshLimiter,
  registerLimiter,
  authRateLimiter,
} from "../middleware/authRateLimit.middleware";
import { authenticate } from "../middleware/auth.middleware";

const router = Router();
const profileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    callback(null, ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype));
  },
});

router.post("/register", registerLimiter, register);
router.post("/verify-email", authRateLimiter, verifyEmail);
router.post("/resend-verification", authRateLimiter, resendVerificationEmail);
router.post("/forgot-password", forgotLimiter, forgotPassword);
router.post("/reset-password", forgotLimiter, resetPassword);
router.post("/login", loginLimiter, login);
router.post("/google", googleLogin);
router.post("/refresh", refreshLimiter, refreshTokens);
router.post("/logout", logout);

// Protected routes — apply authenticate but DO NOT apply authRateLimiter strictly
// We use a separate router to avoid rate limiting on /me, /profile, /change-password
const protectedRouter = Router();
protectedRouter.use(authenticate);
protectedRouter.get("/me", getCurrentUser);
protectedRouter.put("/profile", updateProfile);
protectedRouter.put("/change-password", changePassword);
protectedRouter.post("/email-change/request", requestEmailChange);
protectedRouter.post("/profile-picture", profileUpload.single("profileImage"), uploadProfilePicture);
router.post("/email-change/confirm", confirmEmailChange);

router.use(protectedRouter);

export default router;