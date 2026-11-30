import type { RobinDb } from '../../../brain/memory/db.ts';
import type { Invariant } from '../types.ts';

/**
 * Transient-failure signature match, applied in JS (not SQL LIKE) so word
 * boundaries are exact: `LIKE '%502%'` also matched an unrelated string like
 * "offset 15023" (the substring "502" sits mid-digit-run there), a false
 * positive that would requeue a job for a failure it never actually had.
 * `\b...\b` anchors each alternative to real token boundaries instead.
 */
const TRANSIENT_ERROR_RE =
  /\b(50[234]|fetch failed|timeout|ECONNRESET|ETIMEDOUT|socket hang up)\b/i;

/**
 * An integration tick that hit the scheduler's handler timeout. `TimeoutError`
 * reads "timed out after", which the signatures above never matched, so these
 * rows sat open for the full 24h window.
 *
 * Deliberately ticks only. A timed-out handler isn't cancelled, so a retry can
 * overlap it; a tick's cron re-fires regardless, so a requeue adds no new kind
 * of side effect. A job handler or LLM call may not be idempotent, so those
 * "timed out" messages stay out.
 */
const TICK_TIMEOUT_RE = /\btick exceeded \d+ms timed out\b/;

/**
 * True for the only tick timeout this name has had in 24h, not yet retried. A
 * tick that times out again is wedged or degrading, and each retry holds the
 * sequential tick loop for the full timeout, so it stays `errored`: the alert
 * then sticks and the ladder escalates, instead of closing on every requeue.
 * Counts completed rows too, since `completeJob` keeps `last_error`.
 */
function isLoneTickTimeout(db: RobinDb, row: { name: string; retry_count: number }): boolean {
  if (row.retry_count > 0) return false;
  const { n } = db
    .prepare(
      `SELECT COUNT(*) AS n FROM jobs
        WHERE name = ? AND created_at > datetime('now','-1 day')
          AND last_error LIKE '%tick exceeded %ms timed out%'`,
    )
    .get(row.name) as { n: number };
  return n === 1;
}

/**
 * Flags job names that have landed in the `errored` state within the last 24
 * hours. A single errored row after a transient blip is acceptable noise, but
 * a recurring job that errors every tick is a real failure that the operator
 * needs to know about.
 *
 * `warning` severity: one errored run does not take the daemon down. The
 * message includes per-name counts so the alert wiring (Task 8) can surface
 * the worst offenders without further DB round-trips.
 */
export function jobsErroringInvariant(
  db: RobinDb,
  /** Platform-skipped scheduler job names (`integration.X.tick` / `job.X.run`). */
  skipped: () => ReadonlySet<string> = () => new Set(),
): Invariant {
  return {
    name: 'jobs.not_erroring',
    dependsOn: ['daemon.stable', 'daemon.heartbeating'],
    severity: 'warning',
    symptom: 'One or more scheduled jobs have errored within the last 24 hours.',
    cause:
      'A job handler threw an unhandled exception or timed out; the scheduler marked the row `errored`. Common roots: integration fault, LLM timeout, or a bug in a user job.',
    fix: 'Run `robin doctor` to see which jobs are failing; check the daemon log (`user-data/observability/logs/daemon.log`) for the root exception.',
    check: () => {
      try {
        const skip = skipped();
        const rows = (
          db
            .prepare(
              `SELECT name, COUNT(*) AS n FROM jobs
              WHERE state='errored' AND created_at > datetime('now','-1 day')
              GROUP BY name ORDER BY name`,
            )
            .all() as Array<{ name: string; n: number }>
        ).filter((r) => !skip.has(r.name));
        if (rows.length === 0) return { ok: true };
        return {
          ok: false,
          message: rows.map((r) => `${r.name} errored ${r.n}× in 24h`).join('; '),
          remediation: 'robin doctor; check daemon logs for the failing job',
        };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
    // Bounded transient requeue: only rows whose `last_error` matches a known
    // transient-failure signature (network blip, timeout, upstream 5xx) are
    // reset — an unrecognized signature (a real bug) is left `errored` so the
    // human-visible alert stays accurate. `retry_count < 5` is a hard ceiling:
    // a job that has already retried 5 times is treated as genuinely stuck,
    // not transient, regardless of how sympathetic its error message looks.
    // The requeue bumps it, because a requeue that passes the re-check closes
    // the incident and re-arms this repair: without the bump a failing row would
    // requeue on every new incident, and the ceiling would never be reached.
    //
    // `retry_count < 5` plus the 24h window stay in SQL (cheap, bounds the
    // set before it ever reaches JS); the signature match itself runs in JS
    // via TRANSIENT_ERROR_RE over that bounded set, for exact word-boundary
    // semantics (see the regex's doc comment above).
    repair: () => {
      const candidates = db
        .prepare(
          `SELECT id, name, retry_count, last_error FROM jobs
            WHERE state='errored'
              AND created_at > datetime('now','-1 day')
              AND retry_count < 5`,
        )
        .all() as Array<{
        id: number;
        name: string;
        retry_count: number;
        last_error: string | null;
      }>;
      const ids = candidates
        .filter(
          (r) =>
            r.last_error !== null &&
            (TRANSIENT_ERROR_RE.test(r.last_error) ||
              (TICK_TIMEOUT_RE.test(r.last_error) && isLoneTickTimeout(db, r))),
        )
        .map((r) => r.id);
      if (ids.length === 0) return;
      // Cron double-pending note: `rescheduleCronAfterCompletion` already
      // re-arms a cron-triggered job's NEXT scheduled occurrence the moment it
      // errors (system/kernel/scheduler/runner.ts's tickOnce, and the detached
      // cognition-child completion path both call it "regardless of
      // success/error so transient handler failures don't permanently silence
      // a recurring schedule"). Flipping THIS same row back to `pending` here
      // therefore intentionally risks a second pending row for the same cron
      // name — one already re-armed for the next tick, one from this
      // immediate retry. That's accepted: the scheduler claims rows FIFO by
      // `scheduled_at`, so the extra row just means this cron name gets
      // claimed twice in close succession rather than duplicating or
      // blocking any other work, and that's strictly better than leaving a
      // genuine transient failure stuck until the next natural cron fire.
      const placeholders = ids.map(() => '?').join(',');
      db.prepare(
        `UPDATE jobs SET state='pending', retry_count=retry_count+1, scheduled_at=datetime('now')
          WHERE id IN (${placeholders})`,
      ).run(...ids);
    },
  };
}
