import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from './db.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import type { RecallLogEntry } from './recall.ts';
import { RecallLogQueue } from './recall-log-queue.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-logqueue-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function makeEntry(i: number, overrides: Partial<RecallLogEntry> = {}): RecallLogEntry {
  return {
    ts: `2026-12-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`,
    queryHash: `hash-${i}`,
    resultCount: i,
    source: 'auto',
    outcome: i % 2 === 0 ? 'injected' : 'filtered',
    topScore: i === 0 ? null : 0.85,
    sessionId: i === 0 ? null : `sess-${i}`,
    injectedContentIds: JSON.stringify([i + 1]),
    space: 'gemini',
    keptJson: JSON.stringify({ docs: [], snippets: [i + 1], corrections: [], habits: 0, loops: 0 }),
    ...overrides,
  };
}

test('RecallLogQueue: enqueue writes 0 rows synchronously and flush inserts all fields in one transaction', () => {
  const db = freshDb();
  const queue = new RecallLogQueue(db, { flushIntervalMs: 60_000, maxBatch: 32 });

  const e0 = makeEntry(0, { keptJson: undefined, topScore: null, sessionId: null });
  const e1 = makeEntry(1);
  queue.enqueue(e0);
  queue.enqueue(e1);

  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n,
    0,
    'enqueue below maxBatch must write 0 rows synchronously',
  );

  // Spy on db.transaction to verify batched single-transaction flush.
  let txCount = 0;
  const origTx = db.transaction.bind(db);
  db.transaction = ((fn: Parameters<typeof db.transaction>[0]) => {
    txCount++;
    return origTx(fn);
  }) as typeof db.transaction;

  const inserted = queue.flush();
  assert.equal(inserted, 2);
  assert.equal(txCount, 1, 'flush must use a single db.transaction');
  assert.equal(queue.flush(), 0, 'second flush on empty queue returns 0');

  const rows = db
    .prepare(
      `SELECT ts, query_hash, result_count, source, outcome, top_score, session_id,
              injected_content_ids, space, kept_json
         FROM recall_log ORDER BY id`,
    )
    .all() as Array<{
    ts: string;
    query_hash: string;
    result_count: number;
    source: string;
    outcome: string;
    top_score: number | null;
    session_id: string | null;
    injected_content_ids: string;
    space: string;
    kept_json: string | null;
  }>;

  assert.equal(rows.length, 2);
  assert.equal(rows[0].query_hash, 'hash-0');
  assert.equal(rows[0].top_score, null);
  assert.equal(rows[0].session_id, null);
  assert.equal(rows[0].kept_json, null);
  assert.equal(rows[1].query_hash, 'hash-1');
  assert.equal(rows[1].outcome, 'filtered');
  assert.equal(rows[1].top_score, 0.85);
  assert.equal(rows[1].session_id, 'sess-1');
  assert.equal(rows[1].space, 'gemini');
  assert.equal(rows[1].kept_json, e1.keptJson);

  queue.close();
  closeDb(db);
});

test('RecallLogQueue: auto-flushes at default maxBatch (32) and custom maxBatch', () => {
  const db = freshDb();
  const queue = new RecallLogQueue(db, { flushIntervalMs: 60_000 });

  for (let i = 0; i < 31; i++) {
    queue.enqueue(makeEntry(i));
  }
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n,
    0,
    '31 items must still be buffered',
  );

  queue.enqueue(makeEntry(31));
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n,
    32,
    '32nd item triggers synchronous auto-flush',
  );
  assert.equal(queue.flush(), 0, 'queue is empty after auto-flush');

  // Custom maxBatch = 3
  const smallQueue = new RecallLogQueue(db, { flushIntervalMs: 60_000, maxBatch: 3 });
  smallQueue.enqueue(makeEntry(40));
  smallQueue.enqueue(makeEntry(41));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n, 32);
  smallQueue.enqueue(makeEntry(42));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n, 35);

  smallQueue.close();
  queue.close();
  closeDb(db);
});

test('RecallLogQueue: auto-flushes on flushIntervalMs timer and close() flushes remaining rows', async () => {
  const db = freshDb();
  // Verify default 250ms timer flushes when un-flushed rows sit in queue.
  const defaultQueue = new RecallLogQueue(db);
  defaultQueue.enqueue(makeEntry(10));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n, 0);

  await new Promise((r) => setTimeout(r, 320));
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n,
    1,
    'default 250ms timer must flush queued entry',
  );
  defaultQueue.close();

  // close() flushes buffered rows immediately and clears timer cleanly.
  const fastQueue = new RecallLogQueue(db, { flushIntervalMs: 50, maxBatch: 32 });
  fastQueue.enqueue(makeEntry(20));
  fastQueue.enqueue(makeEntry(21));
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n, 1);

  fastQueue.close();
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n,
    3,
    'close() must flush remaining queued rows synchronously',
  );
  // Idempotent second close() and post-close enqueue must not throw or leave timers.
  fastQueue.close();
  assert.doesNotThrow(() => fastQueue.enqueue(makeEntry(22)));

  closeDb(db);
});

test('RecallLogQueue: tolerates DB/table errors cleanly without throwing', () => {
  const db = freshDb();
  const queue = new RecallLogQueue(db, { flushIntervalMs: 60_000 });
  db.exec('DROP TABLE recall_log');

  assert.doesNotThrow(() => queue.enqueue(makeEntry(1)));
  assert.equal(queue.flush(), 0, 'failed flush returns 0 without throwing');
  assert.equal(queue.flush(), 0, 'failed batch was cleared so retry does not grow infinitely');

  queue.close();
  closeDb(db);
});
