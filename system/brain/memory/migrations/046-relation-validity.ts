import type { Migration } from './types.ts';

/**
 * Adds `relations.valid_from` / `valid_to` (YYYY-MM-DD, nullable) so a relation
 * can be dated. Display readers hide a relation once `valid_to` has passed;
 * merge and hygiene still read every row. Existing rows stay NULL (always live).
 */
export const migration046: Migration = {
  version: 46,
  name: 'relation-validity',
  up: (db) => {
    const cols = db.prepare(`PRAGMA table_info(relations)`).all() as Array<{ name: string }>;
    for (const col of ['valid_from', 'valid_to']) {
      if (!cols.some((c) => c.name === col)) {
        db.exec(`ALTER TABLE relations ADD COLUMN ${col} TEXT;`);
      }
    }
  },
};
