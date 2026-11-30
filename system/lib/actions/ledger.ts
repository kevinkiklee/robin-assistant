import { createHash } from 'node:crypto';
import type { RobinDb } from '../../brain/memory/db.ts';

/**
 * The only module that changes action_ledger rows. Every transition is one
 * `UPDATE ... WHERE id = ? AND status = ?`; zero rows changed throws, so an illegal
 * move (a second send, an unapproved send) cannot happen.
 */

export type ActionKind = 'gmail.draft' | 'calendar.event' | 'gmail.send';
export type ActionClass = 'reversible' | 'irreversible';
export type ActionStatus =
  | 'staged'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'executing'
  | 'done'
  | 'failed'
  | 'unknown'
  | 'undone';

/** Every ActionStatus, for callers that validate user input. */
export const ACTION_STATUSES = [
  'staged',
  'approved',
  'rejected',
  'expired',
  'executing',
  'done',
  'failed',
  'unknown',
  'undone',
] as const satisfies readonly ActionStatus[];
// Fails to compile if a status is added to the type but not to the list above.
const _allStatusesListed: ActionStatus extends (typeof ACTION_STATUSES)[number] ? true : never =
  true;
void _allStatusesListed;

export const KIND_CLASS: Readonly<Record<ActionKind, ActionClass>> = Object.freeze({
  'gmail.send': 'irreversible',
  'gmail.draft': 'reversible',
  'calendar.event': 'reversible',
});

const IRREVERSIBLE_KINDS = (Object.keys(KIND_CLASS) as ActionKind[]).filter(
  (k) => KIND_CLASS[k] === 'irreversible',
);
const IRREVERSIBLE_SQL = IRREVERSIBLE_KINDS.map((k) => `'${k}'`).join(', ');

export interface ActionRow {
  id: number;
  idempotencyKey: string;
  kind: ActionKind;
  class: ActionClass;
  payload: unknown;
  payloadHash: string;
  requestedBy: string;
  reason: string | null;
  status: ActionStatus;
  createdAt: string;
  expiresAt: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  externalRef: string | null;
  undo: unknown | null;
  error: string | null;
}

export class ActionStateError extends Error {
  constructor(id: number, transition: string, current: string) {
    super(`action ${id}: cannot ${transition} (current status: ${current})`);
    this.name = 'ActionStateError';
  }
}

/** Parse SQLite's 'YYYY-MM-DD HH:MM:SS' (UTC) or an ISO-8601 string to epoch ms. NaN if invalid. */
export function parseDbTime(s: string): number {
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  return Date.parse(iso);
}

/** JSON with object keys sorted at every depth. Throws on values JSON cannot hold faithfully. */
export function canonicalJson(value: unknown): string {
  return encode(value);
}

function encode(v: unknown): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return JSON.stringify(v);
    case 'number':
      if (!Number.isFinite(v)) throw new TypeError('canonicalJson: non-finite number');
      return JSON.stringify(v);
    case 'object': {
      if (typeof (v as { toJSON?: unknown }).toJSON === 'function') {
        const j = (v as { toJSON: () => unknown }).toJSON();
        if (j !== null && typeof j === 'object') return encodePlain(j);
        return encode(j);
      }
      return encodePlain(v);
    }
    default:
      throw new TypeError(`canonicalJson: cannot represent ${typeof v}`);
  }
}

function encodePlain(v: object): string {
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (let i = 0; i < v.length; i++) parts.push(encode(i in v ? v[i] : undefined));
    return `[${parts.join(',')}]`;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError('canonicalJson: only plain objects and arrays');
  }
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(o[k])}`).join(',')}}`;
}

export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

interface RawRow {
  id: number;
  idempotency_key: string;
  kind: ActionKind;
  class: ActionClass;
  payload: string;
  payload_hash: string;
  requested_by: string;
  reason: string | null;
  status: ActionStatus;
  created_at: string;
  expires_at: string | null;
  decided_at: string | null;
  executed_at: string | null;
  external_ref: string | null;
  undo: string | null;
  error: string | null;
}

function toRow(r: RawRow): ActionRow {
  return {
    id: r.id,
    idempotencyKey: r.idempotency_key,
    kind: r.kind,
    class: r.class,
    payload: JSON.parse(r.payload),
    payloadHash: r.payload_hash,
    requestedBy: r.requested_by,
    reason: r.reason,
    status: r.status,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    decidedAt: r.decided_at,
    executedAt: r.executed_at,
    externalRef: r.external_ref,
    undo: r.undo === null ? null : JSON.parse(r.undo),
    error: r.error,
  };
}

export function getAction(db: RobinDb, id: number): ActionRow | null {
  const r = db.prepare('SELECT * FROM action_ledger WHERE id = ?').get(id) as RawRow | undefined;
  return r ? toRow(r) : null;
}

export function getActionByKey(db: RobinDb, key: string): ActionRow | null {
  const r = db.prepare('SELECT * FROM action_ledger WHERE idempotency_key = ?').get(key) as
    | RawRow
    | undefined;
  return r ? toRow(r) : null;
}

export function listActions(
  db: RobinDb,
  f: { status?: ActionStatus; limit?: number } = {},
): ActionRow[] {
  const limit = f.limit ?? 100;
  const rows = (
    f.status
      ? db
          .prepare('SELECT * FROM action_ledger WHERE status = ? ORDER BY id DESC LIMIT ?')
          .all(f.status, limit)
      : db.prepare('SELECT * FROM action_ledger ORDER BY id DESC LIMIT ?').all(limit)
  ) as RawRow[];
  return rows.map(toRow);
}

export function stageAction(
  db: RobinDb,
  input: {
    idempotencyKey: string;
    kind: ActionKind;
    class: ActionClass;
    payload: unknown;
    requestedBy: string;
    reason?: string | null;
    expiresAt?: Date | null;
    now?: Date;
  },
): { row: ActionRow; created: boolean } {
  if (KIND_CLASS[input.kind] === undefined) throw new Error(`unknown action kind: ${input.kind}`);
  if (KIND_CLASS[input.kind] !== input.class) {
    throw new Error(`action kind ${input.kind} is ${KIND_CLASS[input.kind]}, not ${input.class}`);
  }
  const payload = canonicalJson(input.payload);
  const hash = payloadHash(input.payload);
  const res = db
    .prepare(
      `INSERT INTO action_ledger
         (idempotency_key, kind, class, payload, payload_hash, requested_by, reason, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    )
    .run(
      input.idempotencyKey,
      input.kind,
      input.class,
      payload,
      hash,
      input.requestedBy,
      input.reason ?? null,
      input.expiresAt ? input.expiresAt.toISOString() : null,
    );
  const row = getActionByKey(db, input.idempotencyKey);
  if (!row) throw new Error(`stageAction: row for key vanished`);
  return { row, created: res.changes === 1 };
}

function fail(db: RobinDb, id: number, transition: string): never {
  const cur = getAction(db, id);
  throw new ActionStateError(id, transition, cur ? cur.status : 'missing');
}

export function beginAction(db: RobinDb, id: number, now: Date = new Date()): ActionRow {
  const iso = now.toISOString();
  const res = db
    .prepare(
      `UPDATE action_ledger SET status = 'executing', executed_at = ?
       WHERE id = ? AND (
         (class = 'reversible' AND status = 'staged' AND kind NOT IN (${IRREVERSIBLE_SQL}))
         OR (status = 'approved' AND (class = 'irreversible' OR kind IN (${IRREVERSIBLE_SQL}))
             AND (expires_at IS NULL OR julianday(expires_at) > julianday(?)))
       )`,
    )
    .run(iso, id, iso);
  if (res.changes === 0) fail(db, id, 'begin (to executing)');
  return getAction(db, id) as ActionRow;
}

export function completeAction(
  db: RobinDb,
  id: number,
  r: { externalRef?: string; undo?: unknown },
  _now: Date = new Date(),
): void {
  const res = db
    .prepare(
      `UPDATE action_ledger SET status = 'done', external_ref = ?, undo = ?
       WHERE id = ? AND status = 'executing'`,
    )
    .run(r.externalRef ?? null, r.undo === undefined ? null : canonicalJson(r.undo), id);
  if (res.changes === 0) fail(db, id, 'complete (to done)');
}

export function failAction(db: RobinDb, id: number, error: string, _now: Date = new Date()): void {
  const res = db
    .prepare(
      `UPDATE action_ledger SET status = 'failed', error = ? WHERE id = ? AND status = 'executing'`,
    )
    .run(error, id);
  if (res.changes === 0) fail(db, id, 'fail (to failed)');
}

/** An approved send found unsendable before any external call: approved -> failed, no executed_at. */
export function failApproved(
  db: RobinDb,
  id: number,
  error: string,
  _now: Date = new Date(),
): void {
  const res = db
    .prepare(
      `UPDATE action_ledger SET status = 'failed', error = ?
       WHERE id = ? AND status = 'approved' AND (class = 'irreversible' OR kind IN (${IRREVERSIBLE_SQL}))`,
    )
    .run(error, id);
  if (res.changes === 0) fail(db, id, 'fail (approved to failed)');
}

export function decideAction(
  db: RobinDb,
  id: number,
  decision: 'approved' | 'rejected',
  now: Date = new Date(),
): ActionRow {
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new Error(`decideAction: invalid decision ${String(decision)}`);
  }
  const iso = now.toISOString();
  const expired = db
    .prepare(
      `UPDATE action_ledger SET status = 'expired'
       WHERE id = ? AND class = 'irreversible' AND status = 'staged'
         AND expires_at IS NOT NULL AND julianday(expires_at) <= julianday(?)`,
    )
    .run(id, iso);
  if (expired.changes > 0) throw new ActionStateError(id, `decide (to ${decision})`, 'expired');
  const res = db
    .prepare(
      `UPDATE action_ledger SET status = ?, decided_at = ?
       WHERE id = ? AND class = 'irreversible' AND status = 'staged'
         AND (expires_at IS NULL OR julianday(expires_at) > julianday(?))`,
    )
    .run(decision, iso, id, iso);
  if (res.changes === 0) fail(db, id, `decide (to ${decision})`);
  return getAction(db, id) as ActionRow;
}

export function expireStaged(db: RobinDb, now: Date = new Date()): number {
  return db
    .prepare(
      `UPDATE action_ledger SET status = 'expired'
       WHERE class = 'irreversible' AND status IN ('staged', 'approved')
         AND expires_at IS NOT NULL AND julianday(expires_at) <= julianday(?)`,
    )
    .run(now.toISOString()).changes;
}

export function recoverExecuting(db: RobinDb, olderThanMs: number, now: Date = new Date()): number {
  if (!(olderThanMs > 0)) throw new Error('recoverExecuting: olderThanMs must be positive');
  const cutoff = new Date(now.getTime() - olderThanMs).toISOString();
  return db
    .prepare(
      `UPDATE action_ledger SET status = 'unknown', error = 'interrupted: outcome unknown'
       WHERE status = 'executing' AND executed_at IS NOT NULL
         AND julianday(executed_at) < julianday(?)`,
    )
    .run(cutoff).changes;
}

export function markUndone(db: RobinDb, id: number): void {
  const res = db
    .prepare(
      `UPDATE action_ledger SET status = 'undone'
       WHERE id = ? AND class = 'reversible' AND status = 'done'`,
    )
    .run(id);
  if (res.changes === 0) fail(db, id, 'undo (to undone)');
}
