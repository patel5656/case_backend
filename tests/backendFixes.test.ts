import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, makeClient, resetState, addUser, addClientWithCase, db } from './helpers/testApp.js';

let srv: Awaited<ReturnType<typeof startServer>>;
let call: ReturnType<typeof makeClient>;
before(async () => { srv = await startServer(); call = makeClient(srv.url); });
after(async () => { await srv.close(); });

let superadmin: any, admin: any, writer: any, otherWriter: any, reviewer: any, otherReviewer: any;
let clientA: any, clientB: any;
let caseA: any, caseB: any, caseOpen: any; // A: Wendy/Rita, B: Otto/Rex, Open: unassigned
let clientRowA: any, clientRowB: any;

beforeEach(async () => {
  resetState();
  superadmin = await addUser({ name: 'Sam Super', email: 'super@t.com', role: 'superadmin' });
  admin = await addUser({ name: 'Ada Admin', email: 'admin@t.com', role: 'admin' });
  writer = await addUser({ name: 'Wendy Writer', email: 'w@t.com', role: 'writer' });
  otherWriter = await addUser({ name: 'Otto Other', email: 'o@t.com', role: 'writer' });
  reviewer = await addUser({ name: 'Rita Reviewer', email: 'r@t.com', role: 'reviewer' });
  otherReviewer = await addUser({ name: 'Rex Reviewer', email: 'rx@t.com', role: 'reviewer' });
  clientA = await addUser({ name: 'Cli A', email: 'a@c.com', role: 'client' });
  clientB = await addUser({ name: 'Cli B', email: 'b@c.com', role: 'client' });
  ({ kase: caseA, client: clientRowA } = await addClientWithCase({ email: 'a@c.com', caseNumber: 'NIW-2026-001', writer: 'Wendy Writer', reviewer: 'Rita Reviewer' }));
  ({ kase: caseB, client: clientRowB } = await addClientWithCase({ email: 'b@c.com', caseNumber: 'NIW-2026-002', writer: 'Otto Other', reviewer: 'Rex Reviewer' }));
  ({ kase: caseOpen } = await addClientWithCase({ email: 'open@c.com', caseNumber: 'NIW-2026-003', writer: null, reviewer: null }));
  await db.client.update({ where: { id: clientRowA.id }, data: { passportNumber: 'PASS-A', dateOfBirth: '1990-01-01', address: '1 A Street', notes: 'INTERNAL-A' } });
  await db.client.update({ where: { id: clientRowB.id }, data: { passportNumber: 'PASS-B', dateOfBirth: '1991-02-02', address: '2 B Street', notes: 'INTERNAL-B' } });
});

const seedTask = (caseId: string, extra: any = {}) => db.task.create({
  data: { caseId, title: 'Task ' + Math.random(), assignedRole: 'writer', assignedToName: 'Wendy Writer', stageId: 1, dueDate: '2026-12-30', priority: 'medium', ...extra }
});
const dump = (r: any) => JSON.stringify(r.body);

/* ───────────────────────── P0: dashboard ───────────────────────── */
describe('dashboard scoping per role', () => {
  beforeEach(async () => {
    await seedTask(caseA.id); await seedTask(caseA.id); await seedTask(caseB.id);
    await db.document.create({ data: { caseId: caseA.id, name: 'a-doc.pdf', category: 'CV', fileSize: '1', status: 'Pending', uploadedBy: 'x', uploadedAt: new Date() } });
    await db.document.create({ data: { caseId: caseB.id, name: 'SECRET-B-doc.pdf', category: 'CV', fileSize: '1', status: 'Pending', uploadedBy: 'x', uploadedAt: new Date() } });
    await db.message.create({ data: { caseId: caseB.id, senderName: 'Otto Other', senderRole: 'writer', content: 'SECRET-B-message', timestamp: '2026-01-01 10:00' } });
  });

  it('admin and superadmin see firm-wide numbers', async () => {
    for (const u of [admin, superadmin]) {
      const r = await call('GET', '/api/dashboard/stats', { token: u.token });
      assert.equal(r.status, 200);
      assert.equal(r.body.data.activeCasesCount, 3);
      assert.equal(r.body.data.pendingTasksCount, 3);
    }
  });

  it('writer sees only own + unassigned cases and their tasks', async () => {
    const r = await call('GET', '/api/dashboard/stats', { token: writer.token });
    assert.equal(r.body.data.activeCasesCount, 2); // caseA + unassigned
    assert.equal(r.body.data.pendingTasksCount, 2); // tasks on caseA only
    const o = await call('GET', '/api/dashboard/stats', { token: otherWriter.token });
    assert.equal(o.body.data.activeCasesCount, 2); // caseB + unassigned
    assert.equal(o.body.data.pendingTasksCount, 1);
  });

  it('reviewer sees only own + unassigned cases', async () => {
    const r = await call('GET', '/api/dashboard/stats', { token: reviewer.token });
    assert.equal(r.body.data.activeCasesCount, 2);
    assert.equal(r.body.data.pendingTasksCount, 2);
  });

  it('client sees only their own case — never firm statistics', async () => {
    const r = await call('GET', '/api/dashboard/stats', { token: clientA.token });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.activeCasesCount, 1);
    assert.equal(r.body.data.pendingTasksCount, 2);
  });

  it('notifications never include other cases for writer, reviewer or client', async () => {
    for (const u of [writer, reviewer, clientA]) {
      const r = await call('GET', '/api/dashboard/notifications', { token: u.token });
      assert.equal(r.status, 200);
      assert.ok(!dump(r).includes('SECRET-B'), 'leaked another case to ' + u.user.role);
    }
    const adminView = await call('GET', '/api/dashboard/notifications', { token: admin.token });
    assert.ok(dump(adminView).includes('SECRET-B'));
  });
});

/* ───────────────────────── P0: client / case isolation ───────────────────────── */
describe('client and case isolation', () => {
  it('a client login without a Client record is rejected everywhere (no firm-wide fallback)', async () => {
    const ghost = await addUser({ name: 'Ghost', email: 'ghost@c.com', role: 'client' });
    for (const p of ['/api/cases', '/api/cases/my-case', '/api/clients', '/api/dashboard/stats', '/api/tasks']) {
      const r = await call('GET', p, { token: ghost.token });
      assert.equal(r.status, 403, p);
      assert.ok(!dump(r).includes('NIW-2026'), p);
    }
  });

  it('GET /cases/my-case never falls back to somebody else’s case', async () => {
    const r = await call('GET', '/api/cases/my-case', { token: admin.token }); // staff user, no Client record
    assert.equal(r.status, 404);
    assert.ok(!dump(r).includes('NIW-2026'));
    const own = await call('GET', '/api/cases/my-case', { token: clientA.token });
    assert.equal(own.status, 200);
    assert.equal(own.body.data.caseNumber, 'NIW-2026-001');
  });

  it('GET /cases returns only the client’s own case', async () => {
    const r = await call('GET', '/api/cases', { token: clientA.token });
    assert.deepEqual(r.body.data.map((c: any) => c.caseNumber), ['NIW-2026-001']);
  });

  it('GET /clients is scoped: admin all, client self only, writer/reviewer assigned only, strangers nothing', async () => {
    const names = (r: any) => r.body.data.map((c: any) => c.email).sort();
    assert.deepEqual(names(await call('GET', '/api/clients', { token: admin.token })), ['a@c.com', 'b@c.com', 'open@c.com']);
    assert.deepEqual(names(await call('GET', '/api/clients', { token: superadmin.token })), ['a@c.com', 'b@c.com', 'open@c.com']);
    assert.deepEqual(names(await call('GET', '/api/clients', { token: clientA.token })), ['a@c.com']);
    assert.deepEqual(names(await call('GET', '/api/clients', { token: writer.token })), ['a@c.com']);
    assert.deepEqual(names(await call('GET', '/api/clients', { token: reviewer.token })), ['a@c.com']);
    const stranger = await addUser({ name: 'New Writer', email: 'nw@t.com', role: 'writer' });
    assert.deepEqual(names(await call('GET', '/api/clients', { token: stranger.token })), []);
  });

  it('client PII never crosses clients and internal notes never reach the client', async () => {
    const r = await call('GET', '/api/clients', { token: clientA.token });
    const text = dump(r);
    assert.ok(!text.includes('PASS-B') && !text.includes('2 B Street') && !text.includes('INTERNAL-B'));
    assert.ok(text.includes('PASS-A'));        // their own passport is theirs
    assert.ok(!text.includes('INTERNAL-A'));   // staff-only notes are not
    const mine = await call('GET', '/api/cases/my-case', { token: clientA.token });
    assert.equal(mine.body.data.client.passportNumber, 'PASS-A');
    assert.equal(mine.body.data.client.notes, null);
  });

  it('embedded case.client PII: assigned staff and admins get it, unassigned staff do not', async () => {
    await db.client.update({ where: { id: clientRowB.id }, data: {} });
    const asAssigned = await call('GET', '/api/cases/' + caseA.id, { token: writer.token });
    assert.equal(asAssigned.body.data.client.passportNumber, 'PASS-A');
    const asAdmin = await call('GET', '/api/cases/' + caseA.id, { token: admin.token });
    assert.equal(asAdmin.body.data.client.passportNumber, 'PASS-A');
    // an unassigned case is visible to writers but its client's PII is not
    await db.client.update({ where: { id: caseOpen.clientId }, data: { passportNumber: 'PASS-OPEN', address: 'Open Rd' } });
    const view = await call('GET', '/api/cases/' + caseOpen.id, { token: writer.token });
    assert.equal(view.status, 200);
    assert.equal(view.body.data.client.passportNumber, null);
    assert.equal(view.body.data.client.address, null);
    const list = await call('GET', '/api/cases', { token: writer.token });
    assert.ok(!dump(list).includes('PASS-OPEN'));
    assert.ok(!dump(list).includes('PASS-B'));
  });

  it('payments and messages are scoped to visible cases; billing writes are admin-only', async () => {
    await db.payment.create({ data: { caseId: caseA.id, description: 'Retainer A', amount: 100, dueDate: '2026-12-01', status: 'Pending' } });
    await db.payment.create({ data: { caseId: caseB.id, description: 'Retainer B', amount: 200, dueDate: '2026-12-01', status: 'Pending' } });
    await db.message.create({ data: { caseId: caseA.id, senderName: 'x', senderRole: 'writer', content: 'msg-A', timestamp: 't' } });
    await db.message.create({ data: { caseId: caseB.id, senderName: 'x', senderRole: 'writer', content: 'msg-B', timestamp: 't' } });

    const pay = await call('GET', '/api/payments', { token: clientA.token });
    assert.ok(dump(pay).includes('Retainer A') && !dump(pay).includes('Retainer B'));
    assert.ok(dump(await call('GET', '/api/payments', { token: admin.token })).includes('Retainer B'));
    assert.ok(!dump(await call('GET', '/api/payments?caseId=' + caseB.id, { token: clientA.token })).includes('Retainer B'));

    const msgs = await call('GET', '/api/messages', { token: clientA.token });
    assert.ok(dump(msgs).includes('msg-A') && !dump(msgs).includes('msg-B'));

    const create = await call('POST', '/api/payments', { token: clientA.token, body: { caseId: caseA.id, description: 'free money', amount: 1, dueDate: '2026-12-01' } });
    assert.equal(create.status, 403);
    assert.equal((await call('DELETE', '/api/payments/anything', { token: writer.token })).status, 403);
  });

  it('messages: cannot post to an unrelated case, and the sender name is always the authenticated user', async () => {
    const bad = await call('POST', '/api/messages', { token: clientA.token, body: { caseId: caseB.id, senderName: 'Cli A', senderRole: 'client', content: 'hello' } });
    assert.equal(bad.status, 403);
    const ok = await call('POST', '/api/messages', { token: clientA.token, body: { caseId: caseA.id, senderName: 'David Miller, Esq.', senderRole: 'reviewer', content: 'hello' } });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.data.senderName, 'Cli A');
    assert.equal(ok.body.data.senderRole, 'client');
  });

  it('reports are admin-only; settings/templates writes are admin-only', async () => {
    assert.equal((await call('GET', '/api/reports/stats', { token: writer.token })).status, 403);
    assert.equal((await call('GET', '/api/reports/stats', { token: clientA.token })).status, 403);
    assert.equal((await call('GET', '/api/reports/stats', { token: admin.token })).status, 200);
    assert.equal((await call('PUT', '/api/settings', { token: writer.token, body: {} })).status, 403);
    assert.equal((await call('POST', '/api/templates', { token: reviewer.token, body: {} })).status, 403);
  });

  it('a client cannot change or delete another client’s appointment', async () => {
    const appt = await db.appointment.create({ data: { clientName: 'Cli B', clientEmail: 'b@c.com', type: 't', specialist: 's', date: '2026-12-30', time: '10:00', duration: '30', status: 'Upcoming', meetingUrl: 'https://x.test' } });
    assert.equal((await call('PATCH', '/api/appointments/' + appt.id, { token: clientA.token, body: { status: 'Cancelled' } })).status, 403);
    assert.equal((await call('DELETE', '/api/appointments/' + appt.id, { token: clientA.token })).status, 403);
    assert.equal((await call('PATCH', '/api/appointments/' + appt.id, { token: clientB.token, body: { status: 'Cancelled' } })).status, 200);
  });
});

/* ───────────────────────── P0: recommenders ───────────────────────── */
describe('recommender authorization', () => {
  const rec = { name: 'Dr. Expert', title: 'Prof', organization: 'MIT', relationship: 'Independent Expert' };

  it('only assigned staff, admins and the owning client can read or add recommenders', async () => {
    await db.recommender.create({ data: { caseId: caseA.id, name: 'Existing', title: 't', organization: 'o', relationship: 'r', status: 'Identified', cvReceived: false, keyContributionsMentioned: [] } });

    for (const u of [writer, reviewer, admin, superadmin, clientA]) {
      const r = await call('GET', `/api/cases/${caseA.id}/recommenders`, { token: u.token });
      assert.equal(r.status, 200, u.user.role);
    }
    for (const u of [otherWriter, otherReviewer, clientB]) {
      const r = await call('GET', `/api/cases/${caseA.id}/recommenders`, { token: u.token });
      assert.equal(r.status, 403, u.user.role);
      assert.ok(!dump(r).includes('Existing'));
    }
    for (const u of [otherWriter, otherReviewer, clientB]) {
      const before = await db.recommender.count();
      const r = await call('POST', `/api/cases/${caseA.id}/recommenders`, { token: u.token, body: rec });
      assert.equal(r.status, 403, u.user.role);
      assert.equal(await db.recommender.count(), before);
    }
    const ok = await call('POST', `/api/cases/${caseA.id}/recommenders`, { token: writer.token, body: rec });
    assert.ok([200, 201].includes(ok.status), 'assigned writer: ' + ok.status);
    assert.ok([200, 201].includes((await call('POST', `/api/cases/${caseA.id}/recommenders`, { token: clientA.token, body: { ...rec, name: 'Dr. Two' } })).status));
  });
});

/* ───────────────────────── P1: team management ───────────────────────── */
describe('team management', () => {
  it('renaming a staff member keeps case assignments and tasks consistent', async () => {
    await db.task.create({ data: { caseId: caseA.id, title: 'By id', assignedRole: 'writer', assignedToName: 'Wendy Writer', assignedToId: writer.user.id, stageId: 1, dueDate: '2026-12-30', priority: 'medium' } });
    await db.task.create({ data: { caseId: caseA.id, title: 'Legacy by name', assignedRole: 'writer', assignedToName: 'Wendy Writer', assignedToId: null, stageId: 1, dueDate: '2026-12-30', priority: 'medium' } });
    const r = await call('PUT', '/api/users/' + writer.user.id, { token: admin.token, body: { name: 'Wendy Renamed' } });
    assert.equal(r.status, 200);

    const kase = await db.case.findUnique({ where: { id: caseA.id } });
    assert.equal(kase.assignedWriter, 'Wendy Renamed');
    assert.equal(kase.assignedReviewer, 'Rita Reviewer'); // untouched
    const tasks = (await db.task.findMany({ where: { caseId: caseA.id } })) as any[];
    assert.ok(tasks.every(t => t.assignedToName === 'Wendy Renamed'));
    assert.ok(tasks.every(t => t.assignedToId === writer.user.id));

    // access is retained after the rename (token is still valid: only the password invalidates it)
    const mine = await call('GET', '/api/cases/' + caseA.id, { token: writer.token });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.data.client.passportNumber, 'PASS-A');
    const list = await call('GET', '/api/tasks', { token: writer.token });
    assert.equal(list.body.data.length, 2);
    // another writer's case was not touched
    assert.equal((await db.case.findUnique({ where: { id: caseB.id } })).assignedWriter, 'Otto Other');
  });

  it('renaming a reviewer updates assignedReviewer', async () => {
    await call('PUT', '/api/users/' + reviewer.user.id, { token: admin.token, body: { name: 'Rita Renamed' } });
    assert.equal((await db.case.findUnique({ where: { id: caseA.id } })).assignedReviewer, 'Rita Renamed');
    assert.equal((await db.case.findUnique({ where: { id: caseA.id } })).assignedWriter, 'Wendy Writer');
  });

  it('client users cannot be edited or toggled through team management', async () => {
    assert.equal((await call('PUT', '/api/users/' + clientA.user.id, { token: admin.token, body: { name: 'Hijack' } })).status, 400);
    assert.equal((await call('PATCH', '/api/users/' + clientA.user.id + '/status', { token: admin.token, body: { status: 'Inactive' } })).status, 400);
    assert.equal((await db.user.findUnique({ where: { id: clientA.user.id } })).name, 'Cli A');
    assert.equal((await db.user.findUnique({ where: { id: clientA.user.id } })).status, 'Active');
  });

  it('GET /users returns only real database users (no hard-coded staff)', async () => {
    const r = await call('GET', '/api/users', { token: admin.token });
    assert.equal(r.status, 200);
    const emails = r.body.data.map((u: any) => u.email);
    assert.ok(!emails.some((e: string) => e.includes('jimoh')));
    assert.ok(!r.body.data.some((u: any) => String(u.id).startsWith('babel-staff-')));
    assert.deepEqual(emails.sort(), ['admin@t.com', 'o@t.com', 'r@t.com', 'rx@t.com', 'super@t.com', 'w@t.com']);
    assert.ok(r.body.data.every((u: any) => u.role !== 'client' && !('password' in u)));
  });

  it('status accepts an explicit value (idempotent) and still toggles when none is sent', async () => {
    const id = writer.user.id;
    let r = await call('PATCH', `/api/users/${id}/status`, { token: admin.token, body: { status: 'Inactive' } });
    assert.equal(r.body.data.status, 'Inactive');
    r = await call('PATCH', `/api/users/${id}/status`, { token: admin.token, body: { status: 'Inactive' } });
    assert.equal(r.body.data.status, 'Inactive'); // repeating does not flip it back
    r = await call('PATCH', `/api/users/${id}/status`, { token: admin.token, body: { status: 'Active' } });
    assert.equal(r.body.data.status, 'Active');
    r = await call('PATCH', `/api/users/${id}/status`, { token: admin.token, body: {} }); // legacy toggle
    assert.equal(r.body.data.status, 'Inactive');
    assert.equal((await call('PATCH', `/api/users/${id}/status`, { token: admin.token, body: { status: 'Banana' } })).status, 400);
  });

  it('writes audit entries for create, role change, status change and rename', async () => {
    const created = await call('POST', '/api/users', { token: admin.token, body: { name: 'New Staff', email: 'new@t.com', password: 'S3cure-Passw0rd!', role: 'writer' } });
    assert.equal(created.status, 201);
    await call('PUT', '/api/users/' + created.body.data.id, { token: admin.token, body: { role: 'reviewer', name: 'New Staffer' } });
    await call('PATCH', `/api/users/${created.body.data.id}/status`, { token: admin.token, body: { status: 'Inactive' } });
    await new Promise(r => setTimeout(r, 30)); // audit writes are fire-and-forget
    const actions = ((await db.auditLog.findMany({})) as any[]).map(a => a.action);
    for (const a of ['USER_CREATED', 'USER_ROLE_CHANGED', 'USER_RENAMED', 'USER_STATUS_CHANGED']) assert.ok(actions.includes(a), 'missing ' + a);
  });
});

/* ───────────────────────── P1: task assignment ───────────────────────── */
describe('task reassignment keeps id and name consistent', () => {
  it('reassigning by name clears/replaces the stale assignedToId; old assignee loses access, new gains it', async () => {
    const t = await call('POST', '/api/tasks', { token: admin.token, body: { caseId: caseA.id, title: 'Draft section', assignedToId: writer.user.id, stageId: 4, dueDate: '2026-12-30' } });
    assert.equal(t.status, 201);
    const id = t.body.data.id;
    assert.equal(t.body.data.assignedToId, writer.user.id);

    // old assignee may update status
    assert.equal((await call('PATCH', '/api/tasks/' + id, { token: writer.token, body: { status: 'In Progress' } })).status, 200);

    // admin reassigns to Otto by name + role only (no id supplied)
    const re = await call('PATCH', '/api/tasks/' + id, { token: admin.token, body: { assignedToName: 'Otto Other', assignedRole: 'writer' } });
    assert.equal(re.status, 200);
    assert.equal(re.body.data.assignedToName, 'Otto Other');
    assert.equal(re.body.data.assignedToId, otherWriter.user.id, 'id must follow the name');

    // Wendy is still the case writer on caseA so she keeps *case staff* rights; use a task on a case she is NOT on.
    const t2 = await call('POST', '/api/tasks', { token: admin.token, body: { caseId: caseB.id, title: 'Other case task', assignedToId: writer.user.id, stageId: 2, dueDate: '2026-12-30' } });
    const id2 = t2.body.data.id;
    assert.equal((await call('PATCH', '/api/tasks/' + id2, { token: writer.token, body: { status: 'In Progress' } })).status, 200);
    const re2 = await call('PATCH', '/api/tasks/' + id2, { token: admin.token, body: { assignedToName: 'Otto Other', assignedRole: 'writer' } });
    assert.equal(re2.body.data.assignedToId, otherWriter.user.id);
    // old assignee (not case staff) is now revoked
    assert.equal((await call('PATCH', '/api/tasks/' + id2, { token: writer.token, body: { status: 'Completed' } })).status, 403);
    const wList = await call('GET', '/api/tasks', { token: writer.token });
    assert.ok(!wList.body.data.some((x: any) => x.id === id2));
    // new assignee has access
    assert.equal((await call('PATCH', '/api/tasks/' + id2, { token: otherWriter.token, body: { status: 'Completed' } })).status, 200);
  });

  it('reassigning to a name that matches nobody clears the id instead of keeping the old one', async () => {
    const t = await call('POST', '/api/tasks', { token: admin.token, body: { caseId: caseB.id, title: 'Free text owner', assignedToId: writer.user.id, stageId: 2, dueDate: '2026-12-30' } });
    const re = await call('PATCH', '/api/tasks/' + t.body.data.id, { token: admin.token, body: { assignedToName: 'Nobody Known', assignedRole: 'writer' } });
    assert.equal(re.status, 200);
    assert.equal(re.body.data.assignedToId, null);
    assert.equal((await call('PATCH', '/api/tasks/' + t.body.data.id, { token: writer.token, body: { status: 'Completed' } })).status, 403);
  });
});

/* ───────────────────────── P1: reviews ───────────────────────── */
describe('review submission integrity', () => {
  beforeEach(async () => { await db.case.update({ where: { id: caseA.id }, data: { currentStage: 4 } }); });

  it('two simultaneous submissions create exactly one pending review', async () => {
    const body = { caseId: caseA.id, title: 'Draft', draftText: 'Petition text' };
    const [a, b] = await Promise.all([
      call('POST', '/api/reviews', { token: writer.token, body }),
      call('POST', '/api/reviews', { token: writer.token, body })
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    const rows = (await db.review.findMany({ where: { caseId: caseA.id } })) as any[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].revision, 1);
  });

  it('revisions still increment and link after a decision', async () => {
    const first = await call('POST', '/api/reviews', { token: writer.token, body: { caseId: caseA.id, title: 'D', draftText: 'v1' } });
    await call('POST', `/api/reviews/${first.body.data.id}/decision`, { token: reviewer.token, body: { decision: 'request_changes', notes: 'please fix' } });
    const second = await call('POST', '/api/reviews', { token: writer.token, body: { caseId: caseA.id, title: 'D', draftText: 'v2' } });
    assert.equal(second.status, 201);
    assert.equal(second.body.data.revision, 2);
    assert.equal(second.body.data.previousReviewId, first.body.data.id);
  });

  it('a documentId must belong to the submitted case', async () => {
    const own = await db.document.create({ data: { caseId: caseA.id, name: 'mine.pdf', category: 'CV', fileSize: '1', status: 'Pending', uploadedBy: 'x', uploadedAt: new Date() } });
    const foreign = await db.document.create({ data: { caseId: caseB.id, name: 'theirs.pdf', category: 'CV', fileSize: '1', status: 'Pending', uploadedBy: 'x', uploadedAt: new Date() } });
    const bad = await call('POST', '/api/reviews', { token: writer.token, body: { caseId: caseA.id, title: 'D', draftText: 't', documentId: foreign.id } });
    assert.equal(bad.status, 400);
    const missing = await call('POST', '/api/reviews', { token: writer.token, body: { caseId: caseA.id, title: 'D', draftText: 't', documentId: 'does-not-exist' } });
    assert.equal(missing.status, 400);
    assert.equal(await db.review.count(), 0);
    const good = await call('POST', '/api/reviews', { token: writer.token, body: { caseId: caseA.id, title: 'D', draftText: 't', documentId: own.id } });
    assert.equal(good.status, 201);
  });

  it('stage 4 remains the only review stage', async () => {
    await db.case.update({ where: { id: caseA.id }, data: { currentStage: 7 } });
    const r = await call('POST', '/api/reviews', { token: writer.token, body: { caseId: caseA.id, title: 'D', draftText: 't' } });
    assert.equal(r.status, 409);
    assert.equal(await db.review.count(), 0);
  });
});

/* ───────────────────────── P1: notes ───────────────────────── */
describe('review metadata never lands in Case.notes', () => {
  const reviewMeta = JSON.stringify({ latestReview: { id: 'x', status: 'Approved' }, reviewHistory: [], redlineDrafts: {} });

  it('PATCH /cases/:id ignores review-metadata JSON and keeps staff notes and workflow tasks intact', async () => {
    const wf = [{ id: 'st1', title: 'Stage 1', tasks: [{ id: 't1', name: 'Do it', status: 'Not Started' }] }];
    const set = await call('PATCH', `/api/cases/${caseA.id}`, { token: admin.token, body: { notes: 'Real staff notes', workflowTasks: wf } });
    assert.equal(set.status, 200);

    const r = await call('PATCH', `/api/cases/${caseA.id}`, { token: reviewer.token, body: { notes: reviewMeta } });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.warnings));
    assert.equal(r.body.data.notes, 'Real staff notes');
    assert.deepEqual(r.body.data.workflowTasks, wf);
    const stored = (await db.case.findUnique({ where: { id: caseA.id } })).notes as string;
    assert.ok(!stored.includes('latestReview') && !stored.includes('reviewHistory'));
  });

  it('ordinary notes (including braces) still save', async () => {
    const r = await call('PATCH', `/api/cases/${caseA.id}`, { token: admin.token, body: { notes: 'Call client {urgent} about RFE' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.notes, 'Call client {urgent} about RFE');
    assert.equal(r.body.warnings, undefined);
  });

  it('createCase drops review metadata notes', async () => {
    const c = await addUser({ name: 'Nw', email: 'nw@c.com', role: 'client' });
    const cl = await db.client.create({ data: { name: 'Nw', email: 'nw@c.com', phone: '1', status: 'Active' } });
    const r = await call('POST', '/api/cases', { token: admin.token, body: { clientId: cl.id, petitionCategory: 'EB-1A', fieldCategory: 'Physics', notes: reviewMeta } });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.notes, null);
    void c;
  });
});

/* ───────────────────────── P1: case updates & dedupe ───────────────────────── */
describe('updateCase validation', () => {
  it('rejects invalid values with 400 and changes nothing', async () => {
    for (const bad of [
      { riskLevel: 'extreme' }, { priority: 'Critical' }, { uscisServiceCenter: 'Mars' }, { premiumProcessing: 'yes' },
      { petitionCategory: 'x' }, { status: '' }, { workflowTasks: 'nope' }, { targetFilingDate: 'x'.repeat(60) }
    ]) {
      const r = await call('PATCH', `/api/cases/${caseA.id}`, { token: admin.token, body: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    const kase = await db.case.findUnique({ where: { id: caseA.id } });
    assert.equal(kase.riskLevel, 'medium');
  });

  it('accepts the payloads the frontend sends', async () => {
    for (const ok of [
      { assignedReviewer: null }, { assignedWriter: 'Otto Other' }, { targetFilingDate: '2026-12-31' },
      { status: 'Archived' }, { status: 'In Progress', priority: 'high' }, { notes: 'plain text' }, { riskLevel: 'high' }
    ]) {
      const r = await call('PATCH', `/api/cases/${caseA.id}`, { token: admin.token, body: ok });
      assert.equal(r.status, 200, JSON.stringify(ok) + ' -> ' + dump(r));
    }
    assert.equal((await db.case.findUnique({ where: { id: caseA.id } })).priority, 'High');
  });
});

describe('createCase deduplication never overwrites a real case', () => {
  it('refuses (409) to merge into an existing real case of the same category, and leaves it unchanged', async () => {
    const before = await db.case.findUnique({ where: { id: caseA.id } });
    const r = await call('POST', '/api/cases', { token: admin.token, body: { clientId: clientRowA.id, petitionCategory: 'EB-2 NIW', fieldCategory: 'Totally different', title: 'Overwrite me', priority: 'Urgent' } });
    assert.equal(r.status, 409);
    assert.equal(r.body.existingCaseNumber, 'NIW-2026-001');
    const after = await db.case.findUnique({ where: { id: caseA.id } });
    assert.equal(after.fieldCategory, before.fieldCategory);
    assert.equal(after.title ?? null, before.title ?? null);
    assert.equal(await db.case.count({ where: { clientId: clientRowA.id } }), 1);
  });

  it('allowDuplicate: true creates a second case', async () => {
    const r = await call('POST', '/api/cases', { token: admin.token, body: { clientId: clientRowA.id, petitionCategory: 'EB-2 NIW', fieldCategory: 'AI', title: 'Second filing', allowDuplicate: true } });
    assert.equal(r.status, 201);
    assert.notEqual(r.body.data.id, caseA.id);
    assert.equal(await db.case.count({ where: { clientId: clientRowA.id } }), 2);
  });

  it('a different category simply creates a new case', async () => {
    const r = await call('POST', '/api/cases', { token: admin.token, body: { clientId: clientRowA.id, petitionCategory: 'EB-1A', fieldCategory: 'Physics', title: 'EB1A' } });
    assert.equal(r.status, 201);
  });

  it('an untouched auto-initialized placeholder is still claimed (and then becomes a real case)', async () => {
    const cl = await db.client.create({ data: { name: 'Placeholder Pat', email: 'pat@c.com', phone: '1', status: 'Active' } });
    const ph = await db.case.create({ data: { caseNumber: 'NIW-2026-900', clientId: cl.id, petitionCategory: 'EB-2 NIW', fieldCategory: 'Not Specified', notes: 'Auto-initialized case for client portal' } });
    const r = await call('POST', '/api/cases', { token: admin.token, body: { clientId: cl.id, petitionCategory: 'EB-2 NIW', fieldCategory: 'AI', title: 'Real case', priority: 'High', status: 'In Progress' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.id, ph.id);
    assert.equal(r.body.data.title, 'Real case');
    assert.equal(await db.case.count({ where: { clientId: cl.id } }), 1);
    // now real: a second identical request is refused rather than overwriting it again
    const again = await call('POST', '/api/cases', { token: admin.token, body: { clientId: cl.id, petitionCategory: 'EB-2 NIW', fieldCategory: 'Other', title: 'Again' } });
    assert.equal(again.status, 409);
  });

  it('a placeholder that has already progressed past stage 1 is not claimed', async () => {
    const cl = await db.client.create({ data: { name: 'Moved Mo', email: 'mo@c.com', phone: '1', status: 'Active' } });
    await db.case.create({ data: { caseNumber: 'NIW-2026-901', clientId: cl.id, petitionCategory: 'EB-2 NIW', fieldCategory: 'X', notes: 'Auto-initialized case for client', currentStage: 3 } });
    const r = await call('POST', '/api/cases', { token: admin.token, body: { clientId: cl.id, petitionCategory: 'EB-2 NIW', fieldCategory: 'Yy', title: 'New one' } });
    assert.equal(r.status, 409);
  });
});
