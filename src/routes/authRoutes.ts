import { Router } from 'express';
import { login, getMe, refreshToken, forgotPassword, resetPassword, loginAdmin, forgotAdminPassword, resetAdminPassword } from '../controllers/authController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import {
  loginIpLimiter, loginAccountLimiter, otpRequestLimiter, otpRequestIpLimiter, otpVerifyLimiter, refreshLimiter
} from '../middleware/rateLimit.js';

const router = Router();

router.post('/login', loginIpLimiter, loginAccountLimiter, login);
router.get('/me', authMiddleware, getMe);
router.post('/refresh', refreshLimiter, refreshToken);
router.post('/forgot-password', otpRequestIpLimiter, otpRequestLimiter, forgotPassword);
router.post('/reset-password', otpVerifyLimiter, resetPassword);

// Administrator specific routes
router.post('/admin/login', loginIpLimiter, loginAccountLimiter, loginAdmin);
router.post('/admin/forgot-password', otpRequestIpLimiter, otpRequestLimiter, forgotAdminPassword);
router.post('/admin/reset-password', otpVerifyLimiter, resetAdminPassword);

export default router;
