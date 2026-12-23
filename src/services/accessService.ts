import { prisma } from '../config/db.js';
import { isAdminRole } from '../config/permissions.js';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: string;
}

export const normName = (s?: string | null): string => (s || '').trim().toLowerCase();

/** Exact (case-insensitive) match. Replaces the old loose `contains 'Drafter'` matching. */
export const namesMatch = (a?: string | null, b?: string | null): boolean =>
  !!normName(a) && normName(a) === normName(b);

export const isUnassigned = (v?: string | null): boolean => {
  const n = normName(v);
  return !n || n === 'unassigned';
};

export const findCaseByRef = async (ref: string) =>
  prisma.case.findFirst({ where: { OR: [{ id: ref }, { caseNumber: ref }] } });

export interface CaseAccess {
  admin: boolean;
  assignedWriter: boolean;
  assignedReviewer: boolean;
  clientOwner: boolean;
  /** admin, or the writer / reviewer assigned to this case */
  staff: boolean;
}

export const getCaseAccess = async (user: SessionUser, caseRow: any): Promise<CaseAccess> => {
  const role = (user.role || '').toLowerCase();
  const admin = isAdminRole(role);
  const assignedWriter = role === 'writer' && namesMatch(caseRow.assignedWriter, user.name);
  const assignedReviewer = role === 'reviewer' && namesMatch(caseRow.assignedReviewer, user.name);
  let clientOwner = false;
  if (role === 'client') {
    const client = await prisma.client.findUnique({ where: { email: user.email } });
    clientOwner = !!client && client.id === caseRow.clientId;
  }
  return { admin, assignedWriter, assignedReviewer, clientOwner, staff: admin || assignedWriter || assignedReviewer };
};

/** Cases a user may SEE: admins all; writer/reviewer their own plus unassigned; clients their own. */
export const canViewCase = async (user: SessionUser, c: any): Promise<boolean> => {
  const role = (user.role || '').toLowerCase();
  if (isAdminRole(role)) return true;
  if (role === 'writer') return namesMatch(c.assignedWriter, user.name) || isUnassigned(c.assignedWriter);
  if (role === 'reviewer') return namesMatch(c.assignedReviewer, user.name) || isUnassigned(c.assignedReviewer);
  if (role === 'client') return (await getCaseAccess(user, c)).clientOwner;
  return false;
};

export interface DocumentAccess { view: boolean; upload: boolean; changeStatus: boolean; remove: boolean }

/**
 * Case-level document permissions.
 *  - admin/superadmin: everything (only they may delete, per business rule 3.2)
 *  - writer / reviewer assigned to the case: view, upload, change status
 *  - writer / reviewer on an unassigned case: view only
 *  - client: view and upload on their own case only
 */
export const getDocumentAccess = async (user: SessionUser, c: any): Promise<DocumentAccess> => {
  const a = await getCaseAccess(user, c);
  const view = await canViewCase(user, c);
  return {
    view,
    upload: a.admin || a.assignedWriter || a.assignedReviewer || a.clientOwner,
    changeStatus: a.admin || a.assignedWriter || a.assignedReviewer,
    remove: a.admin
  };
};

/**
 * All cases the user may see, using the same rules as GET /cases:
 * admins everything; writers/reviewers their own plus unassigned; clients only their own
 * (a client login with no Client record sees nothing — never the firm-wide list).
 */
export const getVisibleCases = async (user: SessionUser): Promise<any[]> => {
  const role = (user.role || '').toLowerCase();
  if (isAdminRole(role)) return prisma.case.findMany();
  if (role === 'client') {
    const client = await prisma.client.findUnique({ where: { email: user.email } });
    if (!client) return [];
    return prisma.case.findMany({ where: { clientId: client.id } });
  }
  if (role === 'writer') {
    const rows = await prisma.case.findMany({ where: { OR: [{ assignedWriter: user.name }, { assignedWriter: null }, { assignedWriter: '' }] } });
    return rows.filter((c: any) => namesMatch(c.assignedWriter, user.name) || isUnassigned(c.assignedWriter));
  }
  if (role === 'reviewer') {
    const rows = await prisma.case.findMany({ where: { OR: [{ assignedReviewer: user.name }, { assignedReviewer: null }, { assignedReviewer: '' }] } });
    return rows.filter((c: any) => namesMatch(c.assignedReviewer, user.name) || isUnassigned(c.assignedReviewer));
  }
  return [];
};
