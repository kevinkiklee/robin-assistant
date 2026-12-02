import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { believe } from './belief.ts';
import { closeDb, openDb } from './db.ts';
import { ingest } from './ingest.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import {
  ARCHIVE_TIER,
  assertLocalModel,
  CURATED_TIER,
  contentTier,
  dropAllLocalVectors,
  dropVectors,
  knnLocal,
  LOCAL_VEC_DIMS,
  LOCAL_VEC_SCALES,
  localVecScaleFor,
  writeLocalVec,
} from './vec-local.ts';
import { quantizeToInt8, quantizeToInt8Json } from './vec-quantize.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-veclocal-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function unit(i: number): number[] {
  const v = new Array<number>(LOCAL_VEC_DIMS).fill(0);
  v[i] = 1;
  return v;
}

test('dropVectors removes both spaces and nulls the embedding', () => {
  const db = freshDb();
  const c = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'a' });
  const id = c.contentId as number;
  const g = new Float32Array(3072);
  g[0] = 0.2;
  db.prepare(`INSERT INTO events_vec(rowid, embedding) VALUES (?, vec_int8(?))`).run(
    BigInt(id),
    quantizeToInt8Json(g),
  );
  writeLocalVec(
    db,
    id,
    unit(0).map((x) => x * 0.1),
  );
  db.prepare(`UPDATE events_content SET embedding = x'00' WHERE id = ?`).run(id);
  dropVectors(db, id);
  const n = (t: string) => (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
  assert.equal(n('events_vec'), 0);
  assert.equal(n('events_vec_local'), 0);
  const row = db.prepare(`SELECT embedding FROM events_content WHERE id = ?`).get(id) as {
    embedding: unknown;
  };
  assert.equal(row.embedding, null);
  closeDb(db);
});

test('dropVectors tolerates a missing events_vec_local table only', () => {
  const db = freshDb();
  db.exec(`DROP TABLE events_vec_local`);
  assert.doesNotThrow(() => dropVectors(db, 1));
  closeDb(db);
});

test('dropVectors keepEmbedding leaves events_content.embedding alone', () => {
  const db = freshDb();
  const c = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'a' });
  const id = c.contentId as number;
  db.prepare(`UPDATE events_content SET embedding = x'00' WHERE id = ?`).run(id);
  dropVectors(db, id, { nullEmbedding: false });
  const row = db.prepare(`SELECT embedding FROM events_content WHERE id = ?`).get(id) as {
    embedding: unknown;
  };
  assert.notEqual(row.embedding, null);
  closeDb(db);
});

test('dropAllLocalVectors empties the local index', () => {
  const db = freshDb();
  writeLocalVec(db, 5, unit(1));
  dropAllLocalVectors(db);
  assert.equal(knnLocal(db, unit(1), 3).length, 0);
  closeDb(db);
});

test('quantize with explicit scale clips at 127/scale', () => {
  const out = quantizeToInt8([0.2, 0.21, 0.22, -0.22, -0.3], 600);
  assert.equal(out[0], 120);
  assert.equal(out[1], 126);
  assert.equal(out[2], 127);
  assert.equal(out[3], -128);
  assert.equal(out[4], -128);
});

test('knnLocal returns float-equivalent distances', () => {
  const db = freshDb();
  // Realistic magnitude (0.1) so quantization doesn't clip.
  writeLocalVec(
    db,
    1,
    unit(0).map((x) => x * 0.1),
  );
  writeLocalVec(
    db,
    2,
    unit(1).map((x) => x * 0.1),
  );
  const hits = knnLocal(
    db,
    unit(0).map((x) => x * 0.1),
    2,
  );
  assert.equal(hits[0].contentId, 1);
  assert.ok(hits[0].distance < 0.01);
  assert.ok(Math.abs(hits[1].distance - Math.SQRT2 * 0.1) < 0.01);
  closeDb(db);
});

test('assertLocalModel reports mismatch after a model change', () => {
  const db = freshDb();
  assert.equal(assertLocalModel(db, 'model-a'), 'ok');
  assert.equal(assertLocalModel(db, 'model-a'), 'ok');
  assert.equal(assertLocalModel(db, 'model-b'), 'mismatch');
  closeDb(db);
});

test('dropAllLocalVectors also resets the local pass cursors and wrap time', () => {
  const db = freshDb();
  writeLocalVec(db, 1, unit(0));
  const meta = db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES (?, ?)`);
  meta.run('local_cursor', '9');
  meta.run('local_cursor_curated', '12');
  meta.run('local_cursor_archive', '7');
  meta.run('local_battery_cursor', '15');
  meta.run('local_last_wrap_at', '123');
  meta.run('model', 'm1');
  dropAllLocalVectors(db);
  const keys = (
    db.prepare(`SELECT key FROM local_embed_meta ORDER BY key`).all() as {
      key: string;
    }[]
  ).map((r) => r.key);
  assert.deepEqual(keys, ['model'], 'model kept; cursors + wrap time cleared');
  const n = db.prepare(`SELECT COUNT(*) AS c FROM events_vec_local`).get() as { c: number };
  assert.equal(n.c, 0);
  closeDb(db);
});

test('dropVectors lowers local_cursor_curated, local_cursor_archive, and legacy local_cursor below the dropped row, never raises them', () => {
  const db = freshDb();
  const set = (key: string, v: string) =>
    db.prepare(`INSERT OR REPLACE INTO local_embed_meta(key, value) VALUES (?, ?)`).run(key, v);
  const cursor = (key: string) =>
    (
      db.prepare(`SELECT value FROM local_embed_meta WHERE key = ?`).get(key) as
        | { value: string }
        | undefined
    )?.value;
  set('local_cursor', '100');
  set('local_cursor_curated', '100');
  set('local_cursor_archive', '50');
  dropVectors(db, 70);
  assert.equal(cursor('local_cursor'), '69');
  assert.equal(cursor('local_cursor_curated'), '69');
  assert.equal(cursor('local_cursor_archive'), '50');
  dropVectors(db, 40);
  assert.equal(cursor('local_cursor'), '39');
  assert.equal(cursor('local_cursor_curated'), '39');
  assert.equal(cursor('local_cursor_archive'), '39');
  dropVectors(db, 90);
  assert.equal(cursor('local_cursor'), '39');
  assert.equal(cursor('local_cursor_curated'), '39');
  assert.equal(cursor('local_cursor_archive'), '39');
  db.prepare(
    `DELETE FROM local_embed_meta WHERE key IN ('local_cursor', 'local_cursor_curated', 'local_cursor_archive')`,
  ).run();
  dropVectors(db, 5);
  assert.equal(cursor('local_cursor'), undefined);
  assert.equal(cursor('local_cursor_curated'), undefined);
  assert.equal(cursor('local_cursor_archive'), undefined);
  closeDb(db);
});

test('tier constants, LOCAL_VEC_SCALES, and localVecScaleFor defaults', () => {
  assert.equal(CURATED_TIER, 1n);
  assert.equal(ARCHIVE_TIER, 2n);
  assert.equal(LOCAL_VEC_SCALES['qwen3-embedding:0.6b'], 600);
  assert.equal(LOCAL_VEC_SCALES['qwen3-embedding:4b'], 580);
  assert.equal(localVecScaleFor('qwen3-embedding:0.6b'), 600);
  assert.equal(localVecScaleFor('qwen3-embedding:4b'), 580);
  assert.equal(localVecScaleFor('unknown-model'), 600);
  assert.equal(localVecScaleFor(), 600);
});

test('contentTier classifies live beliefs & knowledge docs as 1n, stale/session/orphan as 2n', () => {
  const db = freshDb();
  const b1 = believe(db, null, {
    topic: 'sourdough-starter',
    claim: 'Fed rye flour daily at 1:3:3',
    date: '2026-06-01',
  });
  const b2 = believe(db, null, {
    topic: 'sourdough-starter',
    claim: 'Fed whole wheat flour daily at 1:4:4',
    date: '2026-06-02',
  });
  const bRetractTarget = believe(db, null, {
    topic: 'knitting-gauge',
    claim: 'Swatches at 20 stitches per 10cm',
    date: '2026-06-01',
  });
  const bRetract = believe(db, null, {
    topic: 'knitting-gauge',
    claim: 'Retracted gauge',
    retracted: true,
    date: '2026-06-02',
  });
  const doc = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Cycling route guide',
  });
  const sec = ingest(db, null, {
    kind: 'knowledge.doc.section',
    source: 'docs',
    content: 'Climb profile section',
  });
  const sess = ingest(db, null, {
    kind: 'session.captured',
    source: 'claude',
    content: 'Session transcript about cassettes',
  });
  const orphanId = Number(
    db
      .prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`)
      .run('2026-06-01T00:00:00Z', 'orphan baking text').lastInsertRowid,
  );

  const contentRefOf = (eventId: number) =>
    (
      db.prepare(`SELECT content_ref FROM events WHERE id = ?`).get(eventId) as {
        content_ref: number;
      }
    ).content_ref;

  assert.equal(contentTier(db, contentRefOf(b2.eventId)), 1n);
  assert.equal(contentTier(db, contentRefOf(b1.eventId)), 2n);
  assert.equal(contentTier(db, contentRefOf(bRetractTarget.eventId)), 2n);
  assert.equal(contentTier(db, contentRefOf(bRetract.eventId)), 2n);
  assert.equal(contentTier(db, doc.contentId as number), 1n);
  assert.equal(contentTier(db, sec.contentId as number), 1n);
  assert.equal(contentTier(db, sess.contentId as number), 2n);
  assert.equal(contentTier(db, orphanId), 2n);
  closeDb(db);
});

test('writeLocalVec writes BigInt tier partition key and respects explicit opts', () => {
  const db = freshDb();
  const doc = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Baking schedule',
  });
  const sess = ingest(db, null, {
    kind: 'session.captured',
    source: 'claude',
    content: 'Old session chat',
  });

  writeLocalVec(
    db,
    doc.contentId as number,
    unit(0).map((x) => x * 0.1),
  );
  writeLocalVec(
    db,
    sess.contentId as number,
    unit(1).map((x) => x * 0.1),
  );
  // Explicit tier override + custom scale
  const customId = 999;
  writeLocalVec(
    db,
    customId,
    unit(2).map((x) => x * 0.1),
    { tier: CURATED_TIER, scale: 300 },
  );

  const tiers = db
    .prepare(`SELECT rowid, tier FROM events_vec_local ORDER BY rowid`)
    .all() as Array<{ rowid: number; tier: number | null }>;
  assert.deepEqual(tiers, [
    { rowid: doc.contentId, tier: 1 },
    { rowid: sess.contentId, tier: 2 },
    { rowid: customId, tier: 1 },
  ]);

  const tier1Hits = db
    .prepare(
      `SELECT rowid FROM events_vec_local WHERE embedding MATCH vec_int8(?) AND k = 5 AND tier = 1`,
    )
    .all(
      quantizeToInt8Json(
        unit(0).map((x) => x * 0.1),
        600,
      ),
    ) as Array<{ rowid: number }>;
  assert.deepEqual(
    tier1Hits.map((r) => r.rowid).sort((a, b) => a - b),
    [doc.contentId as number, customId].sort((a, b) => a - b),
  );

  // Verify scale=300 wrote 0.1 * 300 = 30 instead of 0.1 * 600 = 60
  const rawVec = db
    .prepare(`SELECT embedding FROM events_vec_local WHERE rowid = ?`)
    .get(BigInt(customId)) as { embedding: Buffer };
  const int8 = new Int8Array(
    rawVec.embedding.buffer,
    rawVec.embedding.byteOffset,
    rawVec.embedding.byteLength,
  );
  assert.equal(int8[2], 30);
  closeDb(db);
});

test('assertLocalModel persists scale and returns mismatch when scale changes', () => {
  const db = freshDb();
  assert.equal(assertLocalModel(db, 'qwen3-embedding:0.6b', 600), 'ok');
  const stored = db.prepare(`SELECT key, value FROM local_embed_meta ORDER BY key`).all() as Array<{
    key: string;
    value: string;
  }>;
  assert.deepEqual(stored, [
    { key: 'dims', value: String(LOCAL_VEC_DIMS) },
    { key: 'model', value: 'qwen3-embedding:0.6b' },
    { key: 'scale', value: '600' },
  ]);
  assert.equal(assertLocalModel(db, 'qwen3-embedding:0.6b'), 'ok');
  assert.equal(assertLocalModel(db, 'qwen3-embedding:0.6b', 500), 'mismatch');

  // Legacy meta without a 'scale' key defaults to LOCAL_VEC_SCALE (600)
  db.exec(`DELETE FROM local_embed_meta`);
  db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES ('model', 'legacy-m')`).run();
  assert.equal(assertLocalModel(db, 'legacy-m', 500), 'mismatch');
  assert.equal(assertLocalModel(db, 'legacy-m'), 'ok');
  closeDb(db);
});
