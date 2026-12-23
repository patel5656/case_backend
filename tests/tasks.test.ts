import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, makeClient, resetState, addUser, addClientWithCase, db } from './helpers/testApp.js';

let srv: Awaited<ReturnType<typeof startServer>>;
let call: ReturnType<typeof makeClient>;
before(async () => { srv = await startServer(); call = makeClient(srv.url); });
after(async () => { await srv.close(); });

let admin: any, writer: any, otherWriter: any, reviewer: any, client: any, otherClient: any, kase: any, otherCase: any;

beforeEach(async () => {
  resetState();
  admin = await addUser({ name: 'Ada Admin', email: 'admin@t.com', role: 'admin' });
  writer = await addUser({ name: 'Wendy Writer', email: 'w@t.com', role: 'writer' });
  otherWriter = await addUser({ name: 'Otto Other', email: 'o@t.com', role: 'writer' });
  reviewer = await addUser({ name: 'Rita Reviewer', email: 'r@t.com', role: 'reviewer' });
  client = await addUser({ name: 'Cli Ent', email: 'c@t.com', role: 'client' });
  otherClient = await addUser({ name: 'Zed Ent', email: 'z@t.com', role: 'client' });
  ({ kase } = await addClientWithCase({ email: 'c@t.com', caseNumber: 'NIW-2026-001', writer: 'Wendy Writer', reviewer: 'Rita Reviewer' }));
  ({ kase: otherCase } = await addClientWithCase({ email: 'z@t.com', caseNumber: 'NIW-2026-002', writer: 'Otto Other', reviewer: 'Rita Reviewer' }));
});

const body = (over: any = {}) => ({
  caseId: kase.id, title: 'Collect transcripts', assignedRole: 'writer', assignedToName: 'Wendy Writer',
  stageId: 2, dueDate: '2026-12-30', priority: 'high', ...over
});

describe('GET /api/tasks is read-only', () => {
  it('never creates demo tasks, even with cases present and an empty task table', async () => {
    const before = await db.task.count();
    for (const t of [admin, writer, reviewer, client]) {
      const r = await call('GET', '/api/tasks', { token: t.token });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.data, []);
    }
    assert.equal(await db.task.count(), before);
    assert.equal(before, 0);
  });
});

describe('create', () => {
  it('rejects an unknown caseId with a validation error and does not attach to another case', async () => {
    const r = await call('POST', '/api/tasks', { token: admin.token, body: body({ caseId: 'does-not-exist' }) });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'Validation Failed');
    assert.equal(r.body.details[0].field, 'caseId');
    assert.equal(await db.task.count(), 0);
  });

  it('enforces the 7-stage limit', async () => {
    for (const stageId of [0, 8, 14]) {
      assert.equal((await call('POST', '/api/tasks', { token: admin.token, body: body({ stageId }) })).status, 400);
    }
    for (const stageId of [1, 7]) {
      assert.equal((await call('POST', '/api/tasks', { token: admin.token, body: body({ stageId }) })).status, 201);
    }
  });

  it('persists description, status, assignee and the case relationship', async () => {
    const r = await call('POST', '/api/tasks', { token: admin.token, body: body({
      description: 'Request official transcripts', assignedToId: writer.user.id, assignedRole: undefined, assignedToName: undefined, status: 'In Progress'
    }) });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const row = await db.task.findUnique({ where: { id: r.body.data.id } });
    assert.equal(row!.caseId, kase.id);
    assert.equal(row!.description, 'Request official transcripts');
    assert.equal(row!.status, 'In Progress');
    assert.equal(row!.completed, false);
    assert.equal(row!.assignedToId, writer.user.id);
    assert.equal(row!.assignedToName, 'Wendy Writer');
    assert.equal(row!.assignedRole, 'writer');
    assert.equal(row!.createdById, admin.user.id);
  });

  it('accepts the legacy payload (name + role, no new fields) and a case number', async () => {
    const r = await call('POST', '/api/tasks', { token: admin.token, body: body({ caseId: 'NIW-2026-001' }) });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.caseId, kase.id);
    assert.equal(r.body.data.status, 'Pending');
  });

  it('rejects an unknown or inactive assigneeId', async () => {
    const off = await addUser({ name: 'Off Duty', email: 'off@t.com', role: 'writer', status: 'Inactive' });
    for (const id of ['nope', off.user.id]) {
      const r = await call('POST', '/api/tasks', { token: admin.token, body: body({ assignedToId: id }) });
      assert.equal(r.status, 400);
      assert.equal(r.body.details[0].field, 'assignedToId');
    }
  });

  it('only admins or staff assigned to the case may create tasks', async () => {
    assert.equal((await call('POST', '/api/tasks', { token: writer.token, body: body() })).status, 201);
    assert.equal((await call('POST', '/api/tasks', { token: reviewer.token, body: body() })).status, 201);
    assert.equal((await call('POST', '/api/tasks', { token: otherWriter.token, body: body() })).status, 403);
    assert.equal((await call('POST', '/api/tasks', { token: client.token, body: body() })).status, 403);
  });
});

describe('list scoping', () => {
  beforeEach(async () => {
    await db.task.create({ data: { caseId: kase.id, title: 'Staff task A', assignedRole: 'writer', assignedToName: 'Wendy Writer', stageId: 1, dueDate: '2026-12-30', priority: 'low' } });
    await db.task.create({ data: { caseId: kase.id, title: 'Client task A', assignedRole: 'client', assignedToName: 'Cli Ent', stageId: 1, dueDate: '2026-12-30', priority: 'low' } });
    await db.task.create({ data: { caseId: otherCase.id, title: 'Other case task', assignedRole: 'writer', assignedToName: 'Otto Other', stageId: 1, dueDate: '2026-12-30', priority: 'low' } });
  });
  const titles = (r: any) => r.body.data.map((t: any) => t.title).sort();

  it('admin sees everything', async () => {
    assert.equal((await call('GET', '/api/tasks', { token: admin.token })).body.data.length, 3);
  });
  it('writer sees only tasks on cases they are assigned to', async () => {
    assert.deepEqual(titles(await call('GET', '/api/tasks', { token: writer.token })), ['Client task A', 'Staff task A']);
    assert.deepEqual(titles(await call('GET', '/api/tasks', { token: otherWriter.token })), ['Other case task']);
  });
  it('reviewer sees tasks on their assigned cases', async () => {
    assert.equal((await call('GET', '/api/tasks', { token: reviewer.token })).body.data.length, 3);
  });
  it('client sees only client-role tasks on their own case', async () => {
    assert.deepEqual(titles(await call('GET', '/api/tasks', { token: client.token })), ['Client task A']);
    assert.deepEqual(titles(await call('GET', '/api/tasks', { token: otherClient.token })), []);
  });
  it('a caseId filter cannot be used to read someone else\'s tasks', async () => {
    assert.deepEqual((await call('GET', `/api/tasks?caseId=${otherCase.id}`, { token: writer.token })).body.data, []);
    assert.deepEqual((await call('GET', `/api/tasks?caseId=${kase.id}`, { token: otherClient.token })).body.data, []);
  });
});

describe('update / complete / delete', () => {
  let staffTask: any, clientTask: any;
  beforeEach(async () => {
    staffTask = await db.task.create({ data: { caseId: kase.id, title: 'Staff task', assignedRole: 'reviewer', assignedToName: 'Rita Reviewer', stageId: 2, dueDate: '2026-12-30', priority: 'low' } });
    clientTask = await db.task.create({ data: { caseId: kase.id, title: 'Client task', assignedRole: 'client', assignedToName: 'Cli Ent', stageId: 1, dueDate: '2026-12-30', priority: 'low' } });
  });

  it('keeps completed and status in sync', async () => {
    let r = await call('PATCH', `/api/tasks/${staffTask.id}`, { token: admin.token, body: { completed: true } });
    assert.equal(r.body.data.status, 'Completed'); assert.equal(r.body.data.completed, true);
    r = await call('PATCH', `/api/tasks/${staffTask.id}`, { token: admin.token, body: { completed: false } });
    assert.equal(r.body.data.status, 'Pending'); assert.equal(r.body.data.completed, false);
    r = await call('PATCH', `/api/tasks/${staffTask.id}`, { token: admin.token, body: { status: 'Completed' } });
    assert.equal(r.body.data.completed, true);
    r = await call('PATCH', `/api/tasks/${staffTask.id}`, { token: admin.token, body: { status: 'In Progress' } });
    assert.equal(r.body.data.completed, false); assert.equal(r.body.data.status, 'In Progress');
  });

  it('legacy rows (completed=true, no status) read back as Completed', async () => {
    const legacy = await db.task.create({ data: { caseId: kase.id, title: 'Legacy done', assignedRole: 'writer', assignedToName: 'Wendy Writer', stageId: 1, dueDate: '2026-01-01', priority: 'low', completed: true } });
    const r = await call('GET', `/api/tasks?caseId=${kase.id}`, { token: admin.token });
    assert.equal(r.body.data.find((t: any) => t.id === legacy.id).status, 'Completed');
  });

  it('case staff can fully edit; unrelated staff cannot', async () => {
    assert.equal((await call('PATCH', `/api/tasks/${staffTask.id}`, { token: writer.token, body: { title: 'Renamed task', stageId: 3 } })).status, 200);
    assert.equal((await call('PATCH', `/api/tasks/${staffTask.id}`, { token: otherWriter.token, body: { title: 'Hacked title' } })).status, 403);
    assert.equal((await call('PATCH', `/api/tasks/${staffTask.id}`, { token: otherWriter.token, body: { completed: true } })).status, 403);
  });

  it('rejects stage > 7 on update', async () => {
    assert.equal((await call('PATCH', `/api/tasks/${staffTask.id}`, { token: admin.token, body: { stageId: 9 } })).status, 400);
  });

  it('the client can complete their own client task but nothing else', async () => {
    assert.equal((await call('PATCH', `/api/tasks/${clientTask.id}`, { token: client.token, body: { completed: true } })).status, 200);
    assert.equal((await call('PATCH', `/api/tasks/${clientTask.id}`, { token: client.token, body: { title: 'Pwned title' } })).status, 403);
    assert.equal((await call('PATCH', `/api/tasks/${staffTask.id}`, { token: client.token, body: { completed: true } })).status, 403);
    assert.equal((await call('PATCH', `/api/tasks/${clientTask.id}`, { token: otherClient.token, body: { completed: true } })).status, 403);
  });

  it('an assignee outside the case may only change status', async () => {
    const t = await db.task.create({ data: { caseId: kase.id, title: 'Cross help', assignedRole: 'writer', assignedToName: 'Otto Other', assignedToId: otherWriter.user.id, stageId: 1, dueDate: '2026-12-30', priority: 'low' } });
    assert.equal((await call('PATCH', `/api/tasks/${t.id}`, { token: otherWriter.token, body: { status: 'In Progress' } })).status, 200);
    assert.equal((await call('PATCH', `/api/tasks/${t.id}`, { token: otherWriter.token, body: { priority: 'urgent' } })).status, 403);
  });

  it('delete: admin and case staff only; clients and strangers cannot', async () => {
    assert.equal((await call('DELETE', `/api/tasks/${staffTask.id}`, { token: client.token })).status, 403);
    assert.equal((await call('DELETE', `/api/tasks/${staffTask.id}`, { token: otherWriter.token })).status, 403);
    assert.equal(await db.task.count({ where: { id: staffTask.id } }), 1);
    assert.equal((await call('DELETE', `/api/tasks/${staffTask.id}`, { token: writer.token })).status, 200);
    assert.equal((await call('DELETE', `/api/tasks/${clientTask.id}`, { token: admin.token })).status, 200);
    assert.equal((await call('DELETE', `/api/tasks/nope`, { token: admin.token })).status, 404);
  });

  it('orphaned tasks (case missing) can only be managed by admins', async () => {
    const orphan = await db.task.create({ data: { caseId: 'gone', title: 'Orphan', assignedRole: 'writer', assignedToName: 'Wendy Writer', stageId: 1, dueDate: '2026-01-01', priority: 'low' } });
    assert.equal((await call('PATCH', `/api/tasks/${orphan.id}`, { token: writer.token, body: { title: 'Changed it' } })).status, 403);
    assert.equal((await call('PATCH', `/api/tasks/${orphan.id}`, { token: admin.token, body: { title: 'Admin fix it' } })).status, 200);
  });
});
