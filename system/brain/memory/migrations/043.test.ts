import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../db.ts';
import { migration043 } from './043-trust-gate.ts';
import { allMigrations, applyMigrations } from './index.ts';

test('043 adds hold, origin, ruled_at and is idempotent', () => {
  const db = openDb(':memory:');
  try {
    applyMigrations(db, allMigrations);
    const cols = (t: string) =>
      (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols('belief_candidates').includes('hold'));
    assert.ok(cols('corrections').includes('origin'));
    assert.ok(cols('corrections').includes('ruled_at'));
    // Second run must not throw.
    assert.doesNotThrow(() => migration043.up(db));
  } finally {
    db.close();
  }
});
