import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { closeDb, openDb, type RobinDb } from '../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../brain/memory/migrations/index.ts';
import {
  AGY_INTEGRATION_NAME,
  AGY_META_PREFIX,
  getAgySession,
  listAgySessions,
  upsertAgySession,
} from './agy-session-registry.ts';

const dirs: string[] = [];
const dbs: RobinDb[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) closeDb(db);
  for (const dir of dirs.splice(0)) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-agy-reg-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  dbs.push(db);
  return db;
}

test('constants match expected integration name and prefix', () => {
  assert.equal(AGY_INTEGRATION_NAME, 'agy_cli');
  assert.equal(AGY_META_PREFIX, 'meta:');
});

test('upsertAgySession inserts meta:<id> row and preserves startedAt and cwd when omitted on update', () => {
  const db = freshDb();
  const transcriptA = '/tmp/agy/conv-1/transcript.jsonl';
  const transcriptB = '/tmp/agy/conv-1/transcript-v2.jsonl';

  upsertAgySession(db, {
    conversationId: 'conv-1',
    cwd: '/tmp/workspace/alpha',
    transcriptPath: transcriptA,
    now: '2026-11-26T10:00:00.000Z',
  });

  const row = db
    .prepare(`SELECT value FROM integration_state WHERE integration_name = ? AND key = ?`)
    .get('agy_cli', 'meta:conv-1') as { value: string } | undefined;
  assert.ok(row, 'expected meta:conv-1 row in integration_state');
  assert.deepEqual(JSON.parse(row.value), {
    conversationId: 'conv-1',
    cwd: '/tmp/workspace/alpha',
    transcriptPath: transcriptA,
    startedAt: '2026-11-26T10:00:00.000Z',
    lastSeenAt: '2026-11-26T10:00:00.000Z',
  });

  // Subsequent update with cwd omitted preserves existing cwd and startedAt.
  upsertAgySession(db, {
    conversationId: 'conv-1',
    transcriptPath: transcriptB,
    now: '2026-11-26T10:05:00.000Z',
  });

  assert.deepEqual(getAgySession(db, 'conv-1'), {
    conversationId: 'conv-1',
    cwd: '/tmp/workspace/alpha',
    transcriptPath: transcriptB,
    startedAt: '2026-11-26T10:00:00.000Z',
    lastSeenAt: '2026-11-26T10:05:00.000Z',
  });

  // Explicit new cwd updates cwd while preserving startedAt.
  upsertAgySession(db, {
    conversationId: 'conv-1',
    cwd: '/tmp/workspace/beta',
    transcriptPath: transcriptB,
    now: '2026-11-26T10:10:00.000Z',
  });

  assert.deepEqual(getAgySession(db, 'conv-1'), {
    conversationId: 'conv-1',
    cwd: '/tmp/workspace/beta',
    transcriptPath: transcriptB,
    startedAt: '2026-11-26T10:00:00.000Z',
    lastSeenAt: '2026-11-26T10:10:00.000Z',
  });
});

test('listAgySessions returns only valid meta:* records and skips corrupt or non-meta keys', () => {
  const db = freshDb();

  upsertAgySession(db, {
    conversationId: 'conv-a',
    cwd: '/tmp/work/a',
    transcriptPath: '/tmp/agy/conv-a.jsonl',
    now: '2026-11-26T10:00:00.000Z',
  });
  upsertAgySession(db, {
    conversationId: 'conv-b',
    transcriptPath: '/tmp/agy/conv-b.jsonl',
    now: '2026-11-26T10:01:00.000Z',
  });

  // Non-meta keys under agy_cli (e.g. session:* cursor/watermarks) must be skipped.
  db.prepare(`INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)`).run(
    'agy_cli',
    'session:conv-a',
    JSON.stringify({ lastCapturedLine: 42 }),
  );
  // Corrupt JSON under meta: must be skipped.
  db.prepare(`INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)`).run(
    'agy_cli',
    'meta:corrupt-json',
    '{not valid json',
  );
  // Wrong-shape JSON under meta: must be skipped.
  db.prepare(`INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)`).run(
    'agy_cli',
    'meta:bad-shape',
    JSON.stringify({ conversationId: 'bad-shape' }),
  );
  // Another integration's meta:* key must not leak in.
  db.prepare(`INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)`).run(
    'other_integration',
    'meta:other-1',
    JSON.stringify({
      conversationId: 'other-1',
      transcriptPath: '/tmp/other.jsonl',
      startedAt: '2026-11-26T09:00:00.000Z',
      lastSeenAt: '2026-11-26T09:00:00.000Z',
    }),
  );

  const sessions = listAgySessions(db).sort((a, b) =>
    a.conversationId.localeCompare(b.conversationId),
  );
  assert.deepEqual(sessions, [
    {
      conversationId: 'conv-a',
      cwd: '/tmp/work/a',
      transcriptPath: '/tmp/agy/conv-a.jsonl',
      startedAt: '2026-11-26T10:00:00.000Z',
      lastSeenAt: '2026-11-26T10:00:00.000Z',
    },
    {
      conversationId: 'conv-b',
      transcriptPath: '/tmp/agy/conv-b.jsonl',
      startedAt: '2026-11-26T10:01:00.000Z',
      lastSeenAt: '2026-11-26T10:01:00.000Z',
    },
  ]);
});

test('getAgySession returns null when missing or corrupt', () => {
  const db = freshDb();

  assert.equal(getAgySession(db, 'missing'), null);

  db.prepare(`INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)`).run(
    'agy_cli',
    'meta:corrupt',
    'not-json',
  );
  assert.equal(getAgySession(db, 'corrupt'), null);

  db.prepare(`INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)`).run(
    'agy_cli',
    'meta:incomplete',
    JSON.stringify({ conversationId: 'incomplete', transcriptPath: 123 }),
  );
  assert.equal(getAgySession(db, 'incomplete'), null);
});
