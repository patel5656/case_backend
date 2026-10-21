import { Router } from 'express';
import { 
  getCases, 
  getMyCase, 
  getCaseById,
  createCase, 
  intakeCase,
  updateCase,
  updateStage, 
  deleteCase,
  createRecommender,
  updateWorkflowTasks,
  getRecommendersByCase
} from '../controllers/caseController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { roleMiddleware } from '../middleware/roleMiddleware.js';

const router = Router();

router.use(authMiddleware);

router.get('/my-case', getMyCase);   // Client: get own case by JWT email
router.get('/', roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer', 'client']), getCases);
router.get('/:id', roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer', 'client']), getCaseById);
router.post('/', roleMiddleware(['superadmin', 'admin']), createCase);
router.post('/intake', roleMiddleware(['superadmin', 'admin']), intakeCase);
router.put('/:id/workflow-tasks', updateWorkflowTasks);
router.patch('/:id/workflow-tasks', updateWorkflowTasks);
router.put('/:id', roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer']), updateCase);
router.patch('/:id', roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer']), updateCase);
router.patch('/:caseNumber/stage', roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer']), updateStage);
router.delete('/:id', roleMiddleware(['superadmin', 'admin']), deleteCase);
router.get('/:caseId/recommenders', roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer', 'client']), getRecommendersByCase);
router.post('/:caseId/recommenders', roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer', 'client']), createRecommender);

export default router;
