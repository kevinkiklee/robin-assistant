import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../db.ts';
import { migration044 } from './044-recommendation-kind.ts';
import { allMigrations, applyMigrations } from './index.ts';

test('044 adds recommendations.kind defaulting to rec and is idempotent', () => {
  const db = openDb(':memory:');
  try {
    applyMigrations(db, allMigrations);
    const cols = db.prepare(`PRAGMA table_info(recommendations)`).all() as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const kind = cols.find((c) => c.name === 'kind');
    assert.ok(kind);
    assert.equal(kind.notnull, 1);
    assert.equal(kind.dflt_value, "'rec'");
    assert.doesNotThrow(() => migration044.up(db));
  } finally {
    db.close();
  }
});
