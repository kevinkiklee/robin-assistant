import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb, type RobinDb } from './db.ts';
import { setExtraNoEmbedKindsForTests } from './embed-policy.ts';
import { ingest } from './ingest.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import {
  countNoiseVectors,
  pruneNoiseVectors,
  pruneStaleBeliefVectors,
  rebuildLocalVecIndex,
  rebuildVecIndex,
} from './prune-noise.ts';
import { ARCHIVE_TIER, CURATED_TIER, writeLocalVec } from './vec-local.ts';
import { quantizeToInt8Json } from './vec-quantize.ts';

setExtraNoEmbedKindsForTests([
  'ledger.transaction',
  'ledger.account_snapshot',
  'radio.played',
  'sensor.recovery',
  'sensor.sleep',
  'sensor.cycle',
  'sensor.workout',
]);

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-prune-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

/** events_vec is still float[3072] before migration 023 — the context rebuildVecIndex runs in. */
function freshDbBelow23() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-prune-f-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(
    db,
    allMigrations.filter((m) => m.version < 23),
  );
  return db;
}

/** Simulate an embedded row: sentinel in events_content.embedding + an int8 vec0 index row. */
function fakeEmbed(db: RobinDb, contentId: number) {
  const v = new Array(3072).fill(0.05);
  db.prepare(`UPDATE events_content SET embedding = ? WHERE id = ?`).run(
    Buffer.from([1]),
    contentId,
  );
  db.prepare(`INSERT INTO events_vec(rowid, embedding) VALUES (?, vec_int8(?))`).run(
    BigInt(contentId),
    quantizeToInt8Json(v),
  );
}

function embedded(db: RobinDb, contentId?: number): boolean {
  const r = db
    .prepare(`SELECT embedding IS NOT NULL AS e FROM events_content WHERE id = ?`)
    .get(contentId) as { e: number };
  return r.e === 1;
}
function hasVec(db: RobinDb, rowid?: number): boolean {
  const r = db.prepare(`SELECT count(*) AS n FROM events_vec WHERE rowid = ?`).get(rowid) as {
    n: number;
  };
  return r.n > 0;
}

test('pruneNoiseVectors drops vectors + nulls embedding for denied kinds only', () => {
  const db = freshDb();
  const keep = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'note' });
  const denyTxn = ingest(db, null, { kind: 'ledger.transaction', source: 's', content: 'c' });
  const denyTick = ingest(db, null, { kind: 'integration.tick', source: 's', content: 'ok' });
  for (const c of [keep, denyTxn, denyTick]) fakeEmbed(db, c.contentId as number);

  const res = pruneNoiseVectors(db);

  assert.equal(res.deletedVectors, 2);
  assert.equal(res.nulledContent, 2);

  // Kept row untouched.
  assert.equal(embedded(db, keep.contentId), true);
  assert.equal(hasVec(db, keep.contentId), true);
  // Denied rows: embedding nulled + vec gone.
  assert.equal(embedded(db, denyTxn.contentId), false);
  assert.equal(hasVec(db, denyTxn.contentId), false);
  assert.equal(embedded(db, denyTick.contentId), false);
  assert.equal(hasVec(db, denyTick.contentId), false);
  closeDb(db);
});

test('pruneNoiseVectors removes telemetry and configured extension kinds, keeps curated rows', () => {
  const db = freshDb();
  const keep = ingest(db, null, { kind: 'belief.update', source: 's', content: 'fact' });
  const telemetry = [
    'weather.current',
    'sensor.recovery',
    'sensor.sleep',
    'sensor.cycle',
    'sensor.workout',
    'league.standings',
  ].map((kind, i) => ingest(db, null, { kind, source: 's', content: `${kind} snapshot ${i}` }));
  for (const c of [keep, ...telemetry]) fakeEmbed(db, c.contentId as number);

  const preview = countNoiseVectors(db);
  assert.equal(
    preview.reduce((s, c) => s + c.n, 0),
    telemetry.length,
    'dry-run count matches what prune will remove',
  );
  assert.ok(!preview.some((c) => c.kind === 'belief.update'));

  const res = pruneNoiseVectors(db);
  assert.equal(res.deletedVectors, telemetry.length);
  assert.deepEqual(countNoiseVectors(db), []);
  assert.equal(hasVec(db, keep.contentId), true);
  for (const t of telemetry) assert.equal(hasVec(db, t.contentId), false);
  closeDb(db);
});

test('pruneNoiseVectors is idempotent (re-run finds nothing)', () => {
  const db = freshDb();
  const deny = ingest(db, null, { kind: 'radio.played', source: 's', content: 'song' });
  fakeEmbed(db, deny.contentId as number);

  assert.equal(pruneNoiseVectors(db).deletedVectors, 1);
  const second = pruneNoiseVectors(db);
  assert.equal(second.deletedVectors, 0);
  assert.equal(second.nulledContent, 0);
  closeDb(db);
});

test('rebuildVecIndex preserves every vector at its rowid and keeps it searchable', () => {
  // rebuildVecIndex operates on the float[3072] events_vec (migration 021 era), so build
  // the DB up to just before migration 023 converts the table to int8.
  const db = freshDbBelow23();
  const a = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'a' });
  const b = ingest(db, null, { kind: 'belief.update', source: 's', content: 'b' });
  // Two distinct unit vectors (one-hot on dims 0 and 1) so MATCH can tell them apart.
  const oneHot = (i: number) =>
    Buffer.from(new Float32Array(new Array(3072).fill(0).map((_, k) => (k === i ? 1 : 0))).buffer);
  const insVec = db.prepare(`INSERT INTO events_vec(rowid, embedding) VALUES (?, ?)`);
  insVec.run(BigInt(a.contentId as number), oneHot(0));
  insVec.run(BigInt(b.contentId as number), oneHot(1));

  const moved = rebuildVecIndex(db);
  assert.equal(moved, 2);

  const n = (db.prepare(`SELECT count(*) AS n FROM events_vec`).get() as { n: number }).n;
  assert.equal(n, 2);

  // Each vector is still findable at its original rowid, distance ~0 to itself.
  const hitA = db
    .prepare(`SELECT rowid, distance FROM events_vec WHERE embedding MATCH ? AND k = 1`)
    .get(oneHot(0)) as { rowid: number; distance: number };
  assert.equal(hitA.rowid, a.contentId);
  assert.ok(hitA.distance < 1e-6, `expected ~0 distance, got ${hitA.distance}`);
  const hitB = db
    .prepare(`SELECT rowid, distance FROM events_vec WHERE embedding MATCH ? AND k = 1`)
    .get(oneHot(1)) as { rowid: number; distance: number };
  assert.equal(hitB.rowid, b.contentId);
  closeDb(db);
});

test('rebuildVecIndex preserves the live column spec (int8 era, post-migration-023)', () => {
  // The rebuild must derive the vec0 column spec from sqlite_master, not
  // hardcode one: migration 023 converted events_vec to int8[3072], and a
  // hardcoded float[3072] rebuild would silently recreate the wrong table —
  // every int8 query/insert after that mismatches.
  const db = freshDb();
  const a = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'a' });
  fakeEmbed(db, a.contentId as number);

  const moved = rebuildVecIndex(db);
  assert.equal(moved, 1);

  const master = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'events_vec'`).get() as {
    sql: string;
  };
  assert.match(master.sql, /int8\[3072\]/, `rebuilt spec must stay int8: ${master.sql}`);

  // The row is still present and searchable through the int8 path.
  const n = (db.prepare(`SELECT count(*) AS n FROM events_vec`).get() as { n: number }).n;
  assert.equal(n, 1);
  closeDb(db);
});

test('pruneNoiseVectors leaves the vec index synced with embedding sentinels', () => {
  const db = freshDb();
  const keep = ingest(db, null, { kind: 'belief.update', source: 's', content: 'fact' });
  const deny = ingest(db, null, {
    kind: 'ledger.account_snapshot',
    source: 's',
    content: 's',
  });
  for (const c of [keep, deny]) fakeEmbed(db, c.contentId as number);

  pruneNoiseVectors(db);

  // vec-index-synced invariant: count(embedding NOT NULL) === count(events_vec).
  const nEmb = db
    .prepare(`SELECT count(*) AS n FROM events_content WHERE embedding IS NOT NULL`)
    .get() as { n: number };
  const nVec = db.prepare(`SELECT count(*) AS n FROM events_vec`).get() as { n: number };
  assert.equal(nEmb.n, nVec.n);
  closeDb(db);
});

test('pruneNoiseVectors drops the local vector too, keeps curated rows', () => {
  const db = freshDb();
  const keep = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'note' });
  const noise = ingest(db, null, { kind: 'integration.tick', source: 's', content: 'tick' });
  for (const r of [keep, noise]) {
    fakeEmbed(db, r.contentId as number);
    writeLocalVec(db, r.contentId as number, new Array(1024).fill(0.03));
  }
  pruneNoiseVectors(db);
  const local = (id: number) =>
    (
      db.prepare(`SELECT count(*) AS n FROM events_vec_local WHERE rowid = ?`).get(BigInt(id)) as {
        n: number;
      }
    ).n;
  assert.equal(local(noise.contentId as number), 0);
  assert.equal(local(keep.contentId as number), 1);
  closeDb(db);
});

test('rebuildVecIndex and rebuildLocalVecIndex preserve tier partition keys on surviving rows', () => {
  const db = freshDb();
  const doc = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 's',
    content: 'sourdough hydration',
  });
  const gap = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'to delete' });
  const sess = ingest(db, null, { kind: 'session.captured', source: 's', content: 'cycling chat' });

  const oneHotGem = (idx: number) => {
    const v = new Array(3072).fill(0);
    v[idx] = 0.2;
    return quantizeToInt8Json(v);
  };
  const oneHotLoc = (idx: number) => {
    const v = new Array(1024).fill(0);
    v[idx] = 0.1;
    return v;
  };

  for (const [idx, row] of [
    [0, { id: doc.contentId as number, tier: CURATED_TIER }],
    [1, { id: gap.contentId as number, tier: CURATED_TIER }],
    [2, { id: sess.contentId as number, tier: ARCHIVE_TIER }],
  ] as const) {
    db.prepare(`UPDATE events_content SET embedding = ? WHERE id = ?`).run(
      Buffer.from([1]),
      row.id,
    );
    db.prepare(`INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`).run(
      BigInt(row.id),
      row.tier,
      oneHotGem(idx),
    );
    writeLocalVec(db, row.id, oneHotLoc(idx), { tier: row.tier });
  }

  // Delete middle row before rebuilding so vec0 chunks are repacked
  db.prepare(`DELETE FROM events_vec WHERE rowid = ?`).run(BigInt(gap.contentId as number));
  db.prepare(`DELETE FROM events_vec_local WHERE rowid = ?`).run(BigInt(gap.contentId as number));

  assert.equal(rebuildVecIndex(db, 'events_vec'), 2);
  assert.equal(rebuildLocalVecIndex(db), 2);

  const gemRows = db.prepare(`SELECT rowid, tier FROM events_vec ORDER BY rowid`).all() as Array<{
    rowid: number;
    tier: number | null;
  }>;
  assert.deepEqual(gemRows, [
    { rowid: doc.contentId, tier: 1 },
    { rowid: sess.contentId, tier: 2 },
  ]);

  const locRows = db
    .prepare(`SELECT rowid, tier FROM events_vec_local ORDER BY rowid`)
    .all() as Array<{ rowid: number; tier: number | null }>;
  assert.deepEqual(locRows, [
    { rowid: doc.contentId, tier: 1 },
    { rowid: sess.contentId, tier: 2 },
  ]);

  const tier1Gem = db
    .prepare(
      `SELECT rowid FROM events_vec WHERE embedding MATCH vec_int8(?) AND k = 5 AND tier = 1`,
    )
    .all(oneHotGem(2)) as Array<{ rowid: number }>;
  assert.deepEqual(
    tier1Gem.map((r) => r.rowid),
    [doc.contentId],
  );

  const tier1Loc = db
    .prepare(
      `SELECT rowid FROM events_vec_local WHERE embedding MATCH vec_int8(?) AND k = 5 AND tier = 1`,
    )
    .all(quantizeToInt8Json(oneHotLoc(2), 600)) as Array<{ rowid: number }>;
  assert.deepEqual(
    tier1Loc.map((r) => r.rowid),
    [doc.contentId],
  );
  closeDb(db);
});

test('pruneStaleBeliefVectors sweeps superseded and retracted beliefs across both vec tables and preserves live/docs/sessions', () => {
  const db = freshDb();
  // Use raw SQL events so believe()'s own dropVectors isn't what cleaned them up
  const addRaw = (ts: string, kind: string, payload: Record<string, unknown>, body: string) => {
    const cId = Number(
      db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(ts, body)
        .lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO events (ts, kind, source, status, payload, content_ref) VALUES (?, ?, 'test', 'ok', ?, ?)`,
    ).run(ts, kind, JSON.stringify(payload), cId);
    return cId;
  };

  const staleOld = addRaw(
    '2026-05-01T10:00:00Z',
    'belief.update',
    { topic: 'chain-wax', retracted: false },
    'Uses dry lube on chain',
  );
  const liveHead = addRaw(
    '2026-05-02T10:00:00Z',
    'belief.update',
    { topic: 'chain-wax', retracted: false },
    'Switched to hot melt wax',
  );
  const retractOld = addRaw(
    '2026-05-01T11:00:00Z',
    'belief.update',
    { topic: 'yarn-weight', retracted: false },
    'Knits fingering weight socks',
  );
  const retractHead = addRaw(
    '2026-05-02T11:00:00Z',
    'belief.update',
    { topic: 'yarn-weight', retracted: true },
    'Retracted yarn weight',
  );
  const localOnlyStale = addRaw(
    '2026-05-01T12:00:00Z',
    'belief.update',
    { topic: 'oven-temp', retracted: false },
    'Bakes loaves at 450F',
  );
  addRaw(
    '2026-05-02T12:00:00Z',
    'belief.update',
    { topic: 'oven-temp', retracted: false },
    'Bakes loaves at 485F',
  );
  const docId = addRaw(
    '2026-05-03T10:00:00Z',
    'knowledge.doc',
    { path: 'content/knowledge/bread.md' },
    'Levain guide',
  );
  const sessId = addRaw(
    '2026-05-04T10:00:00Z',
    'session.captured',
    { session_id: 's1' },
    'Baking session',
  );

  const gem = new Array(3072).fill(0.05);
  const loc = new Array(1024).fill(0.03);
  for (const id of [staleOld, liveHead, retractOld, retractHead, docId, sessId]) {
    db.prepare(`UPDATE events_content SET embedding = ? WHERE id = ?`).run(Buffer.from([1]), id);
    db.prepare(`INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`).run(
      BigInt(id),
      id === docId || id === liveHead ? CURATED_TIER : ARCHIVE_TIER,
      quantizeToInt8Json(gem),
    );
    writeLocalVec(db, id, loc);
  }
  // Stale belief with ONLY a local vector (no Gemini embedding)
  writeLocalVec(db, localOnlyStale, loc, { tier: ARCHIVE_TIER });

  const res = pruneStaleBeliefVectors(db);
  assert.equal(res.deletedVectors, 3);
  assert.equal(res.nulledContent, 3);

  const localCount = (id: number) =>
    (
      db.prepare(`SELECT count(*) AS n FROM events_vec_local WHERE rowid = ?`).get(BigInt(id)) as {
        n: number;
      }
    ).n;

  for (const dropped of [staleOld, retractOld, retractHead, localOnlyStale]) {
    assert.equal(embedded(db, dropped), false, `expected embedding NULL for ${dropped}`);
    assert.equal(hasVec(db, dropped), false, `expected events_vec gone for ${dropped}`);
    assert.equal(localCount(dropped), 0, `expected events_vec_local gone for ${dropped}`);
  }
  for (const kept of [liveHead, docId, sessId]) {
    assert.equal(embedded(db, kept), true, `expected embedding kept for ${kept}`);
    assert.equal(hasVec(db, kept), true, `expected events_vec kept for ${kept}`);
    assert.equal(localCount(kept), 1, `expected events_vec_local kept for ${kept}`);
  }

  // Idempotent on re-run
  assert.deepEqual(pruneStaleBeliefVectors(db), { deletedVectors: 0, nulledContent: 0 });
  closeDb(db);
});
