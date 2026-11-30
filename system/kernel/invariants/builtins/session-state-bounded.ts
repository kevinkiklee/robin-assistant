import type { RobinDb } from '../../../brain/memory/db.ts';
import {
  countAgySessionState,
  countSessionState,
  gcStaleAgySessionState,
  gcStaleSessionState,
} from '../../../integrations/_runtime/gc.ts';
import type { Invariant } from '../types.ts';

/** Repair keeps this many days of session-dedup rows. No Claude Code transcript
 *  is touched after it goes idle, so two weeks is a generous floor; a re-parse of
 *  a pruned-then-resurfaced session is harmless (dedup_hit catches it). */
const DEFAULT_RETENTION_DAYS = 14;
/** Warn above this many session-state rows. The capture scanner sees thousands of
 *  transcript files/week across all of ~/.claude/projects; 40k sits well above a
 *  healthy 14-day window while catching unbounded growth early. */
const DEFAULT_WARN_ROWS = 40_000;

interface SessionStateSpec {
  name: string;
  label: string;
  symptom: string;
  cause: string;
  count: (db: RobinDb) => number;
  gc: (db: RobinDb, retentionDays: number) => number;
}

function buildSessionStateBoundedInvariant(
  db: RobinDb,
  spec: SessionStateSpec,
  opts: { warnRows?: number; retentionDays?: number } = {},
): Invariant {
  const warnRows = opts.warnRows ?? DEFAULT_WARN_ROWS;
  const retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
  return {
    name: spec.name,
    severity: 'warning',
    symptom: spec.symptom,
    cause: spec.cause,
    fix: `Run \`robin doctor --fix\` (the daily doctor prunes session-state rows untouched for ${retentionDays} days).`,
    check: () => {
      const n = spec.count(db);
      if (n <= warnRows) return { ok: true };
      return {
        ok: false,
        message: `${n} ${spec.label} session-state rows (ceiling ${warnRows})`,
        remediation: 'robin doctor --fix',
      };
    },
    repair: () => {
      spec.gc(db, retentionDays);
    },
  };
}

/**
 * The claude_code capture scanner records one `session:<project>:<id>` KV row per
 * transcript FILE it has ever seen (mtime dedup) and never prunes them, so
 * integration_state grows without bound if left unpruned. Mirrors
 * `jobs.history_bounded`: warn above a ceiling; `repair()` (daily doctor /
 * `--fix`) drops session-dedup rows untouched past the retention window.
 * Thresholds are injectable so tests stay fast.
 */
export function sessionStateBoundedInvariant(
  db: RobinDb,
  opts: { warnRows?: number; retentionDays?: number } = {},
): Invariant {
  return buildSessionStateBoundedInvariant(
    db,
    {
      name: 'state.claude_code_session_bounded',
      label: 'claude_code',
      symptom:
        'integration_state grows unboundedly: the capture scanner keeps one session-dedup row per transcript file ever seen.',
      cause:
        'claude_code session:* mtime-dedup rows are only ever upserted, never pruned without a retention sweep.',
      count: countSessionState,
      gc: gcStaleSessionState,
    },
    opts,
  );
}

/**
 * Bounds `agy_cli` `session:*` (mtime-dedup) and `meta:*` (hook session registry)
 * rows in `integration_state`, pruning entries untouched past the retention window.
 */
export function agySessionStateBoundedInvariant(
  db: RobinDb,
  opts: { warnRows?: number; retentionDays?: number } = {},
): Invariant {
  return buildSessionStateBoundedInvariant(
    db,
    {
      name: 'state.agy_cli_session_bounded',
      label: 'agy_cli',
      symptom:
        'integration_state grows unboundedly: agy_cli keeps session:* mtime-dedup and meta:* registry rows per conversation.',
      cause:
        'agy_cli session:* and meta:* rows are upserted on hook/capture ticks and require periodic retention pruning.',
      count: countAgySessionState,
      gc: gcStaleAgySessionState,
    },
    opts,
  );
}
