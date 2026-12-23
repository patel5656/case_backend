import { Router } from 'express';
import { getTemplates, createTemplate, deleteTemplate, applyTemplateToCase } from '../controllers/templateController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { roleMiddleware } from '../middleware/roleMiddleware.js';

const router = Router();

router.use(authMiddleware);

router.get('/', getTemplates);
router.post('/', roleMiddleware(['superadmin', 'admin']), createTemplate);
router.delete('/:id', roleMiddleware(['superadmin', 'admin']), deleteTemplate);
router.post('/:id/apply', roleMiddleware(['superadmin', 'admin']), applyTemplateToCase);

export default router;
