/**
 * Case.notes used to hold three unrelated things in one TEXT column (free-text staff notes,
 * workflow-task JSON, and creation markers), so saving one destroyed the others.
 *
 * Without a schema change, the column now holds a single JSON envelope:
 *   { staffNotes: string, workflowTasks: [...], lastUpdated: iso, ...otherKeys }
 * Each writer only changes its own key and preserves the rest. Legacy values are read
 * transparently (plain text => staffNotes; { workflowTasks, rawNotes } => both) and
 * migrated lazily on the next write, so no existing data is lost and no data migration
 * is needed. Audit history lives in the AuditLog table, never in this column.
 * (A later schema step can move these into dedicated columns; see the migration plan.)
 */

export interface ParsedNotes {
  staffNotes: string;
  workflowTasks: any[] | null;
  extra: Record<string, any>;
}

const RESERVED = new Set(['staffNotes', 'workflowTasks', 'rawNotes', 'lastUpdated']);

export const parseNotes = (raw: string | null | undefined): ParsedNotes => {
  if (raw === null || raw === undefined || raw === '') {
    return { staffNotes: '', workflowTasks: null, extra: {} };
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { staffNotes: raw, workflowTasks: null, extra: {} };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { staffNotes: raw, workflowTasks: null, extra: {} };
  }
  const extra: Record<string, any> = {};
  for (const [k, v] of Object.entries(parsed)) if (!RESERVED.has(k)) extra[k] = v;
  const staffNotes =
    typeof parsed.staffNotes === 'string' ? parsed.staffNotes :
    typeof parsed.rawNotes === 'string' ? parsed.rawNotes : '';
  const workflowTasks = Array.isArray(parsed.workflowTasks) ? parsed.workflowTasks : null;
  return { staffNotes, workflowTasks, extra };
};

export const serializeNotes = (n: ParsedNotes): string | null => {
  const hasExtra = Object.keys(n.extra).length > 0;
  if (!n.workflowTasks && !hasExtra) {
    return n.staffNotes ? n.staffNotes : null; // plain text, same shape the column always accepted
  }
  return JSON.stringify({
    ...n.extra,
    staffNotes: n.staffNotes,
    workflowTasks: n.workflowTasks,
    lastUpdated: new Date().toISOString()
  });
};

/** Returns the new column value after applying only the supplied parts. */
export const applyNotesUpdate = (
  current: string | null | undefined,
  update: { staffNotes?: string | null; workflowTasks?: any[] }
): string | null => {
  const parsed = parseNotes(current);
  if (update.staffNotes !== undefined) parsed.staffNotes = update.staffNotes ?? '';
  if (update.workflowTasks !== undefined) parsed.workflowTasks = update.workflowTasks;
  return serializeNotes(parsed);
};

/**
 * Older clients saved the *whole raw column* (the JSON blob) back as "staff notes". If that
 * happens, unwrap it so the envelope never nests and stale workflow data is never restored.
 */
export const sanitizeIncomingStaffNotes = (incoming: string | null | undefined): string => {
  if (incoming === null || incoming === undefined) return '';
  const trimmed = incoming.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && ('workflowTasks' in obj || 'staffNotes' in obj || 'rawNotes' in obj)) {
        return typeof obj.staffNotes === 'string' ? obj.staffNotes : typeof obj.rawNotes === 'string' ? obj.rawNotes : '';
      }
    } catch { /* plain text that happens to start with { */ }
  }
  return incoming;
};

const REVIEW_META_KEYS = ['latestReview', 'reviewHistory', 'redlineDrafts', 'reviewMeta'];

/**
 * True when the incoming notes value is review-workbench metadata serialized as JSON
 * (e.g. {"latestReview":…,"reviewHistory":[…]}). Reviews live in the Review tables; this payload must
 * never be stored as Case.notes, so callers drop it instead of letting it become "staff notes".
 */
export const isReviewMetadataPayload = (incoming: unknown): boolean => {
  if (typeof incoming !== 'string') return false;
  const t = incoming.trim();
  if (!t.startsWith('{')) return false;
  try {
    const obj = JSON.parse(t);
    return !!obj && typeof obj === 'object' && !Array.isArray(obj) && REVIEW_META_KEYS.some(k => k in obj);
  } catch { return false; }
};
