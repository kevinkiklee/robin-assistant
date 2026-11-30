import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { dbFilePath } from '../../lib/paths.ts';
import { carryForwardOAuthState, dbHeldOpenElsewhere, runDbBackup, runDbVacuum } from './db.ts';

function freshUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'robin-db-cli-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(dbFilePath(dir));
  applyMigrations(db, allMigrations);
  // Insert a couple rows so vacuum has data to compact
  db.prepare(`INSERT INTO events (ts, kind, source, status, payload) VALUES (?, ?, ?, ?, ?)`).run(
    new Date().toISOString(),
    'test',
    't',
    'ok',
    '{}',
  );
  closeDb(db);
  return dir;
}

test('db backup: writes a copy to <db>.bak-<ts>', () => {
  const dir = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = dir;
  runDbBackup();
  const dbDir = join(dir, 'state', 'db');
  const files = readdirSync(dbDir);
  assert.ok(
    files.some((f) => f.startsWith('robin.sqlite.bak-')),
    `expected a .bak- file, got ${files.join(', ')}`,
  );
});

test('db backup: respects custom --path', () => {
  const dir = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = dir;
  const custom = join(dir, 'state', 'db', 'mybackup.sqlite');
  runDbBackup({ path: custom });
  assert.ok(existsSync(custom));
});

test('db vacuum: completes without error', () => {
  const dir = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = dir;
  runDbVacuum();
  // No throw is success
});

test("db restore: live OAuth tokens win over the backup's (spent) ones", () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-restore-'));
  const mk = (name: string, token: string) => {
    const path = join(dir, name);
    const db = openDb(path);
    applyMigrations(db, allMigrations);
    db.prepare(
      `INSERT INTO integration_state (integration_name, key, value) VALUES ('acme_fit', 'acme_fit_refresh_token', ?)`,
    ).run(token);
    db.prepare(
      `INSERT INTO integration_state (integration_name, key, value) VALUES ('acme_fit', 'cursor', ?)`,
    ).run(`${token}-cursor`);
    closeDb(db);
    return path;
  };
  const live = mk('live.sqlite', 'live-token');
  const backup = mk('backup.sqlite', 'spent-token');
  assert.equal(carryForwardOAuthState(live, backup), 1);
  const db = openDb(backup);
  const get = (k: string) =>
    (
      db
        .prepare(`SELECT value FROM integration_state WHERE integration_name='acme_fit' AND key=?`)
        .get(k) as { value: string }
    ).value;
  assert.equal(get('acme_fit_refresh_token'), 'live-token');
  assert.equal(get('cursor'), 'spent-token-cursor', 'non-credential state comes from the backup');
  closeDb(db);
});

test('db restore guard: refuses while another connection holds the live DB', () => {
  // Copying a backup over a file another process has open (an MCP server, a
  // still-running daemon) leaves that process's WAL pointing at the old pages;
  // its next write corrupts the restored file.
  const dir = freshUserData();
  const path = dbFilePath(dir);
  const holder = openDb(path);
  holder
    .prepare(`INSERT INTO events (ts, kind, source, status, payload) VALUES (?, ?, ?, ?, ?)`)
    .run(new Date().toISOString(), 'test', 't', 'ok', '{}');
  assert.equal(dbHeldOpenElsewhere(path), true);
  closeDb(holder);
  assert.equal(dbHeldOpenElsewhere(path), false, 'no other connection → safe to restore');
  assert.equal(existsSync(`${path}-wal`), false, 'the check leaves no WAL behind');
});
