import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { openDb, type RobinDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { applyDecision, decisionMessage, type SignedDecision, verifyDecision } from './approval.ts';
import { getAction, stageAction } from './ledger.ts';
import { approvalVector as vector } from './testdata/approval-vector.ts';

const T0 = new Date('2026-01-01T12:00:00.000Z');
const min = (m: number) => new Date(T0.getTime() + m * 60_000);

const keys = generateKeyPairSync('ed25519');
const PEM = keys.publicKey.export({ type: 'spki', format: 'pem' }) as string;

function signed(
  id: number,
  decision: 'approve' | 'reject',
  hash: string,
  at: Date | string,
  key = keys.privateKey,
): SignedDecision {
  const atStr = typeof at === 'string' ? at : at.toISOString();
  const base = { id, decision, hash, at: atStr };
  const sig = sign(null, Buffer.from(decisionMessage(base), 'utf8'), key).toString('base64');
  return { ...base, sig };
}

function freshDb(): RobinDb {
  const db = openDb(':memory:');
  applyMigrations(db, allMigrations);
  return db;
}

let n = 0;
function stageSend(db: RobinDb, expiresAt: Date | null = min(60)) {
  n += 1;
  const row = stageAction(db, {
    idempotencyKey: `approval-${n}`,
    kind: 'gmail.send',
    class: 'irreversible',
    payload: { subject: 'Sourdough starter', n },
    requestedBy: 'local',
    expiresAt,
    now: T0,
  }).row;
  setCreated(db, row.id, '2026-01-01 12:00:00');
  return getAction(db, row.id) as typeof row;
}

function snapshot(db: RobinDb, id: number): string {
  return JSON.stringify(db.prepare('SELECT * FROM action_ledger WHERE id = ?').get(id));
}

function setCreated(db: RobinDb, id: number, iso: string) {
  db.prepare('UPDATE action_ledger SET created_at = ? WHERE id = ?').run(iso, id);
}

function refusedWith(db: RobinDb, id: number, d: SignedDecision, reason: string, now = T0) {
  const before = snapshot(db, id);
  const r = applyDecision(db, PEM, d, now);
  assert.deepEqual(r, { result: 'refused', reason });
  assert.equal(snapshot(db, id), before, 'row must be untouched');
}

test('decisionMessage has the exact v1 format', () => {
  assert.equal(
    decisionMessage({ id: 3, decision: 'reject', hash: 'ab', at: 'x' }),
    'robin-approval-v1\n3\nreject\nab\nx',
  );
});

test('checked-in vector verifies; tampering fails', () => {
  assert.equal(decisionMessage(vector.decision), vector.message);
  const d: SignedDecision = { ...vector.decision, sig: vector.sig };
  assert.equal(verifyDecision(vector.publicKeyPem, d), true);
  const bytes = Buffer.from(vector.sig, 'base64');
  bytes[10] ^= 1;
  assert.equal(verifyDecision(vector.publicKeyPem, { ...d, sig: bytes.toString('base64') }), false);
  assert.equal(verifyDecision(vector.publicKeyPem, { ...d, decision: 'reject' }), false);
});

test('a signature for reject does not verify as approve', () => {
  const h = 'a'.repeat(64);
  const rej = signed(1, 'reject', h, T0);
  assert.equal(verifyDecision(PEM, rej), true);
  assert.equal(verifyDecision(PEM, { ...rej, decision: 'approve' }), false);
});

test('a signature from a different key fails', () => {
  const other = generateKeyPairSync('ed25519');
  const d = signed(1, 'approve', 'a'.repeat(64), T0, other.privateKey);
  assert.equal(verifyDecision(PEM, d), false);
});

test('a non-Ed25519 public key makes verify return false', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const d = signed(1, 'approve', 'a'.repeat(64), T0);
  for (const k of [rsa, ec]) {
    const pem = k.publicKey.export({ type: 'spki', format: 'pem' }) as string;
    assert.equal(verifyDecision(pem, d), false);
  }
  assert.equal(verifyDecision('not a pem', d), false);
});

test('bad signature encodings fail without throwing', () => {
  const d = signed(1, 'approve', 'a'.repeat(64), T0);
  const good = Buffer.from(d.sig, 'base64');
  const variants = [
    Buffer.concat([good, Buffer.from([0])]).toString('base64'),
    good.subarray(0, 63).toString('base64'),
    '!!!not base64!!!',
    '',
    `${d.sig}\n`,
    d.sig.replace(/=+$/, ''),
  ];
  for (const sig of variants) assert.equal(verifyDecision(PEM, { ...d, sig }), false);
});

test('malformed decisions are refused as bad-signature, row untouched', () => {
  const db = freshDb();
  const row = stageSend(db);
  const h = row.payloadHash;
  const cases: SignedDecision[] = [
    signed(row.id, 'approve', h, `${T0.toISOString()}\n`),
    signed(row.id, 'approve', h.toUpperCase(), T0),
    signed(0, 'approve', h, T0),
    signed(row.id, 'approve', h, '2026-01-01T12:00:00+00:00'),
    signed(row.id, 'maybe' as 'approve', h, T0),
  ];
  for (const d of cases) refusedWith(db, row.id, d, 'bad-signature');
});

test('a valid approve moves the row to approved with decided_at set', () => {
  const db = freshDb();
  const row = stageSend(db);
  const r = applyDecision(db, PEM, signed(row.id, 'approve', row.payloadHash, T0), T0);
  assert.deepEqual(r, { result: 'approved' });
  const after = getAction(db, row.id);
  assert.equal(after?.status, 'approved');
  assert.ok(after?.decidedAt);
});

test('a valid reject moves the row to rejected', () => {
  const db = freshDb();
  const row = stageSend(db);
  const r = applyDecision(db, PEM, signed(row.id, 'reject', row.payloadHash, T0), T0);
  assert.deepEqual(r, { result: 'rejected' });
  assert.equal(getAction(db, row.id)?.status, 'rejected');
});

test('a wrong-key or tampered decision is bad-signature', () => {
  const db = freshDb();
  const row = stageSend(db);
  const other = generateKeyPairSync('ed25519');
  refusedWith(
    db,
    row.id,
    signed(row.id, 'approve', row.payloadHash, T0, other.privateKey),
    'bad-signature',
  );
  const d = signed(row.id, 'reject', row.payloadHash, T0);
  refusedWith(db, row.id, { ...d, decision: 'approve' }, 'bad-signature');
});

test('unknown action', () => {
  const db = freshDb();
  const r = applyDecision(db, PEM, signed(999, 'approve', 'a'.repeat(64), T0), T0);
  assert.deepEqual(r, { result: 'refused', reason: 'unknown-action' });
});

test('a reversible gmail.draft row is not-irreversible even when staged', () => {
  const db = freshDb();
  n += 1;
  const row = stageAction(db, {
    idempotencyKey: `approval-${n}`,
    kind: 'gmail.draft',
    class: 'reversible',
    payload: { n },
    requestedBy: 'local',
    now: T0,
  }).row;
  assert.equal(row.status, 'staged');
  refusedWith(db, row.id, signed(row.id, 'approve', row.payloadHash, T0), 'not-irreversible');
});

test('an irreversible kind stored with class reversible is still irreversible by kind', () => {
  const db = freshDb();
  const row = stageSend(db);
  db.prepare("UPDATE action_ledger SET class = 'reversible' WHERE id = ?").run(row.id);
  // Passes the kind check; decideAction then refuses on class, surfaced as not-staged.
  const r = applyDecision(db, PEM, signed(row.id, 'approve', row.payloadHash, T0), T0);
  assert.deepEqual(r, { result: 'refused', reason: 'not-staged' });
  assert.equal(getAction(db, row.id)?.status, 'staged');
});

test('a second identical decision is not-staged', () => {
  const db = freshDb();
  const row = stageSend(db);
  const d = signed(row.id, 'approve', row.payloadHash, T0);
  assert.equal(applyDecision(db, PEM, d, T0).result, 'approved');
  refusedWith(db, row.id, d, 'not-staged');
});

test('hash mismatch', () => {
  const db = freshDb();
  const row = stageSend(db);
  refusedWith(db, row.id, signed(row.id, 'approve', 'b'.repeat(64), T0), 'hash-mismatch');
});

test('an expired row is refused as expired and becomes expired', () => {
  const db = freshDb();
  const row = stageSend(db, min(10));
  const now = min(10);
  const r = applyDecision(db, PEM, signed(row.id, 'approve', row.payloadHash, now), now);
  assert.deepEqual(r, { result: 'refused', reason: 'expired' });
  assert.equal(getAction(db, row.id)?.status, 'expired');
});

test('at 6 minutes in the future is bad-time; 4 minutes is accepted', () => {
  const db = freshDb();
  const a = stageSend(db);
  refusedWith(db, a.id, signed(a.id, 'approve', a.payloadHash, min(6)), 'bad-time');
  const b = stageSend(db);
  assert.equal(
    applyDecision(db, PEM, signed(b.id, 'approve', b.payloadHash, min(4)), T0).result,
    'approved',
  );
});

test('at 10 seconds before created_at is bad-time', () => {
  const db = freshDb();
  const row = stageSend(db);
  setCreated(db, row.id, '2026-01-01 12:00:00');
  const at = new Date(T0.getTime() - 10_000);
  refusedWith(db, row.id, signed(row.id, 'approve', row.payloadHash, at), 'bad-time');
  const ok = new Date(T0.getTime() - 3_000);
  assert.equal(
    applyDecision(db, PEM, signed(row.id, 'approve', row.payloadHash, ok), T0).result,
    'approved',
  );
});

test('a non-state database error from decideAction is rethrown, not reported as not-staged', () => {
  const db = freshDb();
  const row = stageSend(db);
  db.exec(
    `CREATE TRIGGER block_approve BEFORE UPDATE ON action_ledger WHEN NEW.status = 'approved'
     BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
  );
  assert.throws(
    () => applyDecision(db, PEM, signed(row.id, 'approve', row.payloadHash, T0), T0),
    /disk full/,
  );
  assert.equal(getAction(db, row.id)?.status, 'staged');
});
