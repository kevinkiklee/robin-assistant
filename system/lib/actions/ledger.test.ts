import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb, type RobinDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import {
  ActionStateError,
  beginAction,
  canonicalJson,
  completeAction,
  decideAction,
  expireStaged,
  failAction,
  failApproved,
  getAction,
  getActionByKey,
  KIND_CLASS,
  listActions,
  markUndone,
  parseDbTime,
  payloadHash,
  recoverExecuting,
  stageAction,
} from './ledger.ts';

const T0 = new Date('2026-01-01T12:00:00.000Z');
const later = (ms: number) => new Date(T0.getTime() + ms);
const minutesLater = (m: number) => later(m * 60_000);

function freshDb(): RobinDb {
  const db = openDb(':memory:');
  applyMigrations(db, allMigrations);
  return db;
}

let n = 0;
function stage(
  db: RobinDb,
  cls: 'reversible' | 'irreversible',
  extra: { expiresAt?: Date | null } = {},
) {
  n += 1;
  return stageAction(db, {
    idempotencyKey: `key-${n}`,
    kind: cls === 'reversible' ? 'gmail.draft' : 'gmail.send',
    class: cls,
    payload: { subject: 'Sourdough starter', n },
    requestedBy: 'local',
    now: T0,
    ...extra,
  }).row;
}

function reversibleExecuting(db: RobinDb): number {
  const row = stage(db, 'reversible');
  beginAction(db, row.id, T0);
  return row.id;
}

function status(db: RobinDb, id: number) {
  return getAction(db, id)?.status;
}

function unchanged(db: RobinDb, id: number, fn: () => void) {
  const before = JSON.stringify(getAction(db, id));
  assert.throws(fn, ActionStateError);
  assert.equal(JSON.stringify(getAction(db, id)), before);
}

test('an irreversible row cannot begin from staged', () => {
  const db = freshDb();
  const row = stage(db, 'irreversible');
  unchanged(db, row.id, () => beginAction(db, row.id));
  db.close();
});

test('executing rows older than the cutoff become unknown and cannot begin again', () => {
  const db = freshDb();
  const id = reversibleExecuting(db);
  assert.equal(recoverExecuting(db, 600_000, minutesLater(11)), 1);
  const row = getAction(db, id);
  assert.equal(row?.status, 'unknown');
  assert.equal(row?.error, 'interrupted: outcome unknown');
  assert.throws(() => beginAction(db, id), ActionStateError);
  db.close();
});

test('recoverExecuting leaves a row started 9 minutes ago alone', () => {
  const db = freshDb();
  const id = reversibleExecuting(db);
  assert.equal(recoverExecuting(db, 600_000, minutesLater(9)), 0);
  assert.equal(status(db, id), 'executing');
  db.close();
});

test('same idempotency key returns the first row unchanged', () => {
  const db = freshDb();
  const first = stageAction(db, {
    idempotencyKey: 'dup',
    kind: 'gmail.draft',
    class: 'reversible',
    payload: { a: 1 },
    requestedBy: 'local',
  });
  const second = stageAction(db, {
    idempotencyKey: 'dup',
    kind: 'gmail.draft',
    class: 'reversible',
    payload: { a: 2 },
    requestedBy: 'local',
  });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.row.id, first.row.id);
  assert.deepEqual(second.row.payload, { a: 1 });
  assert.equal(getActionByKey(db, 'dup')?.id, first.row.id);
  assert.equal(getActionByKey(db, 'nope'), null);
  db.close();
});

test('canonicalJson ignores key order at every depth', () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 3 } }),
    canonicalJson({ a: { c: 3, d: [{ y: 2, z: 1 }] }, b: 1 }),
  );
  assert.equal(canonicalJson({ a: 1, u: undefined }), '{"a":1}');
  assert.equal(payloadHash({ a: 1, b: 2 }), payloadHash({ b: 2, a: 1 }));
  assert.match(payloadHash({ a: 1 }), /^[0-9a-f]{64}$/);
});

test('canonicalJson throws on values it cannot represent', () => {
  assert.throws(() => canonicalJson({ f: () => 1 }));
  assert.throws(() => canonicalJson({ n: Number.NaN }));
  assert.throws(() => canonicalJson([undefined]));
  assert.throws(() => canonicalJson({ n: 1n }));
  assert.throws(() => canonicalJson(Number.POSITIVE_INFINITY));
});

test('decideAction refuses an expired or already decided row', () => {
  const db = freshDb();
  const row = stage(db, 'irreversible', { expiresAt: minutesLater(60) });
  const decided = decideAction(db, row.id, 'approved', minutesLater(1));
  assert.equal(decided.status, 'approved');
  assert.ok(decided.decidedAt);
  unchanged(db, row.id, () => decideAction(db, row.id, 'rejected', minutesLater(2)));

  const old = stage(db, 'irreversible', { expiresAt: minutesLater(5) });
  assert.throws(() => decideAction(db, old.id, 'approved', minutesLater(10)), ActionStateError);
  assert.equal(status(db, old.id), 'expired');
  db.close();
});

test('decide on a reversible row throws and leaves it unchanged', () => {
  const db = freshDb();
  const row = stage(db, 'reversible');
  unchanged(db, row.id, () => decideAction(db, row.id, 'approved', T0));
  db.close();
});

test('legal paths: reversible and irreversible', () => {
  const db = freshDb();
  const r = stage(db, 'reversible');
  const begun = beginAction(db, r.id, minutesLater(1));
  assert.equal(begun.status, 'executing');
  assert.equal(begun.executedAt, minutesLater(1).toISOString());
  completeAction(
    db,
    r.id,
    { externalRef: 'draft-1', undo: { draftId: 'draft-1' } },
    minutesLater(2),
  );
  const done = getAction(db, r.id);
  assert.equal(done?.status, 'done');
  assert.equal(done?.externalRef, 'draft-1');
  assert.deepEqual(done?.undo, { draftId: 'draft-1' });
  assert.equal(done?.executedAt, minutesLater(1).toISOString());
  markUndone(db, r.id);
  assert.equal(status(db, r.id), 'undone');

  const i = stage(db, 'irreversible', { expiresAt: minutesLater(60) });
  decideAction(db, i.id, 'approved', minutesLater(1));
  beginAction(db, i.id, minutesLater(2));
  failAction(db, i.id, 'boom', minutesLater(3));
  assert.equal(getAction(db, i.id)?.status, 'failed');
  assert.equal(getAction(db, i.id)?.error, 'boom');
  db.close();
});

test('illegal transitions throw and leave the row unchanged', () => {
  const db = freshDb();
  const done = reversibleExecuting(db);
  completeAction(db, done, {});
  unchanged(db, done, () => beginAction(db, done));

  const staged = stage(db, 'reversible');
  unchanged(db, staged.id, () => completeAction(db, staged.id, {}));
  unchanged(db, staged.id, () => failAction(db, staged.id, 'x'));
  unchanged(db, staged.id, () => markUndone(db, staged.id));

  const failed = reversibleExecuting(db);
  failAction(db, failed, 'x');
  unchanged(db, failed, () => markUndone(db, failed));
  unchanged(db, failed, () => completeAction(db, failed, {}));

  assert.throws(() => beginAction(db, 9999), ActionStateError);
  db.close();
});

test('an ActionStateError names the id, transition and current status', () => {
  const db = freshDb();
  const row = stage(db, 'irreversible');
  try {
    beginAction(db, row.id);
    assert.fail('should throw');
  } catch (e) {
    assert.ok(e instanceof ActionStateError);
    assert.match(e.message, new RegExp(`${row.id}`));
    assert.match(e.message, /executing/);
    assert.match(e.message, /staged/);
  }
  db.close();
});

test('an approved row past expires_at cannot begin; expireStaged expires it', () => {
  const db = freshDb();
  const row = stage(db, 'irreversible', { expiresAt: minutesLater(10) });
  decideAction(db, row.id, 'approved', minutesLater(1));
  unchanged(db, row.id, () => beginAction(db, row.id, minutesLater(20)));

  const staged = stage(db, 'irreversible', { expiresAt: minutesLater(10) });
  const rev = stage(db, 'reversible');
  const fresh = stage(db, 'irreversible', { expiresAt: minutesLater(100) });
  assert.equal(expireStaged(db, minutesLater(20)), 2);
  assert.equal(status(db, row.id), 'expired');
  assert.equal(status(db, staged.id), 'expired');
  assert.equal(status(db, rev.id), 'staged');
  assert.equal(status(db, fresh.id), 'staged');
  db.close();
});

test('listActions filters by status and limit', () => {
  const db = freshDb();
  stage(db, 'reversible');
  stage(db, 'reversible');
  const id = reversibleExecuting(db);
  assert.equal(listActions(db, { status: 'executing' }).length, 1);
  assert.equal(listActions(db, { status: 'executing' })[0]?.id, id);
  assert.equal(listActions(db, { limit: 2 }).length, 2);
  assert.equal(listActions(db).length, 3);
  db.close();
});

test('parseDbTime handles SQLite and ISO forms', () => {
  assert.equal(parseDbTime('2026-01-01 12:00:00'), Date.parse('2026-01-01T12:00:00Z'));
  assert.equal(parseDbTime('2026-01-01T12:00:00.000Z'), Date.parse('2026-01-01T12:00:00Z'));
  assert.ok(Number.isNaN(parseDbTime('garbage')));
});

function insertRaw(
  db: RobinDb,
  f: {
    kind: string;
    cls: string;
    status: string;
    expiresAt?: string | null;
    executedAt?: string | null;
  },
): number {
  n += 1;
  return Number(
    db
      .prepare(
        `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by, status, expires_at, executed_at)
         VALUES (?, ?, ?, '{}', 'h', 'local', ?, ?, ?)`,
      )
      .run(`raw-${n}`, f.kind, f.cls, f.status, f.expiresAt ?? null, f.executedAt ?? null)
      .lastInsertRowid,
  );
}

const sqliteTime = (d: Date) => d.toISOString().replace('T', ' ').slice(0, 19);

test('KIND_CLASS maps kinds; staging a send as reversible throws and writes nothing', () => {
  assert.equal(KIND_CLASS['gmail.send'], 'irreversible');
  assert.equal(KIND_CLASS['gmail.draft'], 'reversible');
  assert.equal(KIND_CLASS['calendar.event'], 'reversible');
  const db = freshDb();
  assert.throws(() =>
    stageAction(db, {
      idempotencyKey: 'bad',
      kind: 'gmail.send',
      class: 'reversible',
      payload: {},
      requestedBy: 'local',
    }),
  );
  assert.throws(() =>
    stageAction(db, {
      idempotencyKey: 'bad2',
      kind: 'nope' as never,
      class: 'reversible',
      payload: {},
      requestedBy: 'local',
    }),
  );
  assert.equal(listActions(db).length, 0);
  db.close();
});

test('a send row with the wrong stored class cannot begin from staged', () => {
  const db = freshDb();
  const id = insertRaw(db, { kind: 'gmail.send', cls: 'reversible', status: 'staged' });
  unchanged(db, id, () => beginAction(db, id));
  db.close();
});

test('SQLite-format times compare correctly', () => {
  const db = freshDb();
  const future = insertRaw(db, {
    kind: 'gmail.send',
    cls: 'irreversible',
    status: 'staged',
    expiresAt: sqliteTime(minutesLater(60)),
  });
  assert.equal(decideAction(db, future, 'approved', T0).status, 'approved');

  const e = insertRaw(db, {
    kind: 'gmail.draft',
    cls: 'reversible',
    status: 'executing',
    executedAt: sqliteTime(minutesLater(-9)),
  });
  assert.equal(recoverExecuting(db, 600_000, T0), 0);
  assert.equal(status(db, e), 'executing');
  assert.equal(recoverExecuting(db, 600_000, minutesLater(2)), 1);
  assert.equal(status(db, e), 'unknown');
  db.close();
});

test('canonicalJson rejects non-plain values and holes; hashes distinguish types', () => {
  assert.throws(() => canonicalJson(new Map([[1, 2]])));
  assert.throws(() => canonicalJson(new Set([1])));
  // biome-ignore lint/suspicious/noSparseArray: testing holes
  assert.throws(() => canonicalJson([1, , 3]));
  assert.notEqual(payloadHash({ a: '1' }), payloadHash({ a: 1 }));
  assert.notEqual(payloadHash([]), payloadHash({}));
  assert.equal(
    canonicalJson({ d: new Date('2026-01-01T00:00:00.000Z') }),
    '{"d":"2026-01-01T00:00:00.000Z"}',
  );
});

test('markUndone on an irreversible done row throws', () => {
  const db = freshDb();
  const id = insertRaw(db, { kind: 'gmail.send', cls: 'irreversible', status: 'done' });
  unchanged(db, id, () => markUndone(db, id));
  db.close();
});

test('decideAction and recoverExecuting validate their arguments', () => {
  const db = freshDb();
  const row = stage(db, 'irreversible');
  assert.throws(() => decideAction(db, row.id, 'executing' as never, T0));
  assert.equal(status(db, row.id), 'staged');
  assert.throws(() => recoverExecuting(db, 0, T0));
  assert.throws(() => recoverExecuting(db, -5, T0));
  db.close();
});

test('terminal states never move', () => {
  const db = freshDb();
  const exp = minutesLater(60).toISOString();
  for (const st of ['rejected', 'expired', 'undone', 'unknown']) {
    const a = insertRaw(db, { kind: 'gmail.draft', cls: 'reversible', status: st, expiresAt: exp });
    const b = insertRaw(db, {
      kind: 'gmail.send',
      cls: 'irreversible',
      status: st,
      expiresAt: exp,
    });
    for (const x of [a, b]) {
      unchanged(db, x, () => beginAction(db, x, T0));
      unchanged(db, x, () => completeAction(db, x, {}));
      unchanged(db, x, () => failAction(db, x, 'e'));
      unchanged(db, x, () => decideAction(db, x, 'approved', T0));
      unchanged(db, x, () => markUndone(db, x));
    }
  }
  db.close();
});

test('failApproved moves only an approved irreversible row to failed, without stamping executed_at', () => {
  const db = freshDb();
  const id = stage(db, 'irreversible', { expiresAt: minutesLater(60) }).id;
  decideAction(db, id, 'approved', T0);
  failApproved(db, id, 'draft-changed', T0);
  const row = getAction(db, id);
  assert.equal(row?.status, 'failed');
  assert.equal(row?.error, 'draft-changed');
  assert.equal(row?.executedAt, null);
  db.close();
});

test('failApproved refuses every non-approved status and reversible rows, changing nothing', () => {
  const db = freshDb();
  for (const st of [
    'staged',
    'rejected',
    'expired',
    'executing',
    'done',
    'failed',
    'unknown',
    'undone',
  ]) {
    const id = insertRaw(db, { kind: 'gmail.send', cls: 'irreversible', status: st });
    unchanged(db, id, () => failApproved(db, id, 'x', T0));
  }
  const rev = insertRaw(db, { kind: 'gmail.draft', cls: 'reversible', status: 'approved' });
  unchanged(db, rev, () => failApproved(db, rev, 'x', T0));
  db.close();
});
