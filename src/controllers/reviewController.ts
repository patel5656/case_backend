import { Response } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest } from '../middleware/authMiddleware.js';
import { prisma } from '../config/db.js';
import { REVIEW_STAGE } from '../config/workflow.js';
import { isAdminRole } from '../config/permissions.js';
import { findCaseByRef, getCaseAccess, namesMatch } from '../services/accessService.js';
import { getReviewGate } from '../services/reviewGateService.js';
import { buildRedline } from '../services/diffService.js';
import { writeAudit } from '../services/auditService.js';

const MAX_DRAFT = 300_000;

const submitSchema = z.object({
  caseId: z.string().min(1),
  title: z.string().trim().min(1).max(200).optional().default('Petition Draft'),
  draftText: z.string().min(1, 'draftText is required').max(MAX_DRAFT),
  documentId: z.string().max(100).optional().nullable()
});

const decisionSchema = z.object({
  decision: z.enum(['approve', 'request_changes', 'reject']),
  notes: z.string().trim().max(5000).optional()
}).refine(d => d.decision === 'approve' || (d.notes && d.notes.length >= 3), {
  message: 'notes are required (min 3 characters) when requesting changes or rejecting',
  path: ['notes']
});

const noteSchema = z.object({ content: z.string().trim().min(1).max(5000) });
const redlineSchema = z.object({ oldText: z.string().max(MAX_DRAFT), newText: z.string().max(MAX_DRAFT) });

const DECISION_STATUS = { approve: 'Approved', request_changes: 'Changes Requested', reject: 'Rejected' } as const;

const validationError = (res: Response, details: { field: string; message: string }[]) =>
  res.status(400).json({ success: false, error: 'Validation Failed', details });
const zodDetails = (err: z.ZodError) => err.errors.map(e => ({ field: e.path.join('.'), message: e.message }));
const forbid = (res: Response, msg: string) => res.status(403).json({ success: false, error: `Forbidden: ${msg}` });

const summarize = (r: any) => {
  const { draftText, ...rest } = r;
  return { ...rest, draftLength: typeof draftText === 'string' ? draftText.length : 0 };
};

/** Loads review + its case and the caller's access to it (staff only; clients never reach reviews). */
const loadForStaff = async (req: AuthenticatedRequest, res: Response) => {
  const review: any = await prisma.review.findUnique({ where: { id: req.params.id } });
  if (!review) { res.status(404).json({ success: false, error: 'Review not found' }); return null; }
  const caseRow: any = await prisma.case.findUnique({ where: { id: review.caseId } });
  if (!caseRow) { res.status(404).json({ success: false, error: 'Case not found' }); return null; }
  const access = await getCaseAccess(req.user!, caseRow);
  if (!access.staff) { forbid(res, 'you are not assigned to this case'); return null; }
  return { review, caseRow, access };
};

export const listReviews = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const user = req.user!;
    const and: any[] = [{ stageId: REVIEW_STAGE }];

    if (req.query.status) and.push({ status: String(req.query.status) });
    if (req.query.caseId) {
      const c = await findCaseByRef(String(req.query.caseId));
      and.push({ caseId: c ? c.id : String(req.query.caseId) });
    }

    if (!isAdminRole(user.role)) {
      const candidates: any[] = await prisma.case.findMany({
        where: { OR: [{ assignedWriter: user.name }, { assignedReviewer: user.name }] },
        select: { id: true, assignedWriter: true, assignedReviewer: true }
      });
      const mine = candidates.filter(c =>
        (user.role === 'writer' && namesMatch(c.assignedWriter, user.name)) ||
        (user.role === 'reviewer' && namesMatch(c.assignedReviewer, user.name)));
      and.push({ caseId: { in: mine.map(c => c.id) } });
    }

    const reviews: any[] = await prisma.review.findMany({ where: { AND: and }, orderBy: { submittedAt: 'desc' } });
    return res.json({ success: true, data: reviews.map(summarize) });
  } catch (error) {
    console.error('[REVIEWS] list error:', error);
    return res.status(500).json({ success: false, error: 'Failed to load reviews' });
  }
};

export const getReview = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const ctx = await loadForStaff(req, res);
    if (!ctx) return;
    const notes = await prisma.reviewNote.findMany({ where: { reviewId: ctx.review.id }, orderBy: { createdAt: 'asc' } });
    return res.json({ success: true, data: { ...ctx.review, notes } });
  } catch (error) {
    console.error('[REVIEWS] get error:', error);
    return res.status(500).json({ success: false, error: 'Failed to load review' });
  }
};

export const getCaseGate = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const caseRow: any = await findCaseByRef(req.params.caseRef);
    if (!caseRow) return res.status(404).json({ success: false, error: 'Case not found' });
    const access = await getCaseAccess(req.user!, caseRow);
    if (!access.staff) return forbid(res, 'you are not assigned to this case');
    return res.json({ success: true, data: await getReviewGate(caseRow.id) });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to evaluate review gate' });
  }
};

/** Writer (assigned) or admin submits a draft revision for review. */
export const submitReview = async (req: AuthenticatedRequest, res: Response) => {
  const parsed = submitSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, zodDetails(parsed.error));

  try {
    const user = req.user!;
    const data = parsed.data;

    const caseRow: any = await findCaseByRef(data.caseId);
    if (!caseRow) return validationError(res, [{ field: 'caseId', message: 'Case not found' }]);

    const access = await getCaseAccess(user, caseRow);
    if (!(access.admin || access.assignedWriter)) {
      return forbid(res, 'only the assigned writer or an administrator can submit a draft for review');
    }
    if (caseRow.currentStage !== REVIEW_STAGE) {
      return res.status(409).json({ success: false, error: `Case must be in stage ${REVIEW_STAGE} (Drafting & Review) to submit a draft for review` });
    }

    // A linked document must belong to this very case (no cross-case document references).
    if (data.documentId) {
      const doc: any = await prisma.document.findUnique({ where: { id: data.documentId } });
      if (!doc || doc.caseId !== caseRow.id) {
        return validationError(res, [{ field: 'documentId', message: 'Document does not belong to this case' }]);
      }
    }

    // The check-then-insert runs in one transaction that first takes a row lock on the case
    // (a guarded UPDATE), so two simultaneous submits for the same case are serialized:
    // the second one sees the first one's Pending review and is rejected instead of creating a
    // duplicate pending review or a duplicate revision number.
    const outcome = await prisma.$transaction(async (tx: any) => {
      const locked = await tx.case.updateMany({
        where: { id: caseRow.id, currentStage: REVIEW_STAGE },
        data: { lastUpdated: new Date() }
      });
      if (locked.count === 0) return { kind: 'stage' as const };

      const pending = await tx.review.findFirst({ where: { caseId: caseRow.id, stageId: REVIEW_STAGE, status: 'Pending' } });
      if (pending) return { kind: 'pending' as const, id: pending.id as string };

      const previous: any = await tx.review.findFirst({ where: { caseId: caseRow.id, stageId: REVIEW_STAGE }, orderBy: { revision: 'desc' } });
      const row = await tx.review.create({
        data: {
          caseId: caseRow.id,
          stageId: REVIEW_STAGE,
          revision: previous ? previous.revision + 1 : 1,
          previousReviewId: previous ? previous.id : null,
          title: data.title,
          draftText: data.draftText,
          documentId: data.documentId ?? null,
          status: 'Pending',
          submittedById: user.id,
          submittedByName: user.name,
          reviewerName: caseRow.assignedReviewer ?? null
        }
      });
      return { kind: 'created' as const, row };
    });

    if (outcome.kind === 'stage') {
      return res.status(409).json({ success: false, error: `Case must be in stage ${REVIEW_STAGE} (Drafting & Review) to submit a draft for review` });
    }
    if (outcome.kind === 'pending') {
      return res.status(409).json({ success: false, error: 'A review is already pending for this case', data: { reviewId: outcome.id } });
    }
    const created: any = outcome.row;

    void writeAudit('REVIEW_SUBMITTED', user.email, `Case ${caseRow.caseNumber}: draft revision ${created.revision} submitted for review`);
    return res.status(201).json({ success: true, data: summarize(created) });
  } catch (error) {
    console.error('[REVIEWS] submit error:', error);
    return res.status(500).json({ success: false, error: 'Failed to submit review' });
  }
};

/** Assigned reviewer (or admin) approves, requests changes, or rejects a pending review. */
export const decideReview = async (req: AuthenticatedRequest, res: Response) => {
  const parsed = decisionSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, zodDetails(parsed.error));

  try {
    const user = req.user!;
    const ctx = await loadForStaff(req, res);
    if (!ctx) return;
    const { review, caseRow, access } = ctx;

    if (!(access.admin || access.assignedReviewer)) {
      return forbid(res, 'only the assigned reviewer or an administrator can decide a review');
    }
    if (review.submittedById === user.id && user.role !== 'superadmin') {
      return forbid(res, 'you cannot decide on a draft you submitted yourself');
    }
    if (review.status !== 'Pending') {
      return res.status(409).json({ success: false, error: `Review is already ${review.status}` });
    }

    const { decision, notes } = parsed.data;
    // Compare-and-set so two simultaneous decisions cannot both win.
    const result = await prisma.review.updateMany({
      where: { id: review.id, status: 'Pending' },
      data: {
        status: DECISION_STATUS[decision],
        reviewerId: user.id,
        reviewerName: user.name,
        decisionNotes: notes ?? null,
        decidedAt: new Date()
      }
    });
    if (result.count === 0) {
      return res.status(409).json({ success: false, error: 'Review was already decided' });
    }

    const updated = await prisma.review.findUnique({ where: { id: review.id } });
    void writeAudit(`REVIEW_${decision.toUpperCase()}`, user.email, `Case ${caseRow.caseNumber}: revision ${review.revision} -> ${DECISION_STATUS[decision]}`);
    return res.json({ success: true, data: summarize(updated) });
  } catch (error) {
    console.error('[REVIEWS] decide error:', error);
    return res.status(500).json({ success: false, error: 'Failed to record decision' });
  }
};

export const addReviewNote = async (req: AuthenticatedRequest, res: Response) => {
  const parsed = noteSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, zodDetails(parsed.error));
  try {
    const ctx = await loadForStaff(req, res);
    if (!ctx) return;
    const user = req.user!;
    const note = await prisma.reviewNote.create({
      data: { reviewId: ctx.review.id, authorId: user.id, authorName: user.name, authorRole: user.role, content: parsed.data.content }
    });
    void writeAudit('REVIEW_NOTE_ADDED', user.email, `Case ${ctx.caseRow.caseNumber}: note added to revision ${ctx.review.revision}`);
    return res.status(201).json({ success: true, data: note });
  } catch (error) {
    console.error('[REVIEWS] note error:', error);
    return res.status(500).json({ success: false, error: 'Failed to save note' });
  }
};

export const getReviewNotes = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const ctx = await loadForStaff(req, res);
    if (!ctx) return;
    const notes = await prisma.reviewNote.findMany({ where: { reviewId: ctx.review.id }, orderBy: { createdAt: 'asc' } });
    return res.json({ success: true, data: notes });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to load notes' });
  }
};

/** Redline: previous (or chosen) draft vs this draft, with additions and deletions marked. */
export const getReviewRedline = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const ctx = await loadForStaff(req, res);
    if (!ctx) return;
    const { review } = ctx;

    const againstId = req.query.against ? String(req.query.against) : review.previousReviewId;
    if (!againstId) {
      return res.status(404).json({ success: false, error: 'No earlier draft to compare against (this is revision 1)' });
    }
    const older: any = await prisma.review.findUnique({ where: { id: againstId } });
    if (!older || older.caseId !== review.caseId) {
      return res.status(404).json({ success: false, error: 'Comparison draft not found for this case' });
    }

    const redline = buildRedline(older.draftText, review.draftText);
    return res.json({
      success: true,
      data: {
        oldReviewId: older.id, oldRevision: older.revision,
        newReviewId: review.id, newRevision: review.revision,
        ...redline
      }
    });
  } catch (error) {
    console.error('[REVIEWS] redline error:', error);
    return res.status(500).json({ success: false, error: 'Failed to build redline' });
  }
};

/** Stateless old-vs-new text comparison (no persistence). Staff only. */
export const compareTexts = async (req: AuthenticatedRequest, res: Response) => {
  const parsed = redlineSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, zodDetails(parsed.error));
  return res.json({ success: true, data: buildRedline(parsed.data.oldText, parsed.data.newText) });
};
