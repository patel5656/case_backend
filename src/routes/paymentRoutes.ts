import { Router } from 'express';
import { getPayments, createPayment, updatePayment, deletePayment } from '../controllers/paymentController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { roleMiddleware } from '../middleware/roleMiddleware.js';

const router = Router();

router.use(authMiddleware);

router.get('/', getPayments);
// Reads are scoped to the caller's own cases in the controller; billing changes are admin-only.
router.post('/', roleMiddleware(['superadmin', 'admin']), createPayment);
router.put('/:id', roleMiddleware(['superadmin', 'admin']), updatePayment);
router.delete('/:id', roleMiddleware(['superadmin', 'admin']), deletePayment);

export default router;
