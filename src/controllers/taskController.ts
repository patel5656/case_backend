import { Response } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest } from '../middleware/authMiddleware.js';
import { prisma } from '../config/db.js';
import { WORKFLOW_STAGE_COUNT } from '../config/workflow.js';
import { isAdminRole } from '../config/permissions.js';
import { findCaseByRef, getCaseAccess, namesMatch } from '../services/accessService.js';
import { writeAudit } from '../services/auditService.js';

const ROLES = ['superadmin', 'admin', 'writer', 'reviewer', 'client'] as const;
const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
const STATUSES = ['Pending', 'In Progress', 'Completed'] as const;

const dueDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dueDate must be YYYY-MM-DD')
  .refine(v => !Number.isNaN(Date.parse(v)), 'dueDate is not a valid date');
const stageSchema = z.number().int().min(1).max(WORKFLOW_STAGE_COUNT, `stageId must be between 1 and ${WORKFLOW_STAGE_COUNT}`);

const createTaskSchema = z.object({
  caseId: z.string().min(1),
  title: z.string().trim().min(3).max(200),
  description: z.string().max(5000).optional().nullable(),
  assignedToId: z.string().min(1).optional(),
  assignedRole: z.enum(ROLES).optional(),
  assignedToName: z.string().trim().min(2).optional(),
  stageId: stageSchema,
  dueDate: dueDateSchema,
  priority: z.enum(PRIORITIES).optional().default('medium'),
  status: z.enum(STATUSES).optional().default('Pending')
}).refine(d => !!d.assignedToId || (!!d.assignedRole && !!d.assignedToName), {
  message: 'Provide assignedToId, or both assignedRole and assignedToName',
  path: ['assignedToId']
});

const updateTaskSchema = z.object({
  completed: z.boolean().optional(),
  status: z.enum(STATUSES).optional(),
  title: z.string().trim().min(3).max(200).optional(),
  description: z.string().max(5000).optional().nullable(),
  assignedToId: z.string().min(1).optional(),
  assignedToName: z.string().trim().min(2).optional(),
  assignedRole: z.enum(ROLES).optional(),
  stageId: stageSchema.optional(),
  dueDate: dueDateSchema.optional(),
  priority: z.enum(PRIORITIES).optional()
});

const STATUS_ONLY_FIELDS = new Set(['completed', 'status']);

const validationError = (res: Response, details: { field: string; message: string }[]) =>
  res.status(400).json({ success: false, error: 'Validation Failed', details });

const zodDetails = (err: z.ZodError) =>
  err.errors.map(e => ({ field: e.path.join('.'), message: e.message }));

/** Keeps the legacy `completed` boolean and the new `status` consistent; reads are normalised so old rows work. */
const serializeTask = (t: any) => {
  const completed = !!t.completed;
  const status = completed ? 'Completed' : (t.status === 'Completed' || !t.status ? 'Pending' : t.status);
  return { ...t, completed, status, description: t.description ?? null, assignedToId: t.assignedToId ?? null };
};

const resolveCompletion = (input: { completed?: boolean; status?: string }, current: any) => {
  if (input.status !== undefined) {
    return { status: input.status, completed: input.status === 'Completed' };
  }
  if (input.completed !== undefined) {
    const cur = serializeTask(current).status;
    return { completed: input.completed, status: input.completed ? 'Completed' : (cur === 'Completed' ? 'Pending' : cur) };
  }
  return {};
};

const isTaskAssignee = (task: any, user: { id: string; name: string; role: string }) =>
  (!!task.assignedToId && task.assignedToId === user.id) ||
  (namesMatch(task.assignedToName, user.name) && String(task.assignedRole).toLowerCase() === user.role);

/** Resolves the assignee from a real user record; rejects unknown or inactive users. */
const resolveAssignee = async (assignedToId: string) => {
  const u: any = await prisma.user.findUnique({ where: { id: assignedToId } });
  if (!u || (u.status || 'Active') === 'Inactive') return null;
  return { assignedToId: u.id as string, assignedToName: u.name as string, assignedRole: String(u.role).toLowerCase() };
};

/**
 * Finds the one active user matching a (name, role). Returns null when there is no match or the
 * name is ambiguous, so a task is never silently bound to the wrong person.
 */
const resolveByNameAndRole = async (name: string, role: string) => {
  const rows: any[] = await prisma.user.findMany({ where: { name } });
  const hits = rows.filter(u => namesMatch(u.name, name) && String(u.role).toLowerCase() === String(role).toLowerCase() && (u.status || 'Active') !== 'Inactive');
  return hits.length === 1 ? hits[0] : null;
};

// ---------------------------------------------------------------------------------

export const getTasks = async (req: AuthenticatedRequest, res: Response) => {
  // Read-only: this handler never creates, seeds or modifies data.
  try {
    const user = req.user!;
    const caseRef = req.query.caseId ? String(req.query.caseId) : null;
    const and: any[] = [];

    if (caseRef) {
      const c = await findCaseByRef(caseRef);
      and.push({ caseId: c ? c.id : caseRef });
    }

    if (user.role === 'client') {
      const client = await prisma.client.findUnique({ where: { email: user.email } });
      const own = client ? await prisma.case.findMany({ where: { clientId: client.id }, select: { id: true } }) : [];
      and.push({ caseId: { in: own.map((c: any) => c.id) } });
      and.push({ assignedRole: 'client' });
    } else if (!isAdminRole(user.role)) {
      const candidates: any[] = await prisma.case.findMany({
        where: { OR: [{ assignedWriter: user.name }, { assignedReviewer: user.name }] },
        select: { id: true, assignedWriter: true, assignedReviewer: true }
      });
      const mine = candidates.filter(c =>
        (user.role === 'writer' && namesMatch(c.assignedWriter, user.name)) ||
        (user.role === 'reviewer' && namesMatch(c.assignedReviewer, user.name)));
      and.push({
        OR: [
          { caseId: { in: mine.map(c => c.id) } },
          { assignedToId: user.id },
          { assignedToName: user.name, assignedRole: user.role }
        ]
      });
    }

    const tasks = await prisma.task.findMany({
      where: and.length ? { AND: and } : {},
      orderBy: { dueDate: 'asc' }
    });
    return res.json({ success: true, data: tasks.map(serializeTask) });
  } catch (error: any) {
    console.error('[TASKS] getTasks error:', error);
    return res.status(500).json({ success: false, error: 'Failed to load tasks' });
  }
};

export const createTask = async (req: AuthenticatedRequest, res: Response) => {
  const parsed = createTaskSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, zodDetails(parsed.error));

  try {
    const user = req.user!;
    const data = parsed.data;

    const caseRow: any = await findCaseByRef(data.caseId);
    if (!caseRow) {
      return validationError(res, [{ field: 'caseId', message: 'Case not found' }]);
    }

    const access = await getCaseAccess(user, caseRow);
    if (!access.staff) {
      return res.status(403).json({ success: false, error: 'Forbidden: you are not assigned to this case' });
    }

    let assignee = { assignedToId: null as string | null, assignedToName: data.assignedToName as string, assignedRole: data.assignedRole as string };
    if (data.assignedToId) {
      const resolved = await resolveAssignee(data.assignedToId);
      if (!resolved) return validationError(res, [{ field: 'assignedToId', message: 'Assignee not found or inactive' }]);
      assignee = resolved;
    }

    const created = await prisma.task.create({
      data: {
        caseId: caseRow.id,
        title: data.title,
        description: data.description ?? null,
        assignedRole: assignee.assignedRole,
        assignedToName: assignee.assignedToName,
        assignedToId: assignee.assignedToId,
        stageId: data.stageId,
        dueDate: data.dueDate,
        priority: data.priority,
        status: data.status,
        completed: data.status === 'Completed',
        createdById: user.id
      }
    });

    void writeAudit('TASK_CREATED', user.email, `Task "${created.title}" created on case ${caseRow.caseNumber} (stage ${data.stageId})`);
    return res.status(201).json({ success: true, data: serializeTask(created) });
  } catch (error: any) {
    console.error('[TASKS] createTask error:', error);
    return res.status(500).json({ success: false, error: 'Failed to create task' });
  }
};

export const updateTask = async (req: AuthenticatedRequest, res: Response) => {
  const parsed = updateTaskSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, zodDetails(parsed.error));

  try {
    const user = req.user!;
    const existing: any = await prisma.task.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Task not found' });

    const caseRow: any = await prisma.case.findUnique({ where: { id: existing.caseId } });
    const access = caseRow ? await getCaseAccess(user, caseRow) : null;
    const fullEdit = isAdminRole(user.role) || !!access?.staff;
    const assignee = isTaskAssignee(existing, user) || (user.role === 'client' && !!access?.clientOwner && existing.assignedRole === 'client');

    if (!fullEdit && !assignee) {
      return res.status(403).json({ success: false, error: 'Forbidden: you cannot modify this task' });
    }

    const input = parsed.data;
    if (!fullEdit) {
      const extra = Object.keys(input).filter(k => !STATUS_ONLY_FIELDS.has(k));
      if (extra.length) {
        return res.status(403).json({ success: false, error: `Forbidden: assignees may only update task status (not ${extra.join(', ')})` });
      }
    }

    const data: any = {};
    for (const k of ['title', 'description', 'stageId', 'dueDate', 'priority', 'assignedToName', 'assignedRole'] as const) {
      if ((input as any)[k] !== undefined) data[k] = (input as any)[k];
    }
    if (input.assignedToId !== undefined) {
      const resolved = await resolveAssignee(input.assignedToId);
      if (!resolved) return validationError(res, [{ field: 'assignedToId', message: 'Assignee not found or inactive' }]);
      Object.assign(data, resolved);
    } else {
      // Reassigning by name/role must never leave the previous assignee's id on the task.
      const nameChanging = input.assignedToName !== undefined && !namesMatch(input.assignedToName, existing.assignedToName);
      const roleChanging = input.assignedRole !== undefined && String(input.assignedRole) !== String(existing.assignedRole);
      if (nameChanging || roleChanging) {
        const match = await resolveByNameAndRole(data.assignedToName ?? existing.assignedToName, data.assignedRole ?? existing.assignedRole);
        data.assignedToId = match ? match.id : null;
        if (match) data.assignedToName = match.name;
      }
    }
    Object.assign(data, resolveCompletion(input, existing));

    const updated = await prisma.task.update({ where: { id: existing.id }, data });
    void writeAudit('TASK_UPDATED', user.email, `Task "${updated.title}" updated (${Object.keys(data).join(', ')})`);
    return res.json({ success: true, data: serializeTask(updated) });
  } catch (error: any) {
    console.error('[TASKS] updateTask error:', error);
    return res.status(500).json({ success: false, error: 'Failed to update task' });
  }
};

export const deleteTask = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const user = req.user!;
    const existing: any = await prisma.task.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Task not found' });

    const caseRow: any = await prisma.case.findUnique({ where: { id: existing.caseId } });
    const access = caseRow ? await getCaseAccess(user, caseRow) : null;
    if (!isAdminRole(user.role) && !access?.staff) {
      return res.status(403).json({ success: false, error: 'Forbidden: you cannot delete this task' });
    }

    await prisma.task.delete({ where: { id: existing.id } });
    void writeAudit('TASK_DELETED', user.email, `Task "${existing.title}" deleted`);
    return res.json({ success: true, message: 'Task deleted successfully' });
  } catch (error: any) {
    console.error('[TASKS] deleteTask error:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete task' });
  }
};
