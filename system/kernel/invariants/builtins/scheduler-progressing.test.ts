import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import { schedulerProgressingInvariant } from './scheduler-progressing.ts';

function freshSetup(powerYaml = 'power:\n  state: active\n') {
  const dir = mkdtempSync(join(tmpdir(), 'robin-inv-sched-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(join(dir, 'config', 'policies.yaml'), powerYaml);
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  process.env.ROBIN_USER_DATA_DIR = dir;
  return { dir, db };
}

// created_at is set by CURRENT_TIMESTAMP, so to simulate an old/fresh job we insert
// then overwrite created_at with an explicit UTC 'YYYY-MM-DD HH:MM:SS' string.
function insertJobAt(db: ReturnType<typeof openDb>, createdAtUtc: string) {
  const id = db
    .prepare(
      `INSERT INTO jobs (name, trigger_kind, scheduled_at, state) VALUES ('biographer.run', 'cron', datetime('now'), 'completed')`,
    )
    .run().lastInsertRowid;
  db.prepare('UPDATE jobs SET created_at = ? WHERE id = ?').run(createdAtUtc, id);
}

const NOW = Date.parse('2026-05-29T10:00:00Z');

test('scheduler.progressing: ok when there are no jobs yet (fresh install)', async () => {
  const { db } = freshSetup();
  const r = await schedulerProgressingInvariant(db, {
    userData: process.env.ROBIN_USER_DATA_DIR as string,
    now: () => NOW,
  }).check();
  assert.equal(r.ok, true);
  closeDb(db);
});

test('scheduler.progressing: ok when the newest job is recent', async () => {
  const { db, dir } = freshSetup();
  insertJobAt(db, '2026-05-29 09:58:00'); // 2 min ago
  const r = await schedulerProgressingInvariant(db, { userData: dir, now: () => NOW }).check();
  assert.equal(r.ok, true);
  closeDb(db);
});

test('scheduler.progressing: FAILS and names the pause when idle past threshold while paused', async () => {
  const { db, dir } = freshSetup(
    "power:\n  state: paused\n  set_by: user\n  since: '2026-05-28T11:00:00Z'\n",
  );
  insertJobAt(db, '2026-05-28 11:00:00'); // ~23h before NOW — the incident shape
  const r = await schedulerProgressingInvariant(db, { userData: dir, now: () => NOW }).check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /paused/);
  assert.match(r.message ?? '', /set_by:user/);
  assert.equal(r.remediation, 'robin resume');
  closeDb(db);
});

test('scheduler.progressing: FAILS with wedge wording when idle while active', async () => {
  const { db, dir } = freshSetup('power:\n  state: active\n');
  insertJobAt(db, '2026-05-29 05:00:00'); // 5h ago, but power is active → wedge
  const r = await schedulerProgressingInvariant(db, { userData: dir, now: () => NOW }).check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /wedged/);
  assert.equal(r.remediation, 'restart daemon');
  closeDb(db);
});

test('scheduler.progressing: ok while quiet hours or a metered network hold jobs (auto)', async () => {
  const { db, dir } = freshSetup(
    'power:\n  state: active\nnetwork:\n  mode: local-only\n  set_by: auto\n  reason: quiet_hours\n',
  );
  insertJobAt(db, '2026-05-29 03:00:00'); // 7h idle, by design
  const r = await schedulerProgressingInvariant(db, { userData: dir, now: () => NOW }).check();
  assert.equal(r.ok, true);
  closeDb(db);
});

test('scheduler.progressing: a forgotten manual offline names the network, not a wedge', async () => {
  const { db, dir } = freshSetup(
    'power:\n  state: active\nnetwork:\n  mode: offline\n  set_by: user\n',
  );
  insertJobAt(db, '2026-05-29 03:00:00');
  const r = await schedulerProgressingInvariant(db, { userData: dir, now: () => NOW }).check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /network is 'offline'/);
  assert.equal(r.remediation, 'robin online');
  closeDb(db);
});

// --- unreachable rule + reconnect grace (offline Robin) ---

test('scheduler.progressing: quiet while mode is local-only (auto unreachable)', async () => {
  const { db, dir } = freshSetup(
    'power:\n  state: active\nnetwork:\n  mode: local-only\n  set_by: auto\n  reason: unreachable\n  prior_mode: online\n',
  );
  insertJobAt(db, '2026-05-29 03:00:00'); // 7h idle while the internet was down
  const r = await schedulerProgressingInvariant(db, { userData: dir, now: () => NOW }).check();
  assert.equal(r.ok, true);
  closeDb(db);
});

test('scheduler.progressing: quiet inside reconnect grace, alerts after it', async () => {
  const back = (since: string) =>
    freshSetup(
      `power:\n  state: active\nnetwork:\n  mode: online\n  unreachable_cleared_at: '${since}'\n`,
    );
  const inside = back('2026-05-29T09:50:00Z'); // reconnected 10 min ago
  insertJobAt(inside.db, '2026-05-29 03:00:00');
  const r1 = await schedulerProgressingInvariant(inside.db, {
    userData: inside.dir,
    now: () => NOW,
  }).check();
  assert.equal(r1.ok, true, 'the scheduler is still draining the held backlog');
  closeDb(inside.db);

  const after = back('2026-05-29T09:29:00Z'); // 31 min ago
  insertJobAt(after.db, '2026-05-29 03:00:00');
  const r2 = await schedulerProgressingInvariant(after.db, {
    userData: after.dir,
    now: () => NOW,
  }).check();
  assert.equal(r2.ok, false);
  assert.match(r2.message ?? '', /wedged/);
  closeDb(after.db);
});
