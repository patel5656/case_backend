import { Response, NextFunction } from 'express';
import { AuthenticatedRequest, authMiddleware } from './authMiddleware.js';
import { prisma } from '../config/db.js';
import { verifyUploadSignature, mustDownload } from '../services/fileAccessService.js';
import { getDocumentAccess } from '../services/accessService.js';

/** Guards GET /uploads/*: valid signed link, or Bearer token with case-level view access. */
export const uploadsGuard = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  let name: string;
  try {
    name = decodeURIComponent(req.path.replace(/^\//, ''));
  } catch {
    return res.status(400).json({ success: false, error: 'Bad file path' });
  }
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
    return res.status(400).json({ success: false, error: 'Bad file path' });
  }

  const harden = () => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (mustDownload(name)) res.setHeader('Content-Disposition', 'attachment');
  };

  if (req.query.sig !== undefined && verifyUploadSignature(name, req.query.exp, req.query.sig)) {
    harden();
    return next();
  }

  if (!req.headers.authorization) {
    return res.status(401).json({ success: false, error: 'Unauthorized: a valid signed link or token is required' });
  }

  // Bearer path: authenticate, then require view access to the document's case.
  authMiddleware(req, res, async () => {
    try {
      const user = req.user!;
      const doc: any = await prisma.document.findFirst({ where: { cloudinaryId: name } });
      if (!doc) {
        // File with no document record (legacy/orphan): administrators only.
        if (user.role === 'admin' || user.role === 'superadmin') { harden(); return next(); }
        return res.status(403).json({ success: false, error: 'Forbidden' });
      }
      const caseRow = await prisma.case.findUnique({ where: { id: doc.caseId } });
      const allowed = caseRow ? (await getDocumentAccess(user, caseRow)).view : (user.role === 'admin' || user.role === 'superadmin');
      if (!allowed) return res.status(403).json({ success: false, error: 'Forbidden' });
      harden();
      return next();
    } catch {
      return res.status(500).json({ success: false, error: 'Failed to authorize file access' });
    }
  });
};
