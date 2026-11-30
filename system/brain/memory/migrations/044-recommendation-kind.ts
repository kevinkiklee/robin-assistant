import type { Migration } from './types.ts';

/**
 * Adds `recommendations.kind` (`rec` | `followup`) so follow-ups the operator
 * committed to can share the table without appearing as ordinary recommendations.
 * Existing rows default to `rec`.
 */
export const migration044: Migration = {
  version: 44,
  name: 'recommendation-kind',
  up: (db) => {
    const cols = db.prepare(`PRAGMA table_info(recommendations)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'kind')) {
      db.exec(`ALTER TABLE recommendations ADD COLUMN kind TEXT NOT NULL DEFAULT 'rec';`);
    }
  },
};
