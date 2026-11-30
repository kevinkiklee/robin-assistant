import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb, type RobinDb } from '../db.ts';
import { ingest } from '../ingest.ts';
import { quantizeToInt8Json } from '../vec-quantize.ts';
import { allMigrations, applyMigrations } from './index.ts';

function dbBelow(version: number): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-mig041-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(
    db,
    allMigrations.filter((m) => m.version < version),
  );
  return db;
}

function tableExists(db: RobinDb, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`).get(name);
}

test('041 creates both tables and the recall_log column on a fresh DB', () => {
  const db = dbBelow(100);
  assert.ok(tableExists(db, 'events_vec_local'));
  assert.ok(tableExists(db, 'correction_embeddings_local'));
  assert.ok(tableExists(db, 'local_embed_meta'));
  const cols = db.prepare(`PRAGMA table_info(recall_log)`).all() as Array<{ name: string }>;
  assert.ok(cols.some((c) => c.name === 'space'));
  const cc = db.prepare(`PRAGMA table_info(correction_embeddings_local)`).all() as Array<{
    name: string;
  }>;
  assert.deepEqual(
    cc.map((c) => c.name),
    ['correction_id', 'text_sha', 'embedding', 'embedded_at'],
  );
  closeDb(db);
});

test('041 leaves existing events_vec rows intact', () => {
  const db = dbBelow(41);
  const c = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'a' });
  const v = new Float32Array(3072);
  v[0] = 0.2;
  db.prepare(`INSERT INTO events_vec(rowid, embedding) VALUES (?, vec_int8(?))`).run(
    BigInt(c.contentId as number),
    quantizeToInt8Json(v),
  );
  applyMigrations(db, allMigrations);
  const n = (db.prepare(`SELECT count(*) AS n FROM events_vec`).get() as { n: number }).n;
  assert.equal(n, 1);
  closeDb(db);
});
