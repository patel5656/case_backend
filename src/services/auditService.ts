import { prisma } from '../config/db.js';

/** Best-effort audit trail write into the AuditLog table. Never throws into the request path. */
export const writeAudit = async (action: string, userEmail: string, details: string): Promise<void> => {
  try {
    await prisma.auditLog.create({
      data: { action, userEmail, details, timestamp: new Date().toISOString() }
    });
  } catch (err: any) {
    console.warn('[AUDIT] Failed to write audit entry:', err?.message || err);
  }
};
