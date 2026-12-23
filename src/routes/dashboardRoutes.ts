import { Router } from 'express';
import { getDashboardStats, getDashboardNotifications } from '../controllers/dashboardController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';

const router = Router();

router.use(authMiddleware);

router.get('/stats', getDashboardStats);
router.get('/notifications', getDashboardNotifications);

export default router;
