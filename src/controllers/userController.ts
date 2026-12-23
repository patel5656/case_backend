import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../config/db.js';
import { z } from 'zod';
import { namesMatch } from '../services/accessService.js';
import { writeAudit } from '../services/auditService.js';

const createAdminSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(6),
  role: z.enum(['admin', 'writer', 'reviewer', 'superadmin']).optional().default('admin'),
  status: z.enum(['Active', 'Inactive']).optional().default('Active')
});

const updateAdminSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  email: z.string().trim().toLowerCase().email().optional(),
  password: z.string().min(6).optional().or(z.literal('')),
  role: z.enum(['admin', 'writer', 'reviewer', 'superadmin']).optional(),
  status: z.enum(['Active', 'Inactive']).optional()
});


export const getAdmins = async (req: Request, res: Response) => {
  try {
    const admins = await prisma.user.findMany({
      where: { role: { in: ['admin', 'writer', 'reviewer', 'superadmin'] } },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        createdAt: true
      },
      orderBy: { createdAt: 'desc' }
    });

    // Real database users only (no synthetic placeholder staff).
    const formattedAdmins = admins.map(admin => ({
      ...admin,
      status: (admin as any).status || 'Active'
    }));

    return res.json({ success: true, data: formattedAdmins });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const createAdmin = async (req: Request, res: Response) => {
  const result = createAdminSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ success: false, error: 'Validation Failed', details: result.error.errors });
  }

  const { name, email, password, role, status } = result.data;

  if (role === 'superadmin' && (req as any).user?.role !== 'superadmin') {
    return res.status(403).json({ success: false, error: 'Only a super administrator can create a super administrator account' });
  }

  try {
    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      return res.status(409).json({ success: false, error: 'A user with this email address already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const newAdmin = await prisma.user.create({
      data: {
        name,
        email,
        password: hashedPassword,
        role: role || 'admin',
        status: status || 'Active'
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        createdAt: true
      }
    });

    void writeAudit('USER_CREATED', (req as any).user?.email || 'unknown', 'Created ' + newAdmin.role + ' account ' + newAdmin.email + ' (status ' + newAdmin.status + ')');
    return res.status(201).json({
      success: true,
      data: {
        ...newAdmin,
        status: newAdmin.status
      }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const updateAdmin = async (req: Request, res: Response) => {
  const { id } = req.params;
  const result = updateAdminSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ success: false, error: 'Validation Failed', details: result.error.errors });
  }

  const { name, email, password, role, status } = result.data;

  try {
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return res.status(404).json({ success: false, error: 'Admin account not found' });
    }

    if (String(user.role).toLowerCase() === 'client') {
      return res.status(400).json({ success: false, error: 'Client accounts are managed through the Clients module, not Team Management' });
    }

    const actor = (req as any).user;
    if (actor?.role !== 'superadmin' && (user.role === 'superadmin' || role === 'superadmin')) {
      return res.status(403).json({ success: false, error: 'Only a super administrator can modify super administrator accounts' });
    }
    if (actor?.id === id && ((status && status === 'Inactive') || (role && role !== user.role))) {
      return res.status(400).json({ success: false, error: 'You cannot deactivate or change the role of your own account' });
    }

    if (email && email !== user.email) {
      const emailCheck = await prisma.user.findUnique({ where: { email } });
      if (emailCheck) {
        return res.status(409).json({ success: false, error: 'Email is already in use by another account' });
      }
    }

    const updateData: any = {};
    if (name) updateData.name = name;
    if (email) updateData.email = email;
    if (role) updateData.role = role;
    if (status) updateData.status = status;
    if (password && password.trim().length >= 6) {
      updateData.password = await bcrypt.hash(password, 10);
      updateData.passwordChangedAt = new Date(); // invalidates the user's existing sessions
    }

    // The user row and every record that references the person by name are updated together,
    // so a rename never strands case assignments or tasks.
    const renamed = !!name && name !== user.name;
    const updatedUser = await prisma.$transaction(async (tx) => {
      const u = await tx.user.update({
        where: { id },
        data: updateData,
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          status: true,
          createdAt: true
        }
      });
      if (renamed) {
        const oldRole = String(user.role).toLowerCase();
        if (oldRole === 'writer' || oldRole === 'reviewer') {
          const field = oldRole === 'writer' ? 'assignedWriter' : 'assignedReviewer';
          const candidates = await tx.case.findMany({ where: { [field]: user.name } });
          for (const c of candidates as any[]) {
            if (namesMatch(c[field], user.name)) {
              await tx.case.update({ where: { id: c.id }, data: { [field]: name } });
            }
          }
        }
        await tx.task.updateMany({ where: { assignedToId: id }, data: { assignedToName: name } });
        const legacy = await tx.task.findMany({ where: { assignedToId: null, assignedToName: user.name } });
        for (const t of legacy as any[]) {
          if (namesMatch(t.assignedToName, user.name)) {
            await tx.task.update({ where: { id: t.id }, data: { assignedToName: name, assignedToId: id } });
          }
        }
      }
      return u;
    });

    const actorEmail = actor?.email || 'unknown';
    if (role && role !== user.role) void writeAudit('USER_ROLE_CHANGED', actorEmail, user.email + ': ' + user.role + ' -> ' + role);
    if (status && status !== ((user as any).status || 'Active')) void writeAudit('USER_STATUS_CHANGED', actorEmail, user.email + ': ' + ((user as any).status || 'Active') + ' -> ' + status);
    if (renamed) void writeAudit('USER_RENAMED', actorEmail, user.email + ': "' + user.name + '" -> "' + name + '" (case and task assignments updated)');
    if (updateData.password) void writeAudit('USER_PASSWORD_CHANGED', actorEmail, 'Password changed for ' + user.email);

    return res.json({
      success: true,
      data: {
        ...updatedUser,
        status: updatedUser.status
      }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const toggleAdminStatus = async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const desired = (req.body && typeof req.body === 'object') ? (req.body as any).status : undefined;
    if (desired !== undefined && desired !== 'Active' && desired !== 'Inactive') {
      return res.status(400).json({ success: false, error: "status must be 'Active' or 'Inactive'" });
    }
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return res.status(404).json({ success: false, error: 'Admin account not found' });
    }
    if (String(user.role).toLowerCase() === 'client') {
      return res.status(400).json({ success: false, error: 'Client accounts are managed through the Clients module, not Team Management' });
    }

    const actor = (req as any).user;
    if (actor?.id === id) {
      return res.status(400).json({ success: false, error: 'You cannot deactivate your own account' });
    }
    if (actor?.role !== 'superadmin' && user.role === 'superadmin') {
      return res.status(403).json({ success: false, error: 'Only a super administrator can modify super administrator accounts' });
    }
    const currentStatus = (user as any).status || 'Active';
    // Explicit target status when supplied (idempotent); otherwise legacy toggle for older clients.
    const newStatus = desired ?? (currentStatus === 'Active' ? 'Inactive' : 'Active');
    if (newStatus !== currentStatus) {
      await prisma.user.update({ where: { id }, data: { status: newStatus } });
      void writeAudit('USER_STATUS_CHANGED', actor?.email || 'unknown', user.email + ': ' + currentStatus + ' -> ' + newStatus);
    }

    return res.json({
      success: true,
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        status: newStatus,
        createdAt: user.createdAt
      }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};
