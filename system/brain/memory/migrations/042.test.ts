import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../db.ts';
import { allMigrations, applyMigrations } from './index.ts';

test('migration 042 adds nullable backend column to agent_usage and is idempotent', () => {
  const db = openDb(':memory:');
  try {
    applyMigrations(db, allMigrations);
    const cols = db.prepare(`PRAGMA table_info(agent_usage)`).all() as Array<{
      name: string;
      notnull: number;
    }>;
    const col = cols.find((c) => c.name === 'backend');
    assert.ok(col, 'expected backend column');
    assert.equal(col.notnull, 0);
    // Re-running migration 042 up() directly is a safe no-op.
    const m42 = allMigrations.find((m) => m.version === 42);
    assert.ok(m42);
    assert.doesNotThrow(() => m42.up(db));
  } finally {
    db.close();
  }
});
