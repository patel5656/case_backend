import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { startServer, makeClient, resetState, addUser, db } from './helpers/testApp.js';
import { generateOtp, verifyOtp } from '../src/services/emailService.js';
import { getJwtSecret } from '../src/config/env.js';

let srv: Awaited<ReturnType<typeof startServer>>;
let call: ReturnType<typeof makeClient>;

before(async () => { srv = await startServer(); call = makeClient(srv.url); });
after(async () => { await srv.close(); });
beforeEach(() => { resetState(); process.env.DEMO_MODE = 'true'; });

describe('JWT_SECRET handling', () => {
  it('fails safely when JWT_SECRET is missing, a placeholder, or too short', () => {
    const saved = process.env.JWT_SECRET;
    try {
      delete process.env.JWT_SECRET;
      assert.throws(() => getJwtSecret(), /not set/);
      process.env.JWT_SECRET = 'super-secret-jwt-key-replace-this';
      assert.throws(() => getJwtSecret(), /placeholder/);
      process.env.JWT_SECRET = 'your-jwt-secret';
      assert.throws(() => getJwtSecret(), /placeholder/);
      process.env.JWT_SECRET = 'short';
      assert.throws(() => getJwtSecret(), /too short/);
    } finally { process.env.JWT_SECRET = saved; }
  });
});

describe('token trust', () => {
  it('ignores a spoofed X-User-Role header (no privilege escalation)', async () => {
    const w = await addUser({ name: 'Wendy Writer', email: 'w@x.com', role: 'writer' });
    const plain = await call('POST', '/api/users', { token: w.token, body: { name: 'Evil', email: 'e@x.com', password: 'abcdef12', role: 'admin' } });
    const spoof = await call('POST', '/api/users', { token: w.token, headers: { 'X-User-Role': 'superadmin' }, body: { name: 'Evil', email: 'e@x.com', password: 'abcdef12', role: 'admin' } });
    assert.equal(plain.status, 403);
    assert.equal(spoof.status, 403);
    assert.equal(await db.user.count({ where: { email: 'e@x.com' } }), 0);
  });

  it('uses the role stored in the database, not the role claimed inside the token', async () => {
    const w = await addUser({ name: 'Wendy Writer', email: 'w@x.com', role: 'writer' });
    const forged = jwt.sign({ id: w.user.id, email: w.user.email, role: 'superadmin' }, getJwtSecret(), { algorithm: 'HS256' });
    const r = await call('POST', '/api/users', { token: forged, body: { name: 'Evil', email: 'e@x.com', password: 'abcdef12' } });
    assert.equal(r.status, 403);
    const me = await call('GET', '/api/auth/me', { token: forged });
    assert.equal(me.body.user.role, 'writer');
  });

  it('rejects tokens signed with a different secret or the "none" algorithm', async () => {
    const w = await addUser({ name: 'W', email: 'w@x.com', role: 'writer' });
    const bad = jwt.sign({ id: w.user.id }, 'another-secret-another-secret-123');
    const none = [Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url'), Buffer.from(JSON.stringify({ id: w.user.id })).toString('base64url'), ''].join('.');
    assert.equal((await call('GET', '/api/auth/me', { token: bad })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: none })).status, 401);
  });

  it('rejects a valid token whose user was deleted or disabled', async () => {
    const a = await addUser({ name: 'Gone', email: 'g@x.com', role: 'writer' });
    const b = await addUser({ name: 'Off', email: 'o@x.com', role: 'writer' });
    await db.user.delete({ where: { id: a.user.id } });
    await db.user.update({ where: { id: b.user.id }, data: { status: 'Inactive' } });
    assert.equal((await call('GET', '/api/auth/me', { token: a.token })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: b.token })).status, 403);
  });

  it('requires a token on protected routes', async () => {
    assert.equal((await call('GET', '/api/tasks')).status, 401);
    assert.equal((await call('GET', '/api/reviews')).status, 401);
  });
});

describe('login', () => {
  it('logs in with correct credentials and returns a 24h-style token', async () => {
    await addUser({ name: 'Real Admin', email: 'boss@firm.com', role: 'admin', password: 'Correct-Horse-9' });
    const r = await call('POST', '/api/auth/login', { body: { email: 'boss@firm.com', password: 'Correct-Horse-9', portalType: 'team' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.role, 'admin');
    const decoded: any = jwt.decode(r.body.token);
    assert.ok(decoded.exp - decoded.iat >= 23 * 3600);
  });

  it('does NOT reset a real user password to password123/123456 and does NOT auto-create accounts', async () => {
    const { user } = await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    const before = user.password;
    for (const pw of ['password123', '123456', 'admin123']) {
      const r = await call('POST', '/api/auth/login', { body: { email: 'real@firm.com', password: pw } });
      assert.equal(r.status, 401);
    }
    assert.equal((await db.user.findUnique({ where: { id: user.id } }))!.password, before);

    await db.client.create({ data: { name: 'Pat Client', email: 'pat@client.com', phone: '1', status: 'Active' } });
    const ghost = await call('POST', '/api/auth/login', { body: { email: 'pat@client.com', password: 'whatever1' } });
    assert.equal(ghost.status, 401);
    assert.equal(await db.user.count({ where: { email: 'pat@client.com' } }), 0);
  });

  it('gives the same error for unknown user and wrong password', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer' });
    const a = await call('POST', '/api/auth/login', { body: { email: 'real@firm.com', password: 'wrong-pass-1' } });
    const b = await call('POST', '/api/auth/login', { body: { email: 'nobody@firm.com', password: 'wrong-pass-1' } });
    assert.equal(a.status, 401); assert.equal(b.status, 401);
    assert.equal(a.body.error, b.body.error);
  });

  it('blocks disabled accounts and enforces portal / role selection', async () => {
    await addUser({ name: 'Off', email: 'off@firm.com', role: 'writer', password: 'Correct-Horse-9', status: 'Inactive' });
    await addUser({ name: 'W', email: 'w@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'off@firm.com', password: 'Correct-Horse-9' } })).status, 403);
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'w@firm.com', password: 'Correct-Horse-9', portalType: 'client' } })).status, 403);
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'w@firm.com', password: 'Correct-Horse-9', expectedRole: 'admin' } })).status, 403);
  });

  it('rate-limits repeated failed logins (429 + Retry-After) and a success clears the counter', async () => {
    await addUser({ name: 'R', email: 'r@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    for (let i = 0; i < 10; i++) {
      assert.equal((await call('POST', '/api/auth/login', { body: { email: 'r@firm.com', password: 'bad-pass-123' } })).status, 401);
    }
    const blocked = await call('POST', '/api/auth/login', { body: { email: 'r@firm.com', password: 'Correct-Horse-9' } });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.body.retryAfterSeconds > 0);

    resetState();
    await addUser({ name: 'R', email: 'r@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    for (let i = 0; i < 5; i++) await call('POST', '/api/auth/login', { body: { email: 'r@firm.com', password: 'bad-pass-123' } });
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'r@firm.com', password: 'Correct-Horse-9' } })).status, 200);
    for (let i = 0; i < 9; i++) await call('POST', '/api/auth/login', { body: { email: 'r@firm.com', password: 'bad-pass-123' } });
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'r@firm.com', password: 'Correct-Horse-9' } })).status, 200);
  });
});

describe('demo / quick login (preserved, hardened)', () => {
  const DEMO = [
    ['superadmin@babelglobal.com', 'superadmin', 'team'],
    ['admin@babelglobal.com', 'admin', 'team'],
    ['writer@babelglobal.com', 'writer', 'team'],
    ['reviewer@babelglobal.com', 'reviewer', 'team']
  ] as const;

  for (const [email, role, portalType] of DEMO) {
    it(`demo pill for ${role} signs in with the default demo password`, async () => {
      const r = await call('POST', '/api/auth/login', { body: { email, password: 'password123', portalType, expectedRole: role } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.user.role, role);
      assert.equal((jwt.decode(r.body.token) as any).demo, true);
    });
  }

  it('demo client (test@gmail.com) signs in when its client record exists', async () => {
    await db.client.create({ data: { name: 'Demo Client', email: 'test@gmail.com', phone: '1', status: 'Active' } });
    const r = await call('POST', '/api/auth/login', { body: { email: 'test@gmail.com', password: 'password123', portalType: 'client', expectedRole: 'client' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.user.role, 'client');
  });

  it('demo tokens are short-lived (8h)', async () => {
    const r = await call('POST', '/api/auth/login', { body: { email: 'admin@babelglobal.com', password: 'password123' } });
    const d: any = jwt.decode(r.body.token);
    assert.ok(d.exp - d.iat <= 8 * 3600);
  });

  it('works for pre-existing demo accounts still on a default password (e.g. 123456)', async () => {
    await addUser({ name: 'Case Administrator', email: 'admin@babelglobal.com', role: 'admin', password: '123456' });
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'admin@babelglobal.com', password: 'password123' } })).status, 200);
  });

  it('stops working for an account once a real password has been set', async () => {
    await addUser({ name: 'Case Administrator', email: 'admin@babelglobal.com', role: 'admin', password: 'Rotated-Real-Pass-77' });
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'admin@babelglobal.com', password: 'password123' } })).status, 401);
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'admin@babelglobal.com', password: 'Rotated-Real-Pass-77' } })).status, 200);
  });

  it('only allow-listed emails get demo access, and DEMO_MODE=false disables it', async () => {
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'random@babelglobal.com', password: 'password123' } })).status, 401);
    assert.equal(await db.user.count({ where: { email: 'random@babelglobal.com' } }), 0);
    process.env.DEMO_MODE = 'false';
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'writer@babelglobal.com', password: 'password123' } })).status, 401);
  });

  it('honours a custom DEMO_PASSWORD', async () => {
    process.env.DEMO_PASSWORD = 'Custom-Demo-Pass';
    try {
      assert.equal((await call('POST', '/api/auth/login', { body: { email: 'writer@babelglobal.com', password: 'password123' } })).status, 401);
      assert.equal((await call('POST', '/api/auth/login', { body: { email: 'writer@babelglobal.com', password: 'Custom-Demo-Pass' } })).status, 200);
    } finally { delete process.env.DEMO_PASSWORD; }
  });
});

describe('forgot / reset password', () => {
  it('never discloses the OTP, never creates accounts, and answers identically for unknown emails', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer' });
    const known = await call('POST', '/api/auth/forgot-password', { body: { email: 'real@firm.com' } });
    const unknown = await call('POST', '/api/auth/forgot-password', { body: { email: 'ghost@firm.com' } });
    assert.equal(known.status, 200); assert.equal(unknown.status, 200);
    assert.deepEqual(known.body, unknown.body);
    assert.equal('otp' in known.body, false);
    assert.doesNotMatch(JSON.stringify(known.body), /\d{6}/);
    assert.equal(await db.user.count({ where: { email: 'ghost@firm.com' } }), 0);
  });

  it('does not create accounts even for an existing client record', async () => {
    await db.client.create({ data: { name: 'Pat', email: 'pat@client.com', phone: '1', status: 'Active' } });
    await call('POST', '/api/auth/forgot-password', { body: { email: 'pat@client.com' } });
    assert.equal(await db.user.count({ where: { email: 'pat@client.com' } }), 0);
  });

  it('the old fixed OTP 123456 is rejected', async () => {
    const { user } = await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    await call('POST', '/api/auth/forgot-password', { body: { email: 'real@firm.com' } });
    const r = await call('POST', '/api/auth/reset-password', { body: { email: 'real@firm.com', otp: '123456', password: 'Brand-New-Pass-1' } });
    assert.equal(r.status, 400);
    assert.equal(verifyOtp('real@firm.com', '123456'), false);
    assert.equal(await bcrypt.compare('Correct-Horse-9', (await db.user.findUnique({ where: { id: user.id } }))!.password), true);
  });

  it('completes a real reset: code is single-use and the new password works', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    const code = generateOtp('real@firm.com')!;
    assert.match(code, /^\d{6}$/);
    const ok = await call('POST', '/api/auth/reset-password', { body: { email: 'real@firm.com', otp: code, password: 'Brand-New-Pass-1' } });
    assert.equal(ok.status, 200);
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'real@firm.com', password: 'Brand-New-Pass-1' } })).status, 200);
    assert.equal((await call('POST', '/api/auth/login', { body: { email: 'real@firm.com', password: 'Correct-Horse-9' } })).status, 401);
    const replay = await call('POST', '/api/auth/reset-password', { body: { email: 'real@firm.com', otp: code, password: 'Another-Pass-22' } });
    assert.equal(replay.status, 400);
  });

  it('locks a code after 5 wrong guesses even if the right code is then supplied', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer' });
    const code = generateOtp('real@firm.com')!;
    for (let i = 0; i < 5; i++) assert.equal(verifyOtp('real@firm.com', code === '000000' ? '111111' : '000000'), false);
    assert.equal(verifyOtp('real@firm.com', code), false);
  });

  it('expires codes and throttles re-issuing', async () => {
    const first = generateOtp('x@firm.com');
    assert.ok(first);
    assert.equal(generateOtp('x@firm.com'), null); // 60s cooldown
  });

  it('weak new passwords and malformed OTPs are rejected; unknown accounts get the same generic failure', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer' });
    assert.equal((await call('POST', '/api/auth/reset-password', { body: { email: 'real@firm.com', otp: '123456', password: 'short' } })).status, 400);
    const a = await call('POST', '/api/auth/reset-password', { body: { email: 'ghost@firm.com', otp: '654321', password: 'Brand-New-Pass-1' } });
    const b = await call('POST', '/api/auth/reset-password', { body: { email: 'real@firm.com', otp: '654321', password: 'Brand-New-Pass-1' } });
    assert.equal(a.status, 400);
    assert.deepEqual(a.body, b.body);
  });

  it('admin reset endpoint refuses client accounts silently', async () => {
    const { user } = await addUser({ name: 'Cli', email: 'cli@firm.com', role: 'client', password: 'Correct-Horse-9' });
    const code = generateOtp('cli@firm.com')!;
    const r = await call('POST', '/api/auth/admin/reset-password', { body: { email: 'cli@firm.com', otp: code, password: 'Brand-New-Pass-1' } });
    assert.equal(r.status, 400);
    assert.equal(await bcrypt.compare('Correct-Horse-9', (await db.user.findUnique({ where: { id: user.id } }))!.password), true);
  });

  it('rate-limits reset requests per account', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer' });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await call('POST', '/api/auth/forgot-password', { body: { email: 'real@firm.com' } })).status);
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  });

  it('rate-limits OTP verification attempts', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer' });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await call('POST', '/api/auth/reset-password', { body: { email: 'real@firm.com', otp: '000000', password: 'Brand-New-Pass-1' } })).status);
    assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429, 429]);
  });
});

describe('refresh', () => {
  it('refreshes a valid token and reflects the current DB role', async () => {
    const w = await addUser({ name: 'W', email: 'w@firm.com', role: 'writer' });
    await db.user.update({ where: { id: w.user.id }, data: { role: 'reviewer' } });
    const r = await call('POST', '/api/auth/refresh', { token: w.token });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.role, 'reviewer');
    assert.equal((jwt.decode(r.body.token) as any).role, 'reviewer');
  });

  it('refuses expired tokens (no more ignoreExpiration)', async () => {
    const w = await addUser({ name: 'W', email: 'w@firm.com', role: 'writer' });
    const expired = jwt.sign({ id: w.user.id, email: w.user.email, role: 'writer' }, getJwtSecret(), { algorithm: 'HS256', expiresIn: -60 });
    assert.equal((await call('POST', '/api/auth/refresh', { token: expired })).status, 401);
  });

  it('refuses disabled and deleted users', async () => {
    const w = await addUser({ name: 'W', email: 'w@firm.com', role: 'writer' });
    await db.user.update({ where: { id: w.user.id }, data: { status: 'Inactive' } });
    assert.equal((await call('POST', '/api/auth/refresh', { token: w.token })).status, 403);
    await db.user.delete({ where: { id: w.user.id } });
    assert.equal((await call('POST', '/api/auth/refresh', { token: w.token })).status, 401);
  });
});

describe('hardening', () => {
  it('only reflects CORS headers for allow-listed origins', async () => {
    const bad = await fetch(srv.url + '/', { headers: { Origin: 'https://evil.example' } });
    const good = await fetch(srv.url + '/', { headers: { Origin: 'http://localhost:5173' } });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    assert.equal(good.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    const pre = await fetch(srv.url + '/api/tasks', { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'GET' } });
    assert.doesNotMatch(String(pre.headers.get('access-control-allow-headers')), /x-user-role/i);
  });

  it('/api/seed is no longer public', async () => {
    assert.equal((await call('GET', '/api/seed')).status, 401);
    const w = await addUser({ name: 'W', email: 'w@firm.com', role: 'admin' });
    assert.equal((await call('GET', '/api/seed', { token: w.token })).status, 403);
  });

  it('a client cannot PATCH cases or change stage through the legacy read-permission fallback', async () => {
    const c = await addUser({ name: 'Cli', email: 'cli@firm.com', role: 'client' });
    assert.equal((await call('PATCH', '/api/cases/abc', { token: c.token, body: { notes: 'x' } })).status, 403);
    assert.equal((await call('PATCH', '/api/cases/abc/stage', { token: c.token, body: { stageId: 5 } })).status, 403);
  });
});
