import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from './db.ts';
import { ingest } from './ingest.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import {
  assertLocalModel,
  dropAllLocalVectors,
  dropVectors,
  knnLocal,
  LOCAL_VEC_DIMS,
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

test('dropAllLocalVectors also resets the local pass cursor and wrap time', () => {
  const db = freshDb();
  writeLocalVec(db, 1, unit(0));
  const meta = db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES (?, ?)`);
  meta.run('local_cursor', '9');
  meta.run('local_last_wrap_at', '123');
  meta.run('model', 'm1');
  dropAllLocalVectors(db);
  const keys = (
    db.prepare(`SELECT key FROM local_embed_meta ORDER BY key`).all() as {
      key: string;
    }[]
  ).map((r) => r.key);
  assert.deepEqual(keys, ['model'], 'model kept; cursor + wrap time cleared');
  const n = db.prepare(`SELECT COUNT(*) AS c FROM events_vec_local`).get() as { c: number };
  assert.equal(n.c, 0);
  closeDb(db);
});

test('dropVectors lowers local_cursor below the dropped row, never raises it', () => {
  const db = freshDb();
  const set = (v: string) =>
    db
      .prepare(`INSERT OR REPLACE INTO local_embed_meta(key, value) VALUES ('local_cursor', ?)`)
      .run(v);
  const cursor = () =>
    (
      db.prepare(`SELECT value FROM local_embed_meta WHERE key = 'local_cursor'`).get() as
        | { value: string }
        | undefined
    )?.value;
  set('100');
  dropVectors(db, 40);
  assert.equal(cursor(), '39');
  dropVectors(db, 70);
  assert.equal(cursor(), '39');
  db.prepare(`DELETE FROM local_embed_meta WHERE key = 'local_cursor'`).run();
  dropVectors(db, 5);
  assert.equal(cursor(), undefined);
  closeDb(db);
});
