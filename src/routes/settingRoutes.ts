import { Router } from 'express';
import { getSettings, updateSettings } from '../controllers/settingController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { roleMiddleware } from '../middleware/roleMiddleware.js';

const router = Router();

router.use(authMiddleware);

router.get('/', getSettings);
router.patch('/', roleMiddleware(['superadmin', 'admin']), updateSettings);
router.put('/', roleMiddleware(['superadmin', 'admin']), updateSettings);

export default router;
