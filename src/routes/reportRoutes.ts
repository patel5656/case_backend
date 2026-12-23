import { Router } from 'express';
import { getReportStats } from '../controllers/reportController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { roleMiddleware } from '../middleware/roleMiddleware.js';

const router = Router();

router.use(authMiddleware);

// Firm-wide analytics: administrators only.
router.get('/stats', roleMiddleware(['superadmin', 'admin']), getReportStats);

export default router;
