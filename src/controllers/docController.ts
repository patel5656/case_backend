import { Response } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { z } from 'zod';
import { AuthenticatedRequest } from '../middleware/authMiddleware.js';
import { prisma } from '../config/db.js';
import { isAdminRole } from '../config/permissions.js';
import { uploadToCloudinary } from '../services/cloudinaryService.js';
import { findCaseByRef, getDocumentAccess, canViewCase } from '../services/accessService.js';
import { requestBaseUrl, withSignedUrl, isBlockedUpload } from '../services/fileAccessService.js';
import { writeAudit } from '../services/auditService.js';

const DOC_STATUSES = ['Pending Review', 'Verified', 'Needs Revision', 'Approved'] as const;

const uploadDocSchema = z.object({
  caseId: z.string().min(1, 'caseId is required'),
  category: z.string().min(1),
  uploadedBy: z.string().optional(),
  exhibitNumber: z.string().optional()
});

const updateDocSchema = z.object({
  status: z.enum(DOC_STATUSES).optional(),
  category: z.string().trim().min(1).max(100).optional(),
  aiSummary: z.string().max(5000).optional()
});

const validation = (res: Response, details: { field: string; message: string }[]) =>
  res.status(400).json({ success: false, error: 'Validation Failed', details });
const forbid = (res: Response, msg: string) => res.status(403).json({ success: false, error: `Forbidden: ${msg}` });

export const uploadDocument = async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;

  const result = uploadDocSchema.safeParse(req.body);
  if (!result.success) {
    return validation(res, result.error.errors.map(err => ({ field: err.path.join('.'), message: err.message })));
  }
  const { category } = result.data;

  const uploadedFiles: Express.Multer.File[] = [];
  if (req.files && Array.isArray(req.files)) {
    uploadedFiles.push(...(req.files as Express.Multer.File[]));
  } else if (req.files && typeof req.files === 'object') {
    Object.values(req.files).forEach((f: any) => {
      if (Array.isArray(f)) uploadedFiles.push(...f);
      else if (f) uploadedFiles.push(f);
    });
  } else if (req.file) {
    uploadedFiles.push(req.file);
  }
  if (uploadedFiles.length === 0) {
    return res.status(400).json({ success: false, error: 'No file uploaded' });
  }
  const blocked = uploadedFiles.find(f => isBlockedUpload(f.originalname));
  if (blocked) {
    return validation(res, [{ field: 'file', message: `File type not allowed: ${blocked.originalname}` }]);
  }

  try {
    // An unknown case is a validation error. Files are never attached to some other case.
    const caseItem: any = await findCaseByRef(result.data.caseId);
    if (!caseItem) return validation(res, [{ field: 'caseId', message: 'Case not found' }]);

    const access = await getDocumentAccess(user, caseItem);
    if (!access.upload) return forbid(res, 'you cannot upload documents to this case');

    // Attribution always comes from the authenticated account, never from the request body.
    const uploadedBy = user.name;

    const uploadsDir = path.join(process.cwd(), 'uploads');
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

    const createdDocs = [];
    const baseUrl = requestBaseUrl(req);

    for (const f of uploadedFiles) {
      const sanitizedName = f.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      const uniqueFileName = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}_${sanitizedName}`;
      fs.writeFileSync(path.join(uploadsDir, uniqueFileName), f.buffer);

      // Stored unsigned; every read signs it afresh. Cloudinary is not configured in this
      // deployment (kept for compatibility: external URLs are never rewritten or signed).
      let finalFileUrl = `${baseUrl}/uploads/${uniqueFileName}`;
      try {
        const cloudOn = process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_CLOUD_NAME !== 'your-cloudinary-cloud-name';
        if (cloudOn) {
          const cloudinaryResult = await uploadToCloudinary(f.buffer, 'case_documents');
          if (cloudinaryResult?.secure_url && !cloudinaryResult.secure_url.includes('demo/image/upload')) {
            finalFileUrl = cloudinaryResult.secure_url;
          }
        }
      } catch (cloudErr) {
        console.warn('Cloudinary upload warning, using local file:', cloudErr);
      }

      const sizeInMB = (f.size / (1024 * 1024)).toFixed(1);
      const fileSizeStr = parseFloat(sizeInMB) > 0.1 ? `${sizeInMB} MB` : `${(f.size / 1024).toFixed(0)} KB`;

      const document = await prisma.document.create({
        data: {
          caseId: caseItem.id,
          name: f.originalname,
          category,
          fileSize: fileSizeStr,
          uploadedBy,
          fileUrl: finalFileUrl,
          cloudinaryId: uniqueFileName,
          aiSummary: `AI analysis completed for ${f.originalname} under category ${category}. Verified size of ${fileSizeStr}.`,
          status: 'Pending Review'
        }
      });
      createdDocs.push(withSignedUrl(document, baseUrl));
      void writeAudit('DOCUMENT_UPLOADED', user.email, `Case ${caseItem.caseNumber}: "${f.originalname}" (${category})`);
    }

    return res.status(201).json({
      success: true,
      data: createdDocs.length === 1 ? createdDocs[0] : createdDocs,
      documents: createdDocs
    });
  } catch (error: any) {
    console.error('Document upload error:', error);
    return res.status(500).json({ success: false, error: 'Failed to upload document' });
  }
};

export const getDocuments = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const user = req.user!;
    const baseUrl = requestBaseUrl(req);
    const and: any[] = [];

    if (req.query.caseId) {
      const caseRow: any = await findCaseByRef(String(req.query.caseId));
      if (!caseRow) return res.status(404).json({ success: false, error: 'Case not found' });
      if (!(await getDocumentAccess(user, caseRow)).view) return forbid(res, 'you do not have access to this case');
      and.push({ caseId: caseRow.id });
    } else if (!isAdminRole(user.role)) {
      // Only documents from cases this user may see.
      const all: any[] = await prisma.case.findMany({});
      const visible: string[] = [];
      for (const c of all) if (await canViewCase(user, c)) visible.push(c.id);
      and.push({ caseId: { in: visible } });
    }

    const documents: any[] = await prisma.document.findMany({
      where: and.length ? { AND: and } : {},
      orderBy: { uploadedAt: 'desc' }
    });
    return res.json({ success: true, data: documents.map(d => withSignedUrl(d, baseUrl)) });
  } catch (error: any) {
    console.error('Document list error:', error);
    return res.status(500).json({ success: false, error: 'Failed to load documents' });
  }
};

export const deleteDocument = async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  const { id } = req.params;
  try {
    const document: any = await prisma.document.findUnique({ where: { id } });
    if (!document) return res.status(404).json({ success: false, error: 'Document not found' });

    const caseRow = await prisma.case.findUnique({ where: { id: document.caseId } });
    const remove = caseRow ? (await getDocumentAccess(user, caseRow)).remove : isAdminRole(user.role);
    if (!remove) return forbid(res, 'only administrators can delete documents');

    await prisma.document.delete({ where: { id } });
    void writeAudit('DOCUMENT_DELETED', user.email, `Document "${document.name}" deleted`);
    return res.json({ success: true, message: 'Document deleted successfully', id });
  } catch (error: any) {
    console.error('Document delete error:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete document' });
  }
};

export const updateDocument = async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user!;
  const { id } = req.params;

  const parsed = updateDocSchema.safeParse(req.body);
  if (!parsed.success) {
    return validation(res, parsed.error.errors.map(err => ({ field: err.path.join('.'), message: err.message })));
  }
  const { status, category, aiSummary } = parsed.data;

  try {
    const document: any = await prisma.document.findUnique({ where: { id } });
    if (!document) return res.status(404).json({ success: false, error: 'Document not found' });

    const caseRow = await prisma.case.findUnique({ where: { id: document.caseId } });
    const access = caseRow ? await getDocumentAccess(user, caseRow) : null;
    const allowed = isAdminRole(user.role) || !!access?.changeStatus;
    if (!allowed) return forbid(res, 'you cannot modify this document');
    if (aiSummary !== undefined && !isAdminRole(user.role)) return forbid(res, 'only administrators can edit the AI summary');

    const updated = await prisma.document.update({
      where: { id },
      data: {
        ...(status ? { status } : {}),
        ...(category ? { category } : {}),
        ...(aiSummary ? { aiSummary } : {})
      }
    });
    void writeAudit('DOCUMENT_UPDATED', user.email, `Document "${document.name}" updated${status ? ` (status: ${status})` : ''}`);
    return res.json({ success: true, data: withSignedUrl(updated, requestBaseUrl(req)), message: 'Document updated successfully' });
  } catch (error: any) {
    console.error('Document update error:', error);
    return res.status(500).json({ success: false, error: 'Failed to update document' });
  }
};
