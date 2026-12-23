import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './authMiddleware.js';

const READ_METHODS = new Set(['GET', 'HEAD']);

const getRequiredReadPermission = (baseUrl: string, path: string): string | null => {
  const fullPath = (baseUrl + path).toLowerCase();
  if (fullPath.includes('/clients')) return 'view_clients';
  if (fullPath.includes('/cases')) return 'case.view';
  return null;
};

/**
 * Role gate. Authorization is by role. The legacy permission fallback is kept for
 * read-only requests only (backwards compatible), and can never authorize a write:
 * previously any role holding 'case.view' (including clients) could PATCH cases.
 */
export const roleMiddleware = (allowedRoles: string[]) => {
  const allowed = allowedRoles.map(r => r.toLowerCase());
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Unauthorized: User not authenticated' });
    }

    const userRole = (req.user.role || '').toLowerCase();
    let authorized = userRole === 'superadmin' || allowed.includes(userRole);

    if (!authorized && READ_METHODS.has(req.method)) {
      const needed = getRequiredReadPermission(req.baseUrl, req.path);
      authorized = !!needed && (req.user.permissions || []).map(p => p.toLowerCase()).includes(needed);
    }

    if (!authorized) {
      return res.status(403).json({ success: false, error: 'Forbidden: You do not have permissions for this action' });
    }
    next();
  };
};
