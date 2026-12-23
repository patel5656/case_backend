import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware.js';
import { prisma } from '../config/db.js';
import { z } from 'zod';
import { getVisibleCases } from '../services/accessService.js';

const createMessageSchema = z.object({
  caseId: z.string(),
  senderName: z.string().min(2),
  senderRole: z.enum(['superadmin', 'admin', 'writer', 'reviewer', 'client']),
  content: z.string().min(1),
  channel: z.string().optional()
});

export const getMessages = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { caseId } = req.query;
    const visibleIds = (await getVisibleCases(req.user!)).map((c: any) => c.id);
    if (caseId && !visibleIds.includes(String(caseId))) return res.json({ success: true, data: [] });
    const whereClause = { caseId: { in: caseId ? [String(caseId)] : visibleIds } };

    const messages = await prisma.message.findMany({
      where: whereClause,
      orderBy: { timestamp: 'asc' }
    });

    return res.json({ success: true, data: messages });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const createMessage = async (req: AuthenticatedRequest, res: Response) => {
  const result = createMessageSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({
      success: false,
      error: 'Validation Failed',
      details: result.error.errors.map(err => ({ field: err.path.join('.'), message: err.message }))
    });
  }

  try {
    const caseItem = await prisma.case.findUnique({ where: { id: result.data.caseId } });
    if (!caseItem) {
      return res.status(404).json({ success: false, error: 'Case folder not found' });
    }
    const visible = await getVisibleCases(req.user!);
    if (!visible.some((c: any) => c.id === caseItem.id)) {
      return res.status(403).json({ success: false, error: 'Forbidden: you do not have access to this case' });
    }

    // Format current local date time string YYYY-MM-DD HH:MM matching types
    const now = new Date();
    const timestampStr = now.toISOString().replace('T', ' ').substring(0, 16);

    const resolvedRole = req.user?.role || result.data.senderRole;
    // The sender is always the authenticated user; a client-supplied name is never trusted.
    const resolvedName = req.user?.name || result.data.senderName;

    const newMessage = await prisma.message.create({
      data: {
        caseId: result.data.caseId,
        senderName: resolvedName,
        senderRole: resolvedRole,
        content: result.data.content,
        timestamp: timestampStr
      }
    });

    return res.status(201).json({ success: true, data: newMessage });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};
