import type { RobinDb } from '../../../brain/memory/db.ts';
import { deniedKindSql } from '../../../brain/memory/embed-policy.ts';
import { liveBeliefEligibilitySql } from '../../../brain/memory/vec-local.ts';
import type { Invariant } from '../types.ts';

// Same tolerance as vec.index_synced: flag meaningful drift, not a mid-batch lag.
const ABS_TOLERANCE = 10;
const FRACTION_TOLERANCE = 0.02; // 2%

export interface VecLocalSyncedOptions {
  /**
   * Whether an `embed-local` role is configured. Default: the local index has been
   * used at least once (local_embed_meta has a model row), so a machine that never
   * set up offline recall is not nagged.
   */
  hasLocalRole?: () => boolean;
}

function usedBefore(db: RobinDb): boolean {
  try {
    return !!db.prepare(`SELECT 1 FROM local_embed_meta WHERE key = 'model'`).get();
  } catch {
    return false;
  }
}

/**
 * events_vec_local (the offline recall index) must cover every embeddable content
 * row. Pending = embeddable rows (per embed-policy) lacking a local vector. Ok when
 * no embed-local role is configured.
 */
export function vecLocalSyncedInvariant(db: RobinDb, opts: VecLocalSyncedOptions = {}): Invariant {
  const hasRole = opts.hasLocalRole ?? (() => usedBefore(db));
  return {
    name: 'vec.local_index_synced',
    severity: 'warning',
    symptom:
      'Offline recall returns few semantic matches: part of the corpus has no local embedding.',
    cause:
      'events_vec_local is behind events_content — the local embed model was unavailable, a backfill was interrupted, or the index was never built.',
    fix: 'Run `robin reindex --local` to embed the missing rows with the local model.',
    check: () => {
      if (!hasRole()) return { ok: true };
      const denied = deniedKindSql('e.kind');
      const notNoise = `NOT EXISTS (SELECT 1 FROM events e WHERE e.content_ref = c.id AND ${denied.sql})`;
      const eligible = `${notNoise} AND ${liveBeliefEligibilitySql(db, 'c.id')}`;
      const embeddable = (
        db
          .prepare(`SELECT COUNT(*) AS n FROM events_content c WHERE ${eligible}`)
          .get(...denied.params) as { n: number }
      ).n;
      const pending = (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM events_content c
              WHERE ${eligible}
                AND NOT EXISTS (SELECT 1 FROM events_vec_local v WHERE v.rowid = c.id)`,
          )
          .get(...denied.params) as { n: number }
      ).n;
      const tolerance = Math.max(ABS_TOLERANCE, Math.floor(embeddable * FRACTION_TOLERANCE));
      if (pending <= tolerance) return { ok: true };
      return {
        ok: false,
        message: `events_vec_local is missing ${pending} of ${embeddable} embeddable rows`,
        remediation: 'robin reindex --local',
      };
    },
  };
}
