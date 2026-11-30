import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import { writeLocalVec } from '../../../brain/memory/vec-local.ts';
import { vecLocalSyncedInvariant } from './vec-local-synced.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-veclocal-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

const VEC = new Array(1024).fill(0.03);

function addContent(db: ReturnType<typeof freshDb>, id: number, withLocal: boolean) {
  db.prepare(`INSERT INTO events_content (id, ts, body) VALUES (?, datetime('now'), ?)`).run(
    id,
    `body ${id}`,
  );
  if (withLocal) writeLocalVec(db, id, VEC);
}

test('vec.local_index_synced warns past tolerance and is ok when the role is absent', () => {
  const db = freshDb();
  for (let i = 1; i <= 100; i++) addContent(db, i, i <= 5);
  const absent = vecLocalSyncedInvariant(db, { hasLocalRole: () => false }).check() as {
    ok: boolean;
  };
  assert.equal(absent.ok, true);
  const inv = vecLocalSyncedInvariant(db, { hasLocalRole: () => true });
  assert.equal(inv.name, 'vec.local_index_synced');
  assert.equal(inv.severity, 'warning');
  const r = inv.check() as { ok: boolean; message?: string; remediation?: string };
  assert.equal(r.ok, false);
  assert.match(r.remediation ?? '', /reindex --local/);
  closeDb(db);
});

test('vec.local_index_synced tolerates a small gap and ignores denied kinds', () => {
  const db = freshDb();
  for (let i = 1; i <= 200; i++) addContent(db, i, i !== 200);
  const ok = vecLocalSyncedInvariant(db, { hasLocalRole: () => true }).check() as { ok: boolean };
  assert.equal(ok.ok, true);
  // 50 more rows, all denied-kind events: not pending.
  for (let i = 201; i <= 250; i++) {
    addContent(db, i, false);
    db.prepare(
      `INSERT INTO events (ts, kind, source, status, payload, content_ref) VALUES (datetime('now'), 'daemon.start', 's', 'ok', '{}', ?)`,
    ).run(i);
  }
  const r = vecLocalSyncedInvariant(db, { hasLocalRole: () => true }).check() as { ok: boolean };
  assert.equal(r.ok, true);
  closeDb(db);
});

test('vec.local_index_synced defaults to ok before the local index was ever used', () => {
  const db = freshDb();
  for (let i = 1; i <= 100; i++) addContent(db, i, false);
  const r = vecLocalSyncedInvariant(db).check() as { ok: boolean };
  assert.equal(r.ok, true);
  closeDb(db);
});
