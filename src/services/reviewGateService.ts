import { prisma } from '../config/db.js';
import { REVIEW_STAGE } from '../config/workflow.js';
import { isAdminRole } from '../config/permissions.js';
import { writeAudit } from './auditService.js';

export const getLatestReview = async (caseId: string) =>
  prisma.review.findFirst({ where: { caseId, stageId: REVIEW_STAGE }, orderBy: { revision: 'desc' } });

export const getReviewGate = async (caseId: string) => {
  const latest: any = await getLatestReview(caseId);
  return {
    stage: REVIEW_STAGE,
    approved: latest?.status === 'Approved',
    latestReviewId: latest?.id ?? null,
    latestStatus: latest?.status ?? null,
    latestRevision: latest?.revision ?? null
  };
};

/**
 * Stage-4 gate: a case may not move from "Drafting & Review" (or earlier) into "Final Package"
 * (or later) unless its latest stage-4 review is Approved. Administrators may override
 * explicitly (overrideReviewGate: true); overrides are written to the audit log.
 */
export const checkStageTransition = async (
  caseRow: { id: string; caseNumber: string; currentStage: number },
  newStage: number,
  user: { email: string; role: string },
  overrideRequested = false
): Promise<{ allowed: true } | { allowed: false; status: number; error: string }> => {
  const crossesGate = newStage > REVIEW_STAGE && caseRow.currentStage <= REVIEW_STAGE;
  if (!crossesGate) return { allowed: true };

  const gate = await getReviewGate(caseRow.id);
  if (gate.approved) return { allowed: true };

  if (overrideRequested && isAdminRole(user.role)) {
    void writeAudit('REVIEW_GATE_OVERRIDE', user.email, `Case ${caseRow.caseNumber}: stage ${caseRow.currentStage} -> ${newStage} without an approved review (latest: ${gate.latestStatus ?? 'none'})`);
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 409,
    error: `Stage ${REVIEW_STAGE} review gate: this case needs an approved review before advancing past Drafting & Review (latest review: ${gate.latestStatus ?? 'none submitted'}).`
  };
};
