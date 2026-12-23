import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, makeClient, resetState, addUser, db } from './helpers/testApp.js';

let srv: Awaited<ReturnType<typeof startServer>>;
let call: ReturnType<typeof makeClient>;
before(async () => { srv = await startServer(); call = makeClient(srv.url); });
after(async () => { await srv.close(); });

let admin: any, writer: any, clientId: string;
beforeEach(async () => {
  resetState();
  admin = await addUser({ name: 'Ada Admin', email: 'admin@t.com', role: 'admin' });
  writer = await addUser({ name: 'Wendy Writer', email: 'w@t.com', role: 'writer' });
  clientId = (await db.client.create({ data: { name: 'Cli', email: 'cli@t.com', phone: '1', status: 'Active' } })).id;
});

const modalBody = (over: any = {}) => ({
  clientId, title: 'EB-2 NIW - Cli', priority: 'High', status: 'In Progress', petitionCategory: 'EB-2 NIW',
  fieldCategory: 'AI', assignedWriter: null, assignedReviewer: null, riskLevel: 'high', targetFilingDate: '2026-12-31',
  uscisServiceCenter: 'Nebraska (NSC)', premiumProcessing: false, notes: null, ...over
});

describe('POST /api/cases persists title, priority, status', () => {
  it('stores the NewCaseModal payload and returns it', async () => {
    const r = await call('POST', '/api/cases', { token: admin.token, body: modalBody() });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.title, 'EB-2 NIW - Cli');
    assert.equal(r.body.data.priority, 'High');
    assert.equal(r.body.data.status, 'In Progress');
    assert.equal(r.body.data.currentStage, 1);
    const stored = await db.case.findUnique({ where: { id: r.body.data.id } });
    assert.equal(stored.title, 'EB-2 NIW - Cli');
    assert.equal(stored.priority, 'High');
    assert.equal(stored.status, 'In Progress');
  });

  it('is case-insensitive for priority and trims values', async () => {
    const r = await call('POST', '/api/cases', { token: admin.token, body: modalBody({ priority: ' urgent ', status: '  On Hold ', title: '  Spaced title ' }) });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.priority, 'Urgent');
    assert.equal(r.body.data.status, 'On Hold');
    assert.equal(r.body.data.title, 'Spaced title');
  });

  it('legacy payloads without the fields still work and get defaults', async () => {
    const r = await call('POST', '/api/cases', { token: admin.token, body: { clientId, petitionCategory: 'EB-1A', fieldCategory: 'Physics' } });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.priority, 'Medium');
    assert.equal(r.body.data.status, 'Draft');
    assert.ok(!r.body.data.title);
  });

  it('treats blank or null priority/status as not provided', async () => {
    const r = await call('POST', '/api/cases', { token: admin.token, body: modalBody({ priority: '', status: null }) });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.priority, 'Medium');
    assert.equal(r.body.data.status, 'Draft');
  });

  it('rejects an invalid priority, an over-long status and a too-short title', async () => {
    for (const bad of [{ priority: 'Critical' }, { status: 'x'.repeat(51) }, { title: 'a' }, { priority: 5 }]) {
      const before = await db.case.count();
      const r = await call('POST', '/api/cases', { token: admin.token, body: modalBody(bad) });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(await db.case.count(), before);
    }
  });

  it('updates title/priority/status on the existing auto-initialized case instead of dropping them', async () => {
    await db.case.create({ data: { caseNumber: 'NIW-2026-900', clientId, petitionCategory: 'EB-2 NIW', fieldCategory: 'Not Specified', notes: 'Auto-initialized case for client' } });
    const r = await call('POST', '/api/cases', { token: admin.token, body: modalBody({ priority: 'Low' }) });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.title, 'EB-2 NIW - Cli');
    assert.equal(r.body.data.priority, 'Low');
    assert.equal(r.body.data.status, 'In Progress');
    assert.equal(await db.case.count(), 1);
  });

  it('keeps role and client checks: writers cannot create, unknown client is 404', async () => {
    assert.equal((await call('POST', '/api/cases', { token: writer.token, body: modalBody() })).status, 403);
    assert.equal((await call('POST', '/api/cases', { token: admin.token, body: modalBody({ clientId: 'nope' }) })).status, 404);
  });
});
