import { Router } from 'express';
import { uploadDocument, getDocuments, deleteDocument, updateDocument } from '../controllers/docController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { roleMiddleware } from '../middleware/roleMiddleware.js';
import { upload } from '../middleware/uploadMiddleware.js';

const router = Router();

// All roles may reach the document API; case-level permissions are enforced in the controller.
router.use(authMiddleware);
router.use(roleMiddleware(['superadmin', 'admin', 'writer', 'reviewer', 'client']));

// POST /api/documents - upload (admin, case-assigned writer/reviewer, or the case's own client)
router.post('/', upload.any(), uploadDocument);

// GET /api/documents - list documents the caller may see (optionally ?caseId=)
router.get('/', getDocuments);

// PATCH & PUT /api/documents/:id - update status/category (admin, case-assigned writer/reviewer)
router.patch('/:id', updateDocument);
router.put('/:id', updateDocument);
router.patch('/:id/status', updateDocument);

// DELETE /api/documents/:id - administrators only
router.delete('/:id', deleteDocument);

export default router;
