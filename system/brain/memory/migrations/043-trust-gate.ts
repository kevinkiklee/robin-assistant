import type { Migration } from './types.ts';

/**
 * Trust-gate columns, all nullable so existing rows stay valid:
 * - belief_candidates.hold: `'operator'` when a candidate is held for the operator to rule on.
 * - corrections.origin: where a correction came from (`local` | `agent` | `remote`).
 * - corrections.ruled_at: when the operator ruled on a correction.
 */
export const migration043: Migration = {
  version: 43,
  name: 'trust-gate',
  up: (db) => {
    const addIfMissing = (table: string, column: string) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT;`);
      }
    };
    addIfMissing('belief_candidates', 'hold');
    addIfMissing('corrections', 'origin');
    addIfMissing('corrections', 'ruled_at');
  },
};
