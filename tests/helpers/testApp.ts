import bcrypt from 'bcryptjs';
import type { AddressInfo } from 'net';
import { db } from './env.js';
import { createApp } from '../../src/appFactory.js';
import { signToken } from '../../src/middleware/authMiddleware.js';
import { clearAllAuthLimiters } from '../../src/middleware/rateLimit.js';
import { clearOtpStore } from '../../src/services/emailService.js';

export { db };

export const startServer = async () => {
  const app = createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise<void>(r => server.close(() => r())) };
};

export const resetState = () => {
  db.reset();
  clearAllAuthLimiters();
  clearOtpStore();
};

export interface Res { status: number; body: any }

export const makeClient = (url: string) =>
  async (method: string, path: string, opts: { token?: string; body?: any; headers?: Record<string, string> } = {}): Promise<Res> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const r = await fetch(url + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
    let body: any = null;
    try { body = await r.json(); } catch { /* no body */ }
    return { status: r.status, body };
  };

export const addUser = async (o: { name: string; email: string; role: string; password?: string; status?: string }) => {
  const u = await db.user.create({
    data: { name: o.name, email: o.email, role: o.role, status: o.status || 'Active', password: await bcrypt.hash(o.password || 'S3cure-Passw0rd!', 4) }
  });
  return { user: u, token: signToken({ id: u.id, email: u.email, role: u.role }) };
};

export const addClientWithCase = async (o: { email: string; caseNumber: string; writer?: string | null; reviewer?: string | null; stage?: number; notes?: string | null }) => {
  const client = await db.client.create({ data: { name: 'Client ' + o.email, email: o.email, phone: '1', status: 'Active' } });
  const kase = await db.case.create({
    data: {
      caseNumber: o.caseNumber, clientId: client.id, petitionCategory: 'EB-2 NIW', fieldCategory: 'AI',
      currentStage: o.stage ?? 1, assignedWriter: o.writer ?? null, assignedReviewer: o.reviewer ?? null,
      notes: o.notes ?? null
    }
  });
  return { client, kase };
};
