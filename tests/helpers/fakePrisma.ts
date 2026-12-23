// Minimal in-memory stand-in for PrismaClient used ONLY by tests, so no test can ever reach a real DB.
import crypto from 'crypto';

type Rec = Record<string, any>;

const eq = (a: any, b: any) => {
  if (a == null && b == null) return true;
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase(); // MySQL ci collation
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
};

const matchField = (val: any, cond: any): boolean => {
  if (cond === null) return val == null;
  if (cond instanceof Date || typeof cond !== 'object') return eq(val, cond);
  if ('in' in cond) return cond.in.some((x: any) => eq(val, x));
  if ('contains' in cond) return String(val ?? '').toLowerCase().includes(String(cond.contains).toLowerCase());
  if ('equals' in cond) return eq(val, cond.equals);
  if ('not' in cond) return !matchField(val, cond.not);
  throw new Error('fakePrisma: unsupported condition ' + JSON.stringify(cond));
};

const matches = (rec: Rec, where?: Rec): boolean => {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === 'AND') { if (!(Array.isArray(v) ? v : [v]).every(w => matches(rec, w))) return false; }
    else if (k === 'OR') { if (!(v as any[]).some(w => matches(rec, w))) return false; }
    else if (k === 'NOT') { if ((Array.isArray(v) ? v : [v]).some(w => matches(rec, w))) return false; }
    else if (!matchField(rec[k], v)) return false;
  }
  return true;
};

const sortRecs = (rows: Rec[], orderBy: any) => {
  if (!orderBy) return rows;
  const list = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const o of list) {
      const [[f, dir]] = Object.entries(o) as any;
      const av = a[f], bv = b[f];
      if (av === bv) continue;
      const cmp = av > bv ? 1 : -1;
      return dir === 'desc' ? -cmp : cmp;
    }
    return 0;
  });
};

const pick = (rec: Rec, select?: Rec) => {
  if (!select) return { ...rec };
  const out: Rec = {};
  for (const k of Object.keys(select)) if (select[k]) out[k] = rec[k];
  return out;
};

class Model {
  rows: Rec[] = [];
  constructor(private defaults: () => Rec, private joins: (rec: Rec, include: Rec) => Rec = (r) => r) {}
  private shape(r: Rec, select?: Rec, include?: Rec) { return include ? this.joins(pick(r, select), include) : pick(r, select); }
  async create({ data }: any) {
    const rec = { id: crypto.randomUUID(), ...this.defaults(), ...data };
    this.rows.push(rec);
    return { ...rec };
  }
  async findUnique({ where, select, include }: any) {
    const r = this.rows.find(x => matches(x, where));
    return r ? this.shape(r, select, include) : null;
  }
  async findFirst({ where, orderBy, select, include }: any = {}) {
    const r = sortRecs(this.rows.filter(x => matches(x, where)), orderBy)[0];
    return r ? this.shape(r, select, include) : null;
  }
  async findMany({ where, orderBy, select, include }: any = {}) {
    return sortRecs(this.rows.filter(x => matches(x, where)), orderBy).map(r => this.shape(r, select, include));
  }
  async update({ where, data }: any) {
    const r = this.rows.find(x => matches(x, where));
    if (!r) throw new Error('fakePrisma: record not found');
    Object.assign(r, data);
    return { ...r };
  }
  async updateMany({ where, data }: any) {
    const hits = this.rows.filter(x => matches(x, where));
    hits.forEach(r => Object.assign(r, data));
    return { count: hits.length };
  }
  async delete({ where }: any) {
    const i = this.rows.findIndex(x => matches(x, where));
    if (i < 0) throw new Error('fakePrisma: record not found');
    return this.rows.splice(i, 1)[0];
  }
  async deleteMany({ where }: any = {}) {
    const keep = this.rows.filter(x => !matches(x, where));
    const count = this.rows.length - keep.length;
    this.rows = keep;
    return { count };
  }
  async count({ where }: any = {}) {
    return this.rows.filter(x => matches(x, where)).length;
  }
}

export class FakePrisma {
  user = new Model(() => ({ status: 'Active', createdAt: new Date() }));
  client = new Model(() => ({ status: 'Active' }),
    (rec, include) => ({ ...rec, ...(include.cases ? { cases: this.case.rows.filter(c => c.clientId === rec.id).map(c => ({ ...c })) } : {}) }));
  case: Model = new Model(() => ({ currentStage: 1, notes: null, status: 'Draft', riskLevel: 'medium', lastUpdated: new Date() }),
    (rec, include) => ({ ...rec, ...(include.client ? { client: ((): any => { const c = this.client.rows.find(x => x.id === rec.clientId); return c ? { ...c } : null; })() } : {}), ...(include.documents ? { documents: this.document.rows.filter(d => d.caseId === rec.id).map(d => ({ ...d })) } : {}) }));
  task = new Model(() => ({ completed: false, status: 'Pending', description: null, assignedToId: null, priority: 'medium', createdAt: new Date() }));
  review = new Model(() => ({ status: 'Pending', stageId: 4, revision: 1, submittedAt: new Date(), previousReviewId: null, decisionNotes: null, decidedAt: null, reviewerId: null }));
  reviewNote = new Model(() => ({ createdAt: new Date() }));
  auditLog = new Model(() => ({}));
  recommender = new Model(() => ({}));
  document = new Model(() => ({}));
  payment = new Model(() => ({}));
  message = new Model(() => ({}));
  appointment = new Model(() => ({}));
  template = new Model(() => ({}));

  // Transactions run one at a time: this models the InnoDB row lock the real submit/rename code relies on
  // (it is NOT a proof of behaviour on a real MariaDB).
  private txQueue: Promise<any> = Promise.resolve();
  $transaction = (fn: (tx: any) => Promise<any>) => {
    const run = this.txQueue.then(() => fn(this));
    this.txQueue = run.catch(() => undefined);
    return run;
  };

  reset() {
    for (const v of Object.values(this)) if (v instanceof Model) v.rows = [];
  }
}
