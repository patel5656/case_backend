import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, makeClient, resetState, addUser, addClientWithCase, db } from './helpers/testApp.js';
import { parseNotes, applyNotesUpdate, sanitizeIncomingStaffNotes } from '../src/services/notesService.js';

let srv: Awaited<ReturnType<typeof startServer>>;
let call: ReturnType<typeof makeClient>;
before(async () => { srv = await startServer(); call = makeClient(srv.url); });
after(async () => { await srv.close(); });

const GROUPS = [{ stage: 1, tasks: [{ id: 't1', done: true }] }];

describe('notesService (pure)', () => {
  it('reads every legacy shape without losing data', () => {
    assert.deepEqual(parseNotes(null), { staffNotes: '', workflowTasks: null, extra: {} });
    assert.equal(parseNotes('Plain staff note').staffNotes, 'Plain staff note');
    assert.equal(parseNotes('[Created By: a@b.com]').staffNotes, '[Created By: a@b.com]');
    assert.equal(parseNotes('12345').staffNotes, '12345');
    const legacy = parseNotes(JSON.stringify({ workflowTasks: GROUPS, lastUpdated: 'x' }));
    assert.deepEqual(legacy.workflowTasks, GROUPS);
    assert.equal(legacy.staffNotes, '');
    const withRaw = parseNotes(JSON.stringify({ workflowTasks: GROUPS, rawNotes: 'Old note', custom: 1 }));
    assert.equal(withRaw.staffNotes, 'Old note');
    assert.deepEqual(withRaw.extra, { custom: 1 });
  });
  it('each writer only changes its own key', () => {
    const start = JSON.stringify({ workflowTasks: GROUPS, rawNotes: 'Old note' });
    const a = applyNotesUpdate(start, { staffNotes: 'New note' });
    assert.deepEqual(parseNotes(a).workflowTasks, GROUPS);
    assert.equal(parseNotes(a).staffNotes, 'New note');
    const b = applyNotesUpdate(a, { workflowTasks: [] });
    assert.equal(parseNotes(b).staffNotes, 'New note');
    assert.deepEqual(parseNotes(b).workflowTasks, []);
  });
  it('plain-text notes stay plain text until workflow data is added', () => {
    assert.equal(applyNotesUpdate(null, { staffNotes: 'hello' }), 'hello');
    assert.equal(applyNotesUpdate('hello', { staffNotes: 'bye' }), 'bye');
  });
  it('unwraps a whole JSON blob that an old client posted back as "notes"', () => {
    assert.equal(sanitizeIncomingStaffNotes(JSON.stringify({ workflowTasks: GROUPS, rawNotes: 'keep me' })), 'keep me');
    assert.equal(sanitizeIncomingStaffNotes(JSON.stringify({ workflowTasks: GROUPS })), '');
    assert.equal(sanitizeIncomingStaffNotes('{not json'), '{not json');
    assert.equal(sanitizeIncomingStaffNotes('Normal text'), 'Normal text');
  });
});

describe('Case.notes collision is fixed end-to-end', () => {
  let admin: any, writer: any, client: any, kase: any;
  beforeEach(async () => {
    resetState();
    admin = await addUser({ name: 'Ada Admin', email: 'admin@t.com', role: 'admin' });
    writer = await addUser({ name: 'Wendy Writer', email: 'w@t.com', role: 'writer' });
    client = await addUser({ name: 'Cli Ent', email: 'c@t.com', role: 'client' });
    ({ kase } = await addClientWithCase({ email: 'c@t.com', caseNumber: 'NIW-2026-001', writer: 'Wendy Writer', reviewer: 'Rita Reviewer' }));
  });
  const raw = async () => (await db.case.findUnique({ where: { id: kase.id } }))!.notes as string | null;

  it('saving staff notes keeps the workflow checklist; saving the checklist keeps staff notes', async () => {
    assert.equal((await call('PUT', `/api/cases/${kase.id}/workflow-tasks`, { token: writer.token, body: { workflowTasks: GROUPS } })).status, 200);
    assert.equal((await call('PATCH', `/api/cases/${kase.id}`, { token: writer.token, body: { notes: 'Call client Monday.' } })).status, 200);

    let got = (await call('GET', `/api/cases/${kase.id}`, { token: writer.token })).body.data;
    assert.equal(got.notes, 'Call client Monday.');
    assert.deepEqual(got.workflowTasks, GROUPS);

    const groups2 = [{ stage: 1, tasks: [{ id: 't1', done: false }] }];
    await call('PUT', `/api/cases/${kase.id}/workflow-tasks`, { token: writer.token, body: { workflowTasks: groups2 } });
    got = (await call('GET', `/api/cases/${kase.id}`, { token: writer.token })).body.data;
    assert.equal(got.notes, 'Call client Monday.');
    assert.deepEqual(got.workflowTasks, groups2);
  });

  it('pre-existing legacy data is preserved and read correctly (no migration needed)', async () => {
    await db.case.update({ where: { id: kase.id }, data: { notes: JSON.stringify({ workflowTasks: GROUPS, rawNotes: 'Legacy note', lastUpdated: 'x' }) } });
    const got = (await call('GET', `/api/cases/${kase.id}`, { token: admin.token })).body.data;
    assert.equal(got.notes, 'Legacy note');
    assert.deepEqual(got.workflowTasks, GROUPS);
    await call('PATCH', `/api/cases/${kase.id}`, { token: admin.token, body: { notes: 'Edited' } });
    assert.deepEqual(parseNotes(await raw()).workflowTasks, GROUPS);
  });

  it('a legacy JSON blob posted back as notes does not nest or resurrect stale data', async () => {
    await call('PUT', `/api/cases/${kase.id}/workflow-tasks`, { token: writer.token, body: { workflowTasks: GROUPS } });
    const stale = JSON.stringify({ workflowTasks: [{ stage: 9 }], rawNotes: 'text' });
    await call('PATCH', `/api/cases/${kase.id}`, { token: writer.token, body: { notes: stale } });
    const p = parseNotes(await raw());
    assert.equal(p.staffNotes, 'text');
    assert.deepEqual(p.workflowTasks, GROUPS);
  });

  it('clients never receive staff notes but still get their workflow checklist', async () => {
    await call('PATCH', `/api/cases/${kase.id}`, { token: admin.token, body: { notes: 'INTERNAL: weak prong 2' } });
    await call('PUT', `/api/cases/${kase.id}/workflow-tasks`, { token: admin.token, body: { workflowTasks: GROUPS } });
    const mine = (await call('GET', '/api/cases/my-case', { token: client.token })).body.data;
    assert.equal(mine.notes, null);
    assert.doesNotMatch(JSON.stringify(mine), /weak prong 2/);
    assert.deepEqual(mine.workflowTasks, GROUPS);
    const byId = (await call('GET', `/api/cases/${kase.id}`, { token: client.token })).body.data;
    assert.equal(byId.notes, null);
  });

  it('a client can tick their checklist but cannot move the stage or write staff notes', async () => {
    const r = await call('PUT', `/api/cases/${kase.id}/workflow-tasks`, { token: client.token, body: { workflowTasks: GROUPS, currentStage: 6 } });
    assert.equal(r.status, 200);
    assert.equal((await db.case.findUnique({ where: { id: kase.id } }))!.currentStage, 1);
    assert.equal((await call('PATCH', `/api/cases/${kase.id}`, { token: client.token, body: { notes: 'x' } })).status, 403);
  });

  it('audit history is written to AuditLog, not into the notes column', async () => {
    await call('PATCH', `/api/cases/${kase.id}`, { token: writer.token, body: { notes: 'A note' } });
    await new Promise(r => setTimeout(r, 20));
    const audits = await db.auditLog.findMany({ where: { action: 'CASE_NOTES_UPDATED' } });
    assert.equal(audits.length, 1);
    assert.doesNotMatch(String(await raw()), /CASE_NOTES_UPDATED|audit/i);
  });

  it('unassigned staff cannot read or write another writer\'s case', async () => {
    const other = await addUser({ name: 'Otto Other', email: 'o@t.com', role: 'writer' });
    assert.equal((await call('GET', `/api/cases/${kase.id}`, { token: other.token })).status, 403);
    assert.equal((await call('PATCH', `/api/cases/${kase.id}`, { token: other.token, body: { notes: 'x' } })).status, 403);
    assert.equal((await call('PUT', `/api/cases/${kase.id}/workflow-tasks`, { token: other.token, body: { workflowTasks: [] } })).status, 403);
    assert.equal((await call('GET', '/api/cases', { token: other.token })).body.data.length, 0);
    assert.equal((await call('GET', '/api/cases', { token: writer.token })).body.data.length, 1);
  });

  it('writers cannot reassign a case; admins can', async () => {
    assert.equal((await call('PATCH', `/api/cases/${kase.id}`, { token: writer.token, body: { assignedReviewer: 'Someone Else' } })).status, 403);
    assert.equal((await call('PATCH', `/api/cases/${kase.id}`, { token: admin.token, body: { assignedReviewer: 'Someone Else' } })).status, 200);
  });

  it('a concurrent change between read and write is retried, not silently lost', async () => {
    // Simulate another session writing once, right after the first read.
    const original = db.case.findUnique.bind(db.case);
    let sneaked = false;
    (db.case as any).findUnique = async (args: any) => {
      const res = await original(args);
      if (!sneaked && res && !args.include) {
        sneaked = true;
        await db.case.update({ where: { id: kase.id }, data: { notes: JSON.stringify({ workflowTasks: GROUPS, staffNotes: 'from other session' }) } });
      }
      return res;
    };
    try {
      const r = await call('PATCH', `/api/cases/${kase.id}`, { token: writer.token, body: { notes: 'mine' } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    } finally { (db.case as any).findUnique = original; }
    const p = parseNotes(await raw());
    assert.equal(p.staffNotes, 'mine');
    assert.deepEqual(p.workflowTasks, GROUPS); // the other session's workflow data survived
  });
});
