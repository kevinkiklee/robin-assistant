import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../db.ts';
import { allMigrations, applyMigrations } from './index.ts';

test('045 creates action_ledger with its status index', () => {
  const db = openDb(':memory:');
  try {
    applyMigrations(db, allMigrations);
    const table = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='action_ledger'`)
      .get();
    assert.ok(table, 'action_ledger table missing');
    const index = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='action_ledger_status'`)
      .get();
    assert.ok(index, 'action_ledger_status index missing');
  } finally {
    db.close();
  }
});

test('045 enforces a unique idempotency_key', () => {
  const db = openDb(':memory:');
  try {
    applyMigrations(db, allMigrations);
    const insert = db.prepare(
      `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by)
       VALUES (?, 'email.draft', 'reversible', '{}', 'hash-a', 'operator')`,
    );
    insert.run('key-1');
    assert.throws(() => insert.run('key-1'), /UNIQUE constraint failed/);
  } finally {
    db.close();
  }
});

test('045 defaults status to staged and sets created_at', () => {
  const db = openDb(':memory:');
  try {
    applyMigrations(db, allMigrations);
    db.prepare(
      `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by)
       VALUES ('key-2', 'calendar.hold', 'reversible', '{}', 'hash-b', 'operator')`,
    ).run();
    const row = db
      .prepare(`SELECT status, created_at FROM action_ledger WHERE idempotency_key = 'key-2'`)
      .get() as { status: string; created_at: string };
    assert.equal(row.status, 'staged');
    assert.ok(row.created_at.length > 0);
  } finally {
    db.close();
  }
});
