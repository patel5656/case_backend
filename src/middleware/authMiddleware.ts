import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { ROLE_PERMISSIONS } from '../config/permissions.js';
import { getJwtSecret } from '../config/env.js';
import { prisma } from '../config/db.js';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    name: string;
    role: string;
    permissions?: string[];
    demo?: boolean;
  };
}

/** Millisecond value of User.passwordChangedAt (null when the password never changed). */
export const pcaOf = (u: { passwordChangedAt?: Date | string | null }): number | null =>
  u.passwordChangedAt ? new Date(u.passwordChangedAt).getTime() : null;

export const signToken = (
  user: { id: string; email: string; role: string; passwordChangedAt?: Date | string | null },
  opts: { expiresIn?: string; demo?: boolean } = {}
): string => {
  const role = user.role.toLowerCase();
  return jwt.sign(
    { id: user.id, email: user.email, role, permissions: ROLE_PERMISSIONS[role] || [], ...(pcaOf(user) !== null ? { pca: pcaOf(user) } : {}), ...(opts.demo ? { demo: true } : {}) },
    getJwtSecret(),
    { expiresIn: (opts.expiresIn || '24h') as any, algorithm: 'HS256' }
  );
};

export const verifyToken = (token: string, options: jwt.VerifyOptions = {}): any =>
  jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'], ...options });

/**
 * Authenticates the bearer token and then loads the user from the database, so that the
 * role, name and active state used for authorization are always the *current* server-side
 * values — never values claimed by the token or by a request header.
 * (The former X-User-Role override has been removed.)
 */
export const authMiddleware = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Missing or invalid token' });
  }

  let decoded: any;
  try {
    decoded = verifyToken(authHeader.split(' ')[1]);
  } catch (error: any) {
    if (error?.name === 'JsonWebTokenError' && /secret/i.test(String(error.message))) {
      return res.status(500).json({ success: false, error: 'Server authentication is not configured' });
    }
    return res.status(401).json({ success: false, error: 'Unauthorized: Token is expired or invalid' });
  }

  try {
    const dbUser: any = decoded?.id ? await prisma.user.findUnique({ where: { id: decoded.id } }) : null;
    if (!dbUser) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Account no longer exists' });
    }
    // Any password change/reset invalidates every token issued before it.
    if ((decoded.pca ?? null) !== pcaOf(dbUser)) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Session expired, please sign in again' });
    }
    if ((dbUser.status || 'Active') === 'Inactive') {
      return res.status(403).json({ success: false, error: 'Your account is deactivated. Please contact the administrator.' });
    }

    const role = String(dbUser.role || '').toLowerCase();
    if (role === 'client') {
      const clientRecord = await prisma.client.findUnique({ where: { email: dbUser.email } });
      if (!clientRecord) {
        // A client login with no Client profile has no data it may see; fail closed.
        return res.status(403).json({ success: false, error: 'No client profile is linked to this account. Please contact the administrator.' });
      }
      if (clientRecord.status !== 'Active') {
        return res.status(403).json({ success: false, error: `Your client account status is '${clientRecord.status}'. Please contact the administrator.` });
      }
    }

    req.user = {
      id: dbUser.id,
      email: dbUser.email,
      name: dbUser.name,
      role,
      permissions: ROLE_PERMISSIONS[role] || [],
      demo: decoded.demo === true
    };
    next();
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to verify session' });
  }
};
