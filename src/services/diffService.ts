/**
 * Redline = old draft vs new draft comparison with highlighted additions and deletions.
 * Deliberately simple (LCS over lines, then words inside changed blocks); no tracked-changes
 * infrastructure and no editor.
 */

export type DiffType = 'equal' | 'add' | 'delete';
export interface DiffSegment { type: DiffType; text: string }

const LCS_CELL_LIMIT = 4_000_000;

const lcsOps = <T>(a: T[], b: T[]): { type: DiffType; value: T }[] => {
  // Trim common prefix/suffix first (cheap and handles most edits).
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  const out: { type: DiffType; value: T }[] = [];
  for (let i = 0; i < start; i++) out.push({ type: 'equal', value: a[i] });

  const A = a.slice(start, endA), B = b.slice(start, endB);
  if (A.length && B.length && A.length * B.length > LCS_CELL_LIMIT) {
    // Too large to align precisely: report the block as replaced rather than hang the server.
    A.forEach(v => out.push({ type: 'delete', value: v }));
    B.forEach(v => out.push({ type: 'add', value: v }));
  } else if (!A.length || !B.length) {
    A.forEach(v => out.push({ type: 'delete', value: v }));
    B.forEach(v => out.push({ type: 'add', value: v }));
  } else {
    const w = B.length + 1;
    const dp = new Uint32Array((A.length + 1) * w);
    for (let i = A.length - 1; i >= 0; i--) {
      for (let j = B.length - 1; j >= 0; j--) {
        dp[i * w + j] = A[i] === B[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < A.length && j < B.length) {
      if (A[i] === B[j]) { out.push({ type: 'equal', value: A[i] }); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { out.push({ type: 'delete', value: A[i++] }); }
      else { out.push({ type: 'add', value: B[j++] }); }
    }
    while (i < A.length) out.push({ type: 'delete', value: A[i++] });
    while (j < B.length) out.push({ type: 'add', value: B[j++] });
  }

  for (let i = endA; i < a.length; i++) out.push({ type: 'equal', value: a[i] });
  return out;
};

const pushSegment = (segs: DiffSegment[], type: DiffType, text: string) => {
  if (!text) return;
  const last = segs[segs.length - 1];
  if (last && last.type === type) last.text += text;
  else segs.push({ type, text });
};

const wordTokens = (s: string) => s.split(/(\s+)/).filter(t => t !== '');

export const diffTexts = (oldText: string, newText: string): DiffSegment[] => {
  const a = (oldText ?? '').replace(/\r\n/g, '\n');
  const b = (newText ?? '').replace(/\r\n/g, '\n');
  const segs: DiffSegment[] = [];
  if (a === b) { pushSegment(segs, 'equal', a); return segs; }

  const linesA = a.split(/(?<=\n)/);
  const linesB = b.split(/(?<=\n)/);
  const lineOps = lcsOps(linesA, linesB);

  // Group consecutive delete/add runs and refine them at word level.
  let k = 0;
  while (k < lineOps.length) {
    if (lineOps[k].type === 'equal') { pushSegment(segs, 'equal', lineOps[k].value); k++; continue; }
    const dels: string[] = [], adds: string[] = [];
    while (k < lineOps.length && lineOps[k].type !== 'equal') {
      (lineOps[k].type === 'delete' ? dels : adds).push(lineOps[k].value);
      k++;
    }
    if (dels.length && adds.length) {
      for (const op of lcsOps(wordTokens(dels.join('')), wordTokens(adds.join('')))) pushSegment(segs, op.type, op.value);
    } else {
      pushSegment(segs, dels.length ? 'delete' : 'add', (dels.length ? dels : adds).join(''));
    }
  }
  return segs;
};

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const renderRedlineHtml = (segs: DiffSegment[]): string =>
  segs.map(s =>
    s.type === 'add' ? `<ins class="redline-add">${escapeHtml(s.text)}</ins>` :
    s.type === 'delete' ? `<del class="redline-del">${escapeHtml(s.text)}</del>` :
    escapeHtml(s.text)
  ).join('');

export const buildRedline = (oldText: string, newText: string) => {
  const segments = diffTexts(oldText, newText);
  const count = (t: DiffType) =>
    segments.filter(s => s.type === t).reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0);
  return {
    segments,
    html: renderRedlineHtml(segments),
    stats: { additions: count('add'), deletions: count('delete'), changed: segments.some(s => s.type !== 'equal') }
  };
};
