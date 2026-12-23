import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../config/db.js';
import { z } from 'zod';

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

const BABEL_WORKSPACE_STAFF = [
  { name: 'Admin Babel', email: 'admin@babelglobal.com', role: 'admin' },
  { name: 'Jimoh KK', email: 'jimoh.kk@babelglobal.com', role: 'reviewer' },
  { name: 'Jimoh DR', email: 'jimoh.dr@babelglobal.com', role: 'reviewer' },
  { name: 'Jimoh Braimoh', email: 'jimoh.braimoh@babelglobal.com', role: 'writer' },
  { name: 'Jimoh Bh', email: 'jimoh.bh@babelglobal.com', role: 'writer' },
  { name: 'Jimoh Pk', email: 'jimoh.pk@babelglobal.com', role: 'writer' },
  { name: 'Jimoh PS', email: 'jimoh.ps@babelglobal.com', role: 'writer' },
];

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

    const existingEmails = new Set(admins.map(a => a.email.toLowerCase()));
    const fallbackStaff = BABEL_WORKSPACE_STAFF.filter(s => !existingEmails.has(s.email.toLowerCase())).map((s, idx) => ({
      id: `babel-staff-${idx + 1}`,
      name: s.name,
      email: s.email,
      role: s.role,
      createdAt: new Date().toISOString(),
      status: 'Active' as const
    }));

    const formattedAdmins = [
      ...admins.map(admin => ({
        ...admin,
        status: (admin as any).status || 'Active'
      })),
      ...fallbackStaff
    ];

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

    const updatedUser = await prisma.user.update({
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
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return res.status(404).json({ success: false, error: 'Admin account not found' });
    }

    const actor = (req as any).user;
    if (actor?.id === id) {
      return res.status(400).json({ success: false, error: 'You cannot deactivate your own account' });
    }
    if (actor?.role !== 'superadmin' && user.role === 'superadmin') {
      return res.status(403).json({ success: false, error: 'Only a super administrator can modify super administrator accounts' });
    }
    const currentStatus = (user as any).status || 'Active';
    const newStatus = currentStatus === 'Active' ? 'Inactive' : 'Active';
    await prisma.user.update({ where: { id }, data: { status: newStatus } });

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
