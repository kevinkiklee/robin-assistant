import type { Migration } from './types.ts';

/**
 * Records which agent backend (`claude` | `agy`) executed an agentic run so
 * usage/health reporting and fallback telemetry can attribute rows accurately.
 * Nullable so rows written before migration 042 remain valid.
 */
export const migration042: Migration = {
  version: 42,
  name: 'agent-usage-backend',
  up: (db) => {
    const cols = db.prepare(`PRAGMA table_info(agent_usage)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'backend')) {
      db.exec(`ALTER TABLE agent_usage ADD COLUMN backend TEXT;`);
    }
  },
};
