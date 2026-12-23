import { Router } from 'express';
import {
  listReviews, getReview, getCaseGate, submitReview, decideReview, addReviewNote, getReviewNotes, getReviewRedline, compareTexts
} from '../controllers/reviewController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { roleMiddleware } from '../middleware/roleMiddleware.js';

const router = Router();

// Reviews are internal: clients never reach this API. Assignment checks live in the controller.
router.use(authMiddleware);
router.use(roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer']));

router.get('/', listReviews);
router.post('/', roleMiddleware(['superadmin', 'admin', 'writer']), submitReview);
router.post('/redline', compareTexts);
router.get('/gate/:caseRef', getCaseGate);
router.get('/:id', getReview);
router.post('/:id/decision', roleMiddleware(['superadmin', 'admin', 'reviewer']), decideReview);
router.get('/:id/notes', getReviewNotes);
router.post('/:id/notes', addReviewNote);
router.get('/:id/redline', getReviewRedline);

export default router;
