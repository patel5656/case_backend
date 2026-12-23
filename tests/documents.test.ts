import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startServer, makeClient, resetState, addUser, addClientWithCase, db } from './helpers/testApp.js';
import { signUpload, extractUploadName } from '../src/services/fileAccessService.js';

// Run with an isolated working directory so uploaded test files never land in the real ./uploads.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-docs-'));
const originalCwd = process.cwd();
process.chdir(sandbox);

let srv: Awaited<ReturnType<typeof startServer>>;
let call: ReturnType<typeof makeClient>;
before(async () => { srv = await startServer(); call = makeClient(srv.url); });
after(async () => { await srv.close(); process.chdir(originalCwd); fs.rmSync(sandbox, { recursive: true, force: true }); });

let admin: any, writer: any, otherWriter: any, reviewer: any, otherReviewer: any, clientA: any, clientB: any, caseA: any, caseB: any;

beforeEach(async () => {
  resetState();
  admin = await addUser({ name: 'Ada Admin', email: 'admin@t.com', role: 'admin' });
  writer = await addUser({ name: 'Wendy Writer', email: 'w@t.com', role: 'writer' });
  otherWriter = await addUser({ name: 'Otto Other', email: 'o@t.com', role: 'writer' });
  reviewer = await addUser({ name: 'Rita Reviewer', email: 'r@t.com', role: 'reviewer' });
  otherReviewer = await addUser({ name: 'Rex Reviewer', email: 'rx@t.com', role: 'reviewer' });
  clientA = await addUser({ name: 'Cli A', email: 'a@c.com', role: 'client' });
  clientB = await addUser({ name: 'Cli B', email: 'b@c.com', role: 'client' });
  ({ kase: caseA } = await addClientWithCase({ email: 'a@c.com', caseNumber: 'NIW-2026-001', writer: 'Wendy Writer', reviewer: 'Rita Reviewer' }));
  ({ kase: caseB } = await addClientWithCase({ email: 'b@c.com', caseNumber: 'NIW-2026-002', writer: 'Otto Other', reviewer: 'Rex Reviewer' }));
});

const upload = async (token: string | null, fields: Record<string, string>, fileName = 'evidence.pdf', content = 'PDF-BYTES') => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append('file', new Blob([content], { type: 'application/pdf' }), fileName);
  const r = await fetch(srv.url + '/api/documents', { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: fd });
  let body: any = null; try { body = await r.json(); } catch { /* */ }
  return { status: r.status, body };
};
const putDoc = (caseId: string, over: any = {}) =>
  db.document.create({ data: { caseId, name: 'seed.pdf', category: 'CV', fileSize: '1 KB', uploadedBy: 'x', fileUrl: 'http://localhost:5005/uploads/seed.pdf', cloudinaryId: 'seed.pdf', status: 'Pending Review', ...over } });
const ids = (r: any) => r.body.data.map((d: any) => d.id);

describe('upload permissions and validation', () => {
  it('rejects unauthenticated callers', async () => {
    assert.equal((await upload(null, { caseId: caseA.id, category: 'CV' })).status, 401);
  });
  it('rejects an invalid caseId instead of attaching the file to another case', async () => {
    const r = await upload(admin.token, { caseId: 'no-such-case', category: 'CV' });
    assert.equal(r.status, 400);
    assert.equal(r.body.details[0].field, 'caseId');
    assert.equal(await db.document.count(), 0);
    assert.deepEqual(fs.existsSync('uploads') ? fs.readdirSync('uploads') : [], []);
  });
  it('allows admin, the case writer, the case reviewer and the case client', async () => {
    for (const t of [admin, writer, reviewer, clientA]) {
      const r = await upload(t.token, { caseId: caseA.id, category: 'CV' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.data.caseId, caseA.id);
    }
    assert.equal(await db.document.count({ where: { caseId: caseA.id } }), 4);
  });
  it('refuses unassigned staff and other clients', async () => {
    for (const t of [otherWriter, otherReviewer, clientB]) {
      assert.equal((await upload(t.token, { caseId: caseA.id, category: 'CV' })).status, 403);
    }
    assert.equal(await db.document.count(), 0);
  });
  it('attribution comes from the account, not from the request body', async () => {
    const r = await upload(clientA.token, { caseId: caseA.id, category: 'CV', uploadedBy: 'Case Administrator' });
    assert.equal(r.body.data.uploadedBy, 'Cli A');
    assert.equal(r.body.data.status, 'Pending Review');
  });
  it('blocks executable / active-content file types', async () => {
    for (const n of ['x.html', 'x.svg', 'x.exe', 'x.js', 'x.php']) {
      assert.equal((await upload(admin.token, { caseId: caseA.id, category: 'CV' }, n)).status, 400, n);
    }
    assert.equal(await db.document.count(), 0);
  });
  it('returns a signed, working link and stores the unsigned path', async () => {
    const r = await upload(writer.token, { caseId: caseA.id, category: 'CV' }, 'my evidence.pdf', 'HELLO-BYTES');
    const url = r.body.data.fileUrl as string;
    assert.match(url, /\/uploads\/.+\?exp=\d+&sig=[0-9a-f]{64}$/);
    const stored = await db.document.findUnique({ where: { id: r.body.data.id } });
    assert.doesNotMatch(stored!.fileUrl, /sig=/);
    const got = await fetch(url);
    assert.equal(got.status, 200);
    assert.equal(await got.text(), 'HELLO-BYTES');
  });
});

describe('listing is scoped by case access', () => {
  let dA: any, dB: any;
  beforeEach(async () => { dA = await putDoc(caseA.id, { name: 'A.pdf' }); dB = await putDoc(caseB.id, { name: 'B.pdf', cloudinaryId: 'b.pdf', fileUrl: 'http://localhost:5005/uploads/b.pdf' }); });

  it('clients see only their own documents', async () => {
    assert.deepEqual(ids(await call('GET', '/api/documents', { token: clientA.token })), [dA.id]);
    assert.deepEqual(ids(await call('GET', '/api/documents', { token: clientB.token })), [dB.id]);
  });
  it('staff see documents of cases they are assigned to; admins see all', async () => {
    assert.deepEqual(ids(await call('GET', '/api/documents', { token: writer.token })), [dA.id]);
    assert.deepEqual(ids(await call('GET', '/api/documents', { token: reviewer.token })), [dA.id]);
    assert.deepEqual(ids(await call('GET', '/api/documents', { token: otherWriter.token })), [dB.id]);
    assert.equal((await call('GET', '/api/documents', { token: admin.token })).body.data.length, 2);
  });
  it('a caseId filter cannot be used to read another case', async () => {
    assert.equal((await call('GET', `/api/documents?caseId=${caseB.id}`, { token: clientA.token })).status, 403);
    assert.equal((await call('GET', `/api/documents?caseId=${caseA.id}`, { token: clientB.token })).status, 403);
    assert.equal((await call('GET', `/api/documents?caseId=${caseA.id}`, { token: otherWriter.token })).status, 403);
    assert.equal((await call('GET', `/api/documents?caseId=${caseA.id}`, { token: clientA.token })).body.data.length, 1);
    assert.equal((await call('GET', `/api/documents?caseId=nope`, { token: admin.token })).status, 404);
  });
  it('requires authentication', async () => {
    assert.equal((await call('GET', '/api/documents')).status, 401);
  });
  it('legacy stored URLs (http://localhost:5005/uploads/x) are returned on the current host, signed', async () => {
    const r = await call('GET', '/api/documents', { token: clientA.token });
    const url = r.body.data[0].fileUrl as string;
    assert.ok(url.startsWith(srv.url + '/uploads/seed.pdf?exp='), url);
    assert.equal(extractUploadName(url), 'seed.pdf');
  });
  it('documents embedded in case payloads carry signed links too; staff notes stay hidden from clients', async () => {
    const r = await call('GET', `/api/cases/${caseA.id}`, { token: clientA.token });
    assert.equal(r.status, 200);
    assert.match(r.body.data.documents[0].fileUrl, /\?exp=\d+&sig=/);
    const list = await call('GET', '/api/cases', { token: writer.token });
    assert.match(list.body.data[0].documents[0].fileUrl, /\?exp=\d+&sig=/);
    assert.equal((await db.document.findUnique({ where: { id: dA.id } }))!.fileUrl, 'http://localhost:5005/uploads/seed.pdf');
  });
});

describe('/uploads is no longer public', () => {
  beforeEach(() => { fs.mkdirSync('uploads', { recursive: true }); fs.writeFileSync('uploads/seed.pdf', 'SEED'); fs.writeFileSync('uploads/orphan.pdf', 'ORPHAN'); fs.writeFileSync('uploads/b.pdf', 'B'); });

  it('rejects bare, tampered and expired links', async () => {
    assert.equal((await fetch(srv.url + '/uploads/seed.pdf')).status, 401);
    const { exp, sig } = signUpload('seed.pdf');
    assert.equal((await fetch(`${srv.url}/uploads/seed.pdf?exp=${exp}&sig=${sig}`)).status, 200);
    assert.equal((await fetch(`${srv.url}/uploads/seed.pdf?exp=${exp}&sig=${sig.replace(/.$/, c => (c === '0' ? '1' : '0'))}`)).status, 401);
    assert.equal((await fetch(`${srv.url}/uploads/seed.pdf?exp=${exp + 999}&sig=${sig}`)).status, 401); // exp is covered by the signature
    const old = signUpload('seed.pdf', -5);
    assert.equal((await fetch(`${srv.url}/uploads/seed.pdf?exp=${old.exp}&sig=${old.sig}`)).status, 401);
  });
  it('a signature for one file cannot be replayed on another', async () => {
    const { exp, sig } = signUpload('seed.pdf');
    assert.equal((await fetch(`${srv.url}/uploads/orphan.pdf?exp=${exp}&sig=${sig}`)).status, 401);
  });
  it('rejects path traversal', async () => {
    const { exp, sig } = signUpload('../package.json');
    for (const p of ['..%2Fpackage.json', '%2e%2e%2fpackage.json', 'a%5Cb.pdf']) {
      const r = await fetch(`${srv.url}/uploads/${p}?exp=${exp}&sig=${sig}`);
      assert.ok([400, 401, 404].includes(r.status), `${p} -> ${r.status}`);
      assert.notEqual(r.status, 200);
    }
  });
  it('Bearer access follows case-level permissions', async () => {
    await putDoc(caseA.id);
    await putDoc(caseB.id, { cloudinaryId: 'b.pdf', fileUrl: 'http://localhost:5005/uploads/b.pdf' });
    const get = (name: string, t: any) => fetch(`${srv.url}/uploads/${name}`, { headers: { Authorization: `Bearer ${t.token}` } }).then(r => r.status);
    assert.equal(await get('seed.pdf', clientA), 200);
    assert.equal(await get('seed.pdf', clientB), 403);
    assert.equal(await get('seed.pdf', writer), 200);
    assert.equal(await get('seed.pdf', otherWriter), 403);
    assert.equal(await get('b.pdf', clientA), 403);
    assert.equal(await get('seed.pdf', admin), 200);
  });
  it('files without a document record are admin-only over Bearer', async () => {
    const get = (t: any) => fetch(`${srv.url}/uploads/orphan.pdf`, { headers: { Authorization: `Bearer ${t.token}` } }).then(r => r.status);
    assert.equal(await get(admin), 200);
    assert.equal(await get(writer), 403);
    assert.equal(await get(clientA), 403);
  });
  it('responses are not cacheable by shared caches', async () => {
    const { exp, sig } = signUpload('seed.pdf');
    const r = await fetch(`${srv.url}/uploads/seed.pdf?exp=${exp}&sig=${sig}`);
    assert.match(r.headers.get('cache-control') || '', /no-store/);
  });
});

describe('status changes and deletion', () => {
  let doc: any;
  beforeEach(async () => { doc = await putDoc(caseA.id); });
  const patch = (t: any, body: any, p = '') => call('PATCH', `/api/documents/${doc.id}${p}`, { token: t.token, body });

  it('admins, and the case writer/reviewer, may change status', async () => {
    for (const t of [admin, writer, reviewer]) assert.equal((await patch(t, { status: 'Verified' })).status, 200);
    assert.equal((await call('PUT', `/api/documents/${doc.id}`, { token: admin.token, body: { status: 'Approved' } })).body.data.status, 'Approved');
    assert.equal((await patch(reviewer, { status: 'Needs Revision' }, '/status')).status, 200);
  });
  it('clients and unassigned staff cannot', async () => {
    for (const t of [clientA, clientB, otherWriter, otherReviewer]) assert.equal((await patch(t, { status: 'Approved' })).status, 403);
    assert.equal((await db.document.findUnique({ where: { id: doc.id } }))!.status, 'Pending Review');
  });
  it('rejects invalid statuses and restricts the AI summary to admins', async () => {
    assert.equal((await patch(admin, { status: 'Hacked' })).status, 400);
    assert.equal((await patch(writer, { aiSummary: 'x' })).status, 403);
    assert.equal((await patch(admin, { aiSummary: 'ok' })).status, 200);
  });
  it('only administrators can delete', async () => {
    for (const t of [writer, reviewer, clientA, otherWriter, clientB]) {
      assert.equal((await call('DELETE', `/api/documents/${doc.id}`, { token: t.token })).status, 403);
    }
    assert.equal(await db.document.count(), 1);
    assert.equal((await call('DELETE', `/api/documents/${doc.id}`, { token: admin.token })).status, 200);
    assert.equal(await db.document.count(), 0);
    assert.equal((await call('DELETE', `/api/documents/${doc.id}`, { token: admin.token })).status, 404);
  });
  it('unknown documents are 404 for everyone', async () => {
    assert.equal((await call('PATCH', '/api/documents/nope', { token: admin.token, body: { status: 'Verified' } })).status, 404);
  });
});
