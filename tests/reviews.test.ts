import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, makeClient, resetState, addUser, addClientWithCase, db } from './helpers/testApp.js';

let srv: Awaited<ReturnType<typeof startServer>>;
let call: ReturnType<typeof makeClient>;
before(async () => { srv = await startServer(); call = makeClient(srv.url); });
after(async () => { await srv.close(); });

let admin: any, superadmin: any, writer: any, otherWriter: any, reviewer: any, otherReviewer: any, client: any, kase: any, otherCase: any;

beforeEach(async () => {
  resetState();
  admin = await addUser({ name: 'Ada Admin', email: 'admin@t.com', role: 'admin' });
  superadmin = await addUser({ name: 'Sue Super', email: 'sa@t.com', role: 'superadmin' });
  writer = await addUser({ name: 'Wendy Writer', email: 'w@t.com', role: 'writer' });
  otherWriter = await addUser({ name: 'Otto Other', email: 'o@t.com', role: 'writer' });
  reviewer = await addUser({ name: 'Rita Reviewer', email: 'r@t.com', role: 'reviewer' });
  otherReviewer = await addUser({ name: 'Rex Reviewer', email: 'rx@t.com', role: 'reviewer' });
  client = await addUser({ name: 'Cli Ent', email: 'c@t.com', role: 'client' });
  ({ kase } = await addClientWithCase({ email: 'c@t.com', caseNumber: 'NIW-2026-001', writer: 'Wendy Writer', reviewer: 'Rita Reviewer', stage: 4 }));
  ({ kase: otherCase } = await addClientWithCase({ email: 'z@t.com', caseNumber: 'NIW-2026-002', writer: 'Otto Other', reviewer: 'Rex Reviewer', stage: 4 }));
});

const submit = (token: string, over: any = {}) =>
  call('POST', '/api/reviews', { token, body: { caseId: kase.id, title: 'Petition Draft', draftText: 'The applicant has substantial merit.', ...over } });
const decide = (token: string, id: string, body: any) => call('POST', `/api/reviews/${id}/decision`, { token, body });

describe('submitting a draft for review', () => {
  it('assigned writer submits revision 1 as Pending', async () => {
    const r = await submit(writer.token);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.data.status, 'Pending');
    assert.equal(r.body.data.revision, 1);
    assert.equal(r.body.data.submittedByName, 'Wendy Writer');
    assert.equal(r.body.data.reviewerName, 'Rita Reviewer');
    assert.equal('draftText' in r.body.data, false); // summary form omits the body
  });
  it('is refused for unassigned writers, reviewers, clients and anonymous callers', async () => {
    assert.equal((await submit(otherWriter.token)).status, 403);
    assert.equal((await submit(reviewer.token)).status, 403);
    assert.equal((await submit(client.token)).status, 403);
    assert.equal((await call('POST', '/api/reviews', { body: {} })).status, 401);
    assert.equal(await db.review.count(), 0);
  });
  it('requires the case to be in stage 4 and a known case', async () => {
    await db.case.update({ where: { id: kase.id }, data: { currentStage: 3 } });
    assert.equal((await submit(writer.token)).status, 409);
    assert.equal((await submit(admin.token, { caseId: 'nope' })).status, 400);
  });
  it('validates input and blocks a second pending review', async () => {
    assert.equal((await submit(writer.token, { draftText: '' })).status, 400);
    assert.equal((await submit(writer.token)).status, 201);
    assert.equal((await submit(writer.token, { draftText: 'again' })).status, 409);
  });
});

describe('decisions', () => {
  let reviewId: string;
  beforeEach(async () => { reviewId = (await submit(writer.token)).body.data.id; });

  it('assigned reviewer approves; reviewer, date and notes are persisted', async () => {
    const r = await decide(reviewer.token, reviewId, { decision: 'approve', notes: 'Looks good.' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = await db.review.findUnique({ where: { id: reviewId } });
    assert.equal(row!.status, 'Approved');
    assert.equal(row!.reviewerId, reviewer.user.id);
    assert.equal(row!.reviewerName, 'Rita Reviewer');
    assert.equal(row!.decisionNotes, 'Looks good.');
    assert.ok(row!.decidedAt instanceof Date);
  });
  it('request changes and reject need notes', async () => {
    assert.equal((await decide(reviewer.token, reviewId, { decision: 'request_changes' })).status, 400);
    assert.equal((await decide(reviewer.token, reviewId, { decision: 'reject', notes: 'no' })).status, 400);
    const ok = await decide(reviewer.token, reviewId, { decision: 'request_changes', notes: 'Cite the 2024 study.' });
    assert.equal(ok.body.data.status, 'Changes Requested');
  });
  it('reject is recorded as Rejected', async () => {
    assert.equal((await decide(admin.token, reviewId, { decision: 'reject', notes: 'Wrong petition type.' })).body.data.status, 'Rejected');
  });
  it('writers, clients, unassigned reviewers cannot decide', async () => {
    assert.equal((await decide(writer.token, reviewId, { decision: 'approve' })).status, 403);
    assert.equal((await decide(client.token, reviewId, { decision: 'approve' })).status, 403);
    assert.equal((await decide(otherReviewer.token, reviewId, { decision: 'approve' })).status, 403);
    assert.equal((await db.review.findUnique({ where: { id: reviewId } }))!.status, 'Pending');
  });
  it('a decision is final: a second decision is a 409', async () => {
    assert.equal((await decide(reviewer.token, reviewId, { decision: 'approve' })).status, 200);
    assert.equal((await decide(reviewer.token, reviewId, { decision: 'reject', notes: 'changed my mind' })).status, 409);
  });
  it('an admin who submitted a draft cannot approve their own submission (superadmin may)', async () => {
    const mine = await submit(admin.token, { caseId: otherCase.id });
    assert.equal(mine.status, 201);
    assert.equal((await decide(admin.token, mine.body.data.id, { decision: 'approve' })).status, 403);
    assert.equal((await decide(superadmin.token, mine.body.data.id, { decision: 'approve' })).status, 200);
  });
  it('rejects unknown decision values', async () => {
    assert.equal((await decide(reviewer.token, reviewId, { decision: 'maybe' })).status, 400);
  });
});

describe('revision workflow + redline', () => {
  it('request changes -> resubmit creates revision 2 linked to revision 1; redline marks additions and deletions', async () => {
    const r1 = (await submit(writer.token, { draftText: 'The applicant has substantial merit.\nThe endeavor is nationally important.' })).body.data;
    await decide(reviewer.token, r1.id, { decision: 'request_changes', notes: 'Strengthen prong 2.' });
    const newText = 'The applicant has exceptional merit.\nThe endeavor is nationally important.\nThe applicant is well positioned.';
    const r2 = await submit(writer.token, { draftText: newText });
    assert.equal(r2.status, 201);
    assert.equal(r2.body.data.revision, 2);
    assert.equal(r2.body.data.previousReviewId, r1.id);

    const red = await call('GET', `/api/reviews/${r2.body.data.id}/redline`, { token: reviewer.token });
    assert.equal(red.status, 200, JSON.stringify(red.body));
    const { segments, html, stats } = red.body.data;
    assert.ok(segments.some((s: any) => s.type === 'delete' && s.text.includes('substantial')));
    assert.ok(segments.some((s: any) => s.type === 'add' && s.text.includes('exceptional')));
    assert.ok(segments.some((s: any) => s.type === 'add' && s.text.includes('well positioned')));
    assert.match(html, /<del class="redline-del">[^<]*substantial[^<]*<\/del>/);
    assert.match(html, /<ins class="redline-add">[^<]*exceptional/);
    assert.ok(stats.additions > 0 && stats.deletions > 0);
    assert.equal(segments.filter((s: any) => s.type !== 'add').map((s: any) => s.text).join(''), 'The applicant has substantial merit.\nThe endeavor is nationally important.');
    assert.equal(segments.filter((s: any) => s.type !== 'delete').map((s: any) => s.text).join(''), newText);
  });
  it('revision 1 has nothing to compare against; unrelated staff and clients cannot read a redline', async () => {
    const r1 = (await submit(writer.token)).body.data;
    assert.equal((await call('GET', `/api/reviews/${r1.id}/redline`, { token: reviewer.token })).status, 404);
    assert.equal((await call('GET', `/api/reviews/${r1.id}/redline`, { token: otherWriter.token })).status, 403);
    assert.equal((await call('GET', `/api/reviews/${r1.id}/redline`, { token: client.token })).status, 403);
  });
  it('the stateless compare endpoint escapes HTML', async () => {
    const r = await call('POST', '/api/reviews/redline', { token: writer.token, body: { oldText: 'safe text', newText: 'safe <script>alert(1)</script> text' } });
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.body.data.html, /<script>/);
    assert.match(r.body.data.html, /&lt;script&gt;/);
  });
  it('can resubmit after rejection too', async () => {
    const r1 = (await submit(writer.token)).body.data;
    await decide(reviewer.token, r1.id, { decision: 'reject', notes: 'Start again please.' });
    assert.equal((await submit(writer.token, { draftText: 'Rewritten draft.' })).body.data.revision, 2);
  });
});

describe('review notes persistence', () => {
  it('notes are saved with author/role/time and survive reloads; only case staff can read or write them', async () => {
    const id = (await submit(writer.token)).body.data.id;
    assert.equal((await call('POST', `/api/reviews/${id}/notes`, { token: reviewer.token, body: { content: 'Check exhibit 4.' } })).status, 201);
    assert.equal((await call('POST', `/api/reviews/${id}/notes`, { token: writer.token, body: { content: 'Done, see v2.' } })).status, 201);
    assert.equal((await call('POST', `/api/reviews/${id}/notes`, { token: reviewer.token, body: { content: '   ' } })).status, 400);
    assert.equal((await call('POST', `/api/reviews/${id}/notes`, { token: otherReviewer.token, body: { content: 'sneaky' } })).status, 403);
    assert.equal((await call('POST', `/api/reviews/${id}/notes`, { token: client.token, body: { content: 'sneaky' } })).status, 403);

    const got = await call('GET', `/api/reviews/${id}`, { token: reviewer.token });
    assert.deepEqual(got.body.data.notes.map((n: any) => [n.authorName, n.authorRole, n.content]),
      [['Rita Reviewer', 'reviewer', 'Check exhibit 4.'], ['Wendy Writer', 'writer', 'Done, see v2.']]);
    assert.ok(got.body.data.notes[0].createdAt);
    assert.equal((await call('GET', `/api/reviews/${id}/notes`, { token: writer.token })).body.data.length, 2);
    assert.equal((await call('GET', `/api/reviews/${id}/notes`, { token: otherWriter.token })).status, 403);
  });
});

describe('listing is scoped to assignments', () => {
  it('admin sees all, staff only their cases, clients none', async () => {
    await submit(writer.token);
    await submit(admin.token, { caseId: otherCase.id });
    assert.equal((await call('GET', '/api/reviews', { token: admin.token })).body.data.length, 2);
    assert.equal((await call('GET', '/api/reviews', { token: writer.token })).body.data.length, 1);
    assert.equal((await call('GET', '/api/reviews', { token: reviewer.token })).body.data.length, 1);
    assert.equal((await call('GET', '/api/reviews', { token: otherReviewer.token })).body.data.length, 1);
    assert.equal((await call('GET', '/api/reviews', { token: client.token })).status, 403);
    assert.equal((await call('GET', `/api/reviews?caseId=${otherCase.id}`, { token: writer.token })).body.data.length, 0);
  });
});

describe('stage 4 review gate', () => {
  const setStage = (token: string, stageId: number, extra: any = {}) =>
    call('PATCH', `/api/cases/${kase.caseNumber}/stage`, { token, body: { stageId, ...extra } });

  it('blocks 4 -> 5 with no review, a pending review, changes requested, or rejection', async () => {
    assert.equal((await setStage(writer.token, 5)).status, 409);
    const id = (await submit(writer.token)).body.data.id;
    assert.equal((await setStage(writer.token, 5)).status, 409);
    await decide(reviewer.token, id, { decision: 'request_changes', notes: 'Needs more evidence.' });
    assert.equal((await setStage(writer.token, 5)).status, 409);
    assert.equal((await setStage(writer.token, 6)).status, 409); // cannot skip past it either
    assert.equal((await db.case.findUnique({ where: { id: kase.id } }))!.currentStage, 4);
  });

  it('allows 4 -> 5 once the latest review is Approved', async () => {
    const id = (await submit(writer.token)).body.data.id;
    await decide(reviewer.token, id, { decision: 'approve' });
    const r = await setStage(writer.token, 5);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.data.currentStage, 5);
  });

  it('a later un-approved revision re-closes the gate', async () => {
    const id = (await submit(writer.token)).body.data.id;
    await decide(reviewer.token, id, { decision: 'approve' });
    await submit(writer.token, { draftText: 'Major rewrite after approval' }); // pending revision 2
    assert.equal((await setStage(writer.token, 5)).status, 409);
  });

  it('is enforced on every path that can change the stage (PATCH case, PUT workflow-tasks)', async () => {
    assert.equal((await call('PATCH', `/api/cases/${kase.id}`, { token: writer.token, body: { currentStage: 5 } })).status, 409);
    assert.equal((await call('PUT', `/api/cases/${kase.id}/workflow-tasks`, { token: writer.token, body: { workflowTasks: [], currentStage: 6 } })).status, 409);
    assert.equal((await db.case.findUnique({ where: { id: kase.id } }))!.currentStage, 4);
  });

  it('does not constrain earlier moves or moving backwards', async () => {
    assert.equal((await setStage(writer.token, 3)).status, 200);
    assert.equal((await setStage(writer.token, 4)).status, 200);
    assert.equal((await setStage(writer.token, 2)).status, 200);
  });

  it('admin override requires an explicit flag, is audited, and is admin-only', async () => {
    assert.equal((await setStage(admin.token, 5)).status, 409);
    assert.equal((await setStage(writer.token, 5, { overrideReviewGate: true })).status, 409);
    const r = await setStage(admin.token, 5, { overrideReviewGate: true });
    assert.equal(r.status, 200);
    await new Promise(res => setTimeout(res, 20));
    assert.equal((await db.auditLog.findMany({ where: { action: 'REVIEW_GATE_OVERRIDE' } })).length, 1);
  });

  it('keeps the 7-stage limit and ignores clients/unassigned staff', async () => {
    assert.equal((await setStage(admin.token, 8)).status, 400);
    assert.equal((await setStage(admin.token, 0)).status, 400);
    assert.equal((await setStage(otherWriter.token, 3)).status, 403);
    assert.equal((await setStage(client.token, 3)).status, 403);
    assert.equal((await setStage(reviewer.token, 3)).status, 200); // assigned reviewer
  });

  it('the gate endpoint reports state to case staff only', async () => {
    const id = (await submit(writer.token)).body.data.id;
    let g = await call('GET', `/api/reviews/gate/${kase.caseNumber}`, { token: writer.token });
    assert.equal(g.body.data.approved, false);
    assert.equal(g.body.data.latestStatus, 'Pending');
    await decide(reviewer.token, id, { decision: 'approve' });
    g = await call('GET', `/api/reviews/gate/${kase.caseNumber}`, { token: reviewer.token });
    assert.equal(g.body.data.approved, true);
    assert.equal((await call('GET', `/api/reviews/gate/${kase.caseNumber}`, { token: otherWriter.token })).status, 403);
  });
});
