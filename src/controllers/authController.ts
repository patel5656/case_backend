import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { prisma } from '../config/db.js';
import { z } from 'zod';
import { generateOtp, verifyOtp, sendOtpEmail } from '../services/emailService.js';
import { signToken, verifyToken, pcaOf } from '../middleware/authMiddleware.js';
import { isDemoModeEnabled, isDemoEmail, getDemoPassword, getDemoStaff } from '../config/env.js';
import { loginAccountLimiter } from '../middleware/rateLimit.js';
import { writeAudit } from '../services/auditService.js';

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(6).max(200),
  portalType: z.enum(['client', 'team']).optional(),
  expectedRole: z.string().optional()
});

const GENERIC_INVALID = 'Invalid email or password';
const RESET_GENERIC = 'If an account exists for that email, a verification code has been sent.';
const RESET_INVALID = 'Invalid or expired verification code';
const STAFF_ROLES = ['admin', 'superadmin', 'writer', 'reviewer'];

// Passwords that older builds assigned to default/demo accounts. A demo login is only honoured
// while an account still uses one of these; once a real password has been set (e.g. through
// password reset) the demo shortcut stops working for that account automatically.
const KNOWN_DEFAULT_PASSWORDS = ['password123', '123456', 'admin123'];

const DEMO_TOKEN_TTL = '8h';
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

const safeEqual = (a: string, b: string) => {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};

const publicUser = (u: any, roleOverride?: string) => ({
  id: u.id, name: u.name, email: u.email, role: roleOverride || u.role
});

type AuthResult =
  | { ok: true; user: any; demo: boolean }
  | { ok: false; status: number; error: string };

/**
 * Shared credential check. There is no password mutation and no account creation here,
 * except the explicit, env-switchable demo path described above.
 */
const authenticate = async (email: string, password: string): Promise<AuthResult> => {
  let user: any = await prisma.user.findUnique({ where: { email } });

  // ---- Demo / quick login (allow-listed accounts only, DEMO_MODE != false) ----
  if (isDemoEmail(email) && safeEqual(password, getDemoPassword())) {
    if (!user) {
      const staff = getDemoStaff(email);
      if (staff) {
        user = await prisma.user.create({
          data: { name: staff.name, email, password: await bcrypt.hash(getDemoPassword(), 10), role: staff.role }
        });
      } else {
        const clientRecord = await prisma.client.findUnique({ where: { email } });
        if (clientRecord && clientRecord.status === 'Active') {
          user = await prisma.user.create({
            data: { name: clientRecord.name, email, password: await bcrypt.hash(getDemoPassword(), 10), role: 'client' }
          });
        }
      }
    }
    if (user) {
      let stillDefault = false;
      for (const candidate of new Set([getDemoPassword(), ...KNOWN_DEFAULT_PASSWORDS])) {
        if (await bcrypt.compare(candidate, user.password)) { stillDefault = true; break; }
      }
      if (stillDefault) return { ok: true, user, demo: true };
    }
  }

  // ---- Normal credential check (constant-ish time whether or not the user exists) ----
  const hash = user?.password || DUMMY_HASH;
  const match = await bcrypt.compare(password, hash);
  if (!user || !match) return { ok: false, status: 401, error: GENERIC_INVALID };
  return { ok: true, user, demo: false };
};

const accountStateError = async (user: any): Promise<{ status: number; error: string } | null> => {
  if ((user.status || 'Active') === 'Inactive') {
    return { status: 403, error: 'Your account is deactivated. Please contact the administrator.' };
  }
  if (String(user.role).toLowerCase() === 'client') {
    const clientRecord = await prisma.client.findUnique({ where: { email: user.email } });
    if (!clientRecord) {
      return { status: 403, error: 'Your client account has been removed or no longer exists. Please contact the administrator.' };
    }
    if (clientRecord.status !== 'Active') {
      return { status: 403, error: `Your client account status is '${clientRecord.status}'. Please contact the administrator.` };
    }
  }
  return null;
};

const issueSession = (user: any, demo: boolean) => {
  const role = String(user.role).toLowerCase();
  const token = signToken({ id: user.id, email: user.email, role, passwordChangedAt: user.passwordChangedAt }, demo ? { expiresIn: DEMO_TOKEN_TTL, demo: true } : {});
  return { success: true, token, user: publicUser(user, role) };
};

export const login = async (req: Request, res: Response) => {
  const result = loginSchema.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ success: false, error: 'Validation Failed', details: result.error.errors });
  }
  const { email, password, portalType, expectedRole } = result.data;

  try {
    const auth = await authenticate(email, password);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

    const stateErr = await accountStateError(auth.user);
    if (stateErr) return res.status(stateErr.status).json({ success: false, error: stateErr.error });

    const actualRole = String(auth.user.role).toLowerCase();
    if (portalType === 'client' && actualRole !== 'client') {
      return res.status(403).json({ success: false, error: 'This is not a client account. Please sign in through the Babel Global Team portal.' });
    }
    if (portalType === 'team' && actualRole === 'client') {
      return res.status(403).json({ success: false, error: 'Client accounts cannot sign in through the Team portal. Please use Client Sign In.' });
    }
    if (expectedRole && actualRole !== expectedRole.toLowerCase()) {
      return res.status(403).json({ success: false, error: `This account does not match the selected role (${expectedRole}).` });
    }

    (loginAccountLimiter as any).reset(`login:${req.ip || req.socket?.remoteAddress || 'unknown'}:${email}`);
    void writeAudit(auth.demo ? 'DEMO_LOGIN' : 'LOGIN', auth.user.email, `Signed in as ${actualRole}`);
    return res.json(issueSession(auth.user, auth.demo));
  } catch (error: any) {
    console.error('[AUTH] login error:', error);
    return res.status(500).json({ success: false, error: 'Login failed' });
  }
};

export const loginAdmin = async (req: Request, res: Response) => {
  const parsed = z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1).max(200) }).safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'Email and password are required' });
  }
  try {
    const auth = await authenticate(parsed.data.email, parsed.data.password);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

    const role = String(auth.user.role).toLowerCase();
    if (role !== 'admin' && role !== 'superadmin') {
      return res.status(403).json({ success: false, error: 'Access denied: Not an administrator' });
    }
    const stateErr = await accountStateError(auth.user);
    if (stateErr) return res.status(stateErr.status).json({ success: false, error: stateErr.error });

    void writeAudit(auth.demo ? 'DEMO_LOGIN' : 'ADMIN_LOGIN', auth.user.email, `Administrator sign-in (${role})`);
    return res.json(issueSession(auth.user, auth.demo));
  } catch (error: any) {
    console.error('[AUTH] admin login error:', error);
    return res.status(500).json({ success: false, error: 'Login failed' });
  }
};

export const getMe = async (req: any, res: Response) => {
  if (!req.user?.id) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  // authMiddleware already loaded the live user record.
  return res.json({
    success: true,
    user: { id: req.user.id, name: req.user.name, email: req.user.email, role: req.user.role }
  });
};

/**
 * Refresh requires a currently VALID token (expired tokens can no longer be revived),
 * re-reads the user, and refuses disabled accounts. Role/permissions come from the DB.
 */
export const refreshToken = async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Missing or invalid token' });
  }
  let decoded: any;
  try {
    decoded = verifyToken(authHeader.split(' ')[1]);
  } catch {
    return res.status(401).json({ success: false, error: 'Unauthorized: Invalid or expired token' });
  }

  try {
    const user: any = await prisma.user.findUnique({ where: { id: decoded.id } });
    if (!user) return res.status(401).json({ success: false, error: 'Unauthorized: Account no longer exists' });
    if ((decoded.pca ?? null) !== pcaOf(user)) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Session expired, please sign in again' });
    }
    const stateErr = await accountStateError(user);
    if (stateErr) return res.status(stateErr.status).json({ success: false, error: stateErr.error });

    const demo = decoded.demo === true && isDemoModeEnabled();
    return res.json(issueSession(user, demo));
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to refresh session' });
  }
};

// ---- Password reset (OTP) ----------------------------------------------------------

const requestReset = (allowedRoles: string[] | null) => async (req: Request, res: Response) => {
  const parsed = z.object({ email: z.string().trim().toLowerCase().email() }).safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'A valid email address is required' });
  }
  const email = parsed.data.email;

  try {
    const user: any = await prisma.user.findUnique({ where: { email } });
    const eligible = !!user
      && (user.status || 'Active') !== 'Inactive'
      && (!allowedRoles || allowedRoles.includes(String(user.role).toLowerCase()));

    if (eligible) {
      const code = generateOtp(email);
      if (code) {
        await sendOtpEmail(email, code);
        void writeAudit('PASSWORD_RESET_REQUESTED', email, 'Password reset code issued');
      }
    }
    // Identical response whether or not the account exists; the code is NEVER returned.
    return res.json({ success: true, message: RESET_GENERIC });
  } catch (error) {
    console.error('[AUTH] password reset request error:', error);
    return res.status(500).json({ success: false, error: 'Failed to process password reset request' });
  }
};

const resetSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  otp: z.string().trim().regex(/^\d{6}$/)
});

const completeReset = (allowedRoles: string[] | null) => async (req: Request, res: Response) => {
  const parsed = resetSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'Validation Failed', details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })) });
  }
  const { email, password, otp } = parsed.data;

  try {
    const user: any = await prisma.user.findUnique({ where: { email } });
    const eligible = !!user
      && (user.status || 'Active') !== 'Inactive'
      && (!allowedRoles || allowedRoles.includes(String(user.role).toLowerCase()));

    // verifyOtp runs for every request so attempt counting/timing do not reveal account existence.
    const otpOk = verifyOtp(email, otp);
    if (!eligible || !otpOk) {
      return res.status(400).json({ success: false, error: RESET_INVALID });
    }

    await prisma.user.update({ where: { email }, data: { password: await bcrypt.hash(password, 10), passwordChangedAt: new Date() } });
    void writeAudit('PASSWORD_RESET_COMPLETED', email, 'Password changed via OTP reset');
    return res.json({ success: true, message: 'Password reset successfully. You can now log in.' });
  } catch (error) {
    console.error('[AUTH] password reset error:', error);
    return res.status(500).json({ success: false, error: 'Failed to reset password' });
  }
};

export const forgotPassword = requestReset(null);
export const resetPassword = completeReset(null);
export const forgotAdminPassword = requestReset(STAFF_ROLES);
export const resetAdminPassword = completeReset(STAFF_ROLES);
