import { Router } from 'express';
import { getTasks, createTask, updateTask, deleteTask } from '../controllers/taskController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { roleMiddleware } from '../middleware/roleMiddleware.js';

const router = Router();

// All roles may reach the task API; the controller enforces assignment / ownership rules.
router.use(authMiddleware);
router.use(roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer', 'client']));

router.get('/', getTasks);               // read-only, role-scoped
router.post('/', createTask);            // admin, or writer/reviewer assigned to the case
router.patch('/:id', updateTask);        // full edit: admin / case staff; status only: assignee
router.delete('/:id', deleteTask);       // admin / case staff

export default router;
