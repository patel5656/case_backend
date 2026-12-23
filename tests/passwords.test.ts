import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { startServer, makeClient, resetState, addUser, db } from './helpers/testApp.js';
import { generateOtp, clearOtpStore } from '../src/services/emailService.js';

let srv: Awaited<ReturnType<typeof startServer>>;
let call: ReturnType<typeof makeClient>;
before(async () => { srv = await startServer(); call = makeClient(srv.url); });
after(async () => { await srv.close(); });
beforeEach(() => resetState());

const login = (email: string, password: string) => call('POST', '/api/auth/login', { body: { email, password } });

describe('password change invalidates previously issued tokens', () => {
  it('OTP password reset kills every older token; the new login works', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    const old1 = (await login('real@firm.com', 'Correct-Horse-9')).body.token;
    const old2 = (await login('real@firm.com', 'Correct-Horse-9')).body.token;
    assert.equal((await call('GET', '/api/auth/me', { token: old1 })).status, 200);

    const code = generateOtp('real@firm.com')!;
    assert.equal((await call('POST', '/api/auth/reset-password', { body: { email: 'real@firm.com', otp: code, password: 'Brand-New-Pass-1' } })).status, 200);

    for (const t of [old1, old2]) {
      const r = await call('GET', '/api/auth/me', { token: t });
      assert.equal(r.status, 401);
      assert.match(r.body.error, /sign in again/i);
    }
    assert.equal((await call('POST', '/api/auth/refresh', { token: old1 })).status, 401); // cannot refresh a revoked token

    const fresh = (await login('real@firm.com', 'Brand-New-Pass-1')).body.token;
    assert.equal((await call('GET', '/api/auth/me', { token: fresh })).status, 200);
    assert.equal((await call('POST', '/api/auth/refresh', { token: fresh })).status, 200);
  });

  it('a token issued in the same second as the reset is still correctly separated', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    const before = (await login('real@firm.com', 'Correct-Horse-9')).body.token;
    const code = generateOtp('real@firm.com')!;
    await call('POST', '/api/auth/reset-password', { body: { email: 'real@firm.com', otp: code, password: 'Brand-New-Pass-1' } });
    const after = (await login('real@firm.com', 'Brand-New-Pass-1')).body.token; // same second as the reset
    assert.equal((await call('GET', '/api/auth/me', { token: before })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: after })).status, 200);
  });

  it('admin password change (PUT /api/users/:id) signs the target user out everywhere', async () => {
    const admin = await addUser({ name: 'Ada', email: 'ada@firm.com', role: 'admin' });
    const target = await addUser({ name: 'Tom', email: 'tom@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    const tomToken = (await login('tom@firm.com', 'Correct-Horse-9')).body.token;
    const r = await call('PUT', `/api/users/${target.user.id}`, { token: admin.token, body: { password: 'Admin-Set-Pass-5' } });
    assert.equal(r.status, 200);
    assert.equal((await call('GET', '/api/auth/me', { token: tomToken })).status, 401);
    assert.equal((await call('GET', '/api/auth/me', { token: admin.token })).status, 200); // admin's own session unaffected
    assert.equal((await login('tom@firm.com', 'Admin-Set-Pass-5')).status, 200);
  });

  it('editing a user WITHOUT a password change does not log them out', async () => {
    const admin = await addUser({ name: 'Ada', email: 'ada@firm.com', role: 'admin' });
    const target = await addUser({ name: 'Tom', email: 'tom@firm.com', role: 'writer', password: 'Correct-Horse-9' });
    const tomToken = (await login('tom@firm.com', 'Correct-Horse-9')).body.token;
    assert.equal((await call('PUT', `/api/users/${target.user.id}`, { token: admin.token, body: { name: 'Tom Renamed' } })).status, 200);
    assert.equal((await call('GET', '/api/auth/me', { token: tomToken })).status, 200);
  });

  it('client password change via the clients API signs that client out', async () => {
    const admin = await addUser({ name: 'Ada', email: 'ada@firm.com', role: 'admin' });
    await addUser({ name: 'Cli', email: 'cli@firm.com', role: 'client', password: 'Correct-Horse-9' });
    const client = await db.client.create({ data: { name: 'Cli', email: 'cli@firm.com', phone: '1', status: 'Active' } });
    const cliToken = (await login('cli@firm.com', 'Correct-Horse-9')).body.token;
    assert.equal((await call('PUT', `/api/clients/${client.id}`, { token: admin.token, body: { password: 'Admin-Reset-Pw-3' } })).status, 200);
    assert.equal((await call('GET', '/api/auth/me', { token: cliToken })).status, 401);
    assert.equal((await login('cli@firm.com', 'Admin-Reset-Pw-3')).status, 200);
  });

  it('existing sessions of users who never changed their password keep working (no forced logout on deploy)', async () => {
    const u = await addUser({ name: 'Old', email: 'old@firm.com', role: 'writer' });
    assert.equal((await call('GET', '/api/auth/me', { token: u.token })).status, 200);
    assert.equal(u.user.passwordChangedAt ?? null, null);
  });
});

describe('client accounts never get a predictable default password', () => {
  const newClient = (token: string, over: any = {}) =>
    call('POST', '/api/clients', { token, body: { name: 'Priya Patel', email: 'priya@client.com', ...over } });

  it('creating a client with no password: no default login, no credential in the response', async () => {
    const admin = await addUser({ name: 'Ada', email: 'ada@firm.com', role: 'admin' });
    const r = await newClient(admin.token);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.passwordSetupRequired, true);
    assert.match(r.body.message, /Forgot Password/);
    assert.doesNotMatch(JSON.stringify(r.body), /password123|"password"|hash|\$2[aby]\$/i);

    for (const pw of ['password123', '123456', 'admin123', 'Priya Patel', 'priya@client.com']) {
      assert.equal((await login('priya@client.com', pw)).status, 401, `default password ${pw} must not work`);
    }
    const stored = await db.user.findUnique({ where: { email: 'priya@client.com' } });
    assert.ok(stored && stored.password.startsWith('$2'));
    assert.equal(await bcrypt.compare('password123', stored!.password), false);
  });

  it('the client then sets their own password through the existing OTP flow', async () => {
    const admin = await addUser({ name: 'Ada', email: 'ada@firm.com', role: 'admin' });
    await newClient(admin.token);
    assert.equal((await call('POST', '/api/auth/forgot-password', { body: { email: 'priya@client.com' } })).status, 200);
    const code = generateOtp('priya@client.com');
    // forgot-password already issued a code (60s cooldown) so take it from a fresh store:
    clearOtpStore();
    const real = generateOtp('priya@client.com')!;
    assert.equal(code, null);
    const ok = await call('POST', '/api/auth/reset-password', { body: { email: 'priya@client.com', otp: real, password: 'My-Own-Secret-77' } });
    assert.equal(ok.status, 200);
    const l = await call('POST', '/api/auth/login', { body: { email: 'priya@client.com', password: 'My-Own-Secret-77', portalType: 'client' } });
    assert.equal(l.status, 200);
    assert.equal(l.body.user.role, 'client');
  });

  it('a manually supplied password still works exactly as before', async () => {
    const admin = await addUser({ name: 'Ada', email: 'ada@firm.com', role: 'admin' });
    const r = await newClient(admin.token, { password: 'Given-By-Admin-9' });
    assert.equal(r.status, 201);
    assert.equal(r.body.passwordSetupRequired, false);
    assert.equal('message' in r.body, false);
    assert.equal((await login('priya@client.com', 'Given-By-Admin-9')).status, 200);
  });

  it('a too-short supplied password is not silently replaced by a default', async () => {
    const admin = await addUser({ name: 'Ada', email: 'ada@firm.com', role: 'admin' });
    const r = await newClient(admin.token, { password: 'abc' });
    assert.equal(r.status, 201);
    assert.equal(r.body.passwordSetupRequired, true);
    assert.equal((await login('priya@client.com', 'abc')).status, 400); // fails login validation, never matches a hash
    assert.equal((await login('priya@client.com', 'password123')).status, 401);
  });

  it('a legacy client without a user record gets an unusable random password on update, not password123', async () => {
    const admin = await addUser({ name: 'Ada', email: 'ada@firm.com', role: 'admin' });
    const c = await db.client.create({ data: { name: 'Legacy', email: 'legacy@client.com', phone: '1', status: 'Active' } });
    assert.equal((await call('PUT', `/api/clients/${c.id}`, { token: admin.token, body: { name: 'Legacy Renamed' } })).status, 200);
    assert.equal((await login('legacy@client.com', 'password123')).status, 401);
  });

  it('OTP codes are not written to the server log unless DEV_LOG_OTP=true is set explicitly', async () => {
    await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer' });
    const logs: string[] = [];
    const orig = console.warn;
    console.warn = (...a: any[]) => { logs.push(a.join(' ')); };
    try {
      await call('POST', '/api/auth/forgot-password', { body: { email: 'real@firm.com' } });
      assert.equal(logs.some(l => /\b\d{6}\b/.test(l)), false);
      clearOtpStore(); resetState();
      await addUser({ name: 'Real', email: 'real@firm.com', role: 'writer' });
      process.env.DEV_LOG_OTP = 'true';
      await call('POST', '/api/auth/forgot-password', { body: { email: 'real@firm.com' } });
      assert.equal(logs.some(l => /\b\d{6}\b/.test(l)), true);
    } finally { console.warn = orig; delete process.env.DEV_LOG_OTP; }
  });
});
