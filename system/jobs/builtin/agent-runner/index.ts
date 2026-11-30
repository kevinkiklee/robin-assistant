import { type ChildProcess, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquire, release } from '../../../agent/single-flight.ts';
import { isOfflineDeferred, isQuotaDeferred } from '../../../agent/usage-ledger.ts';
import type { RobinDb } from '../../../brain/memory/db.ts';
import { loadPolicies } from '../../../kernel/config/load.ts';
import { recordAlert, resolveAlert } from '../../../kernel/runtime/alert-store.ts';
import { resolveUserDataDir } from '../../../lib/paths.ts';
import {
  clearRemediationRequest,
  MAX_ATTEMPTS,
  peekRemediationRequest,
  writeRemediationRequest,
} from '../../../lib/remediation-request.ts';
import type { Job, JobContext, JobResult } from '../../_runtime/types.ts';
import { preCheck } from './pre-checks.ts';

/**
 * The autonomous handlers, in a fixed round-robin order. One handler is
 * dispatched per tick; the cursor advances and persists so the next tick picks
 * the following handler. A constant list (vs. reading REGISTRY) keeps the order
 * stable and the job free of handler-module import side-effects.
 *
 * L (agentic daily brief) is out of the rotation (2026-10-02): its brief landed
 * only in its own learning record — the delivered brief is the 4:30 job plus
 * dream-synthesis — so ~$1.50/run bought nothing. It stays registered for
 * on-demand `robin agent --handler=L`.
 */
const AUTONOMOUS_HANDLERS = ['B', 'D', 'E', 'F', 'G', 'H', 'K'] as const;

/**
 * Single-flight stale window. A detached child runs `runAgent` to completion
 * (handlers cap at a 30-min timeout), so the lock must outlive the longest run
 * plus slack. 45 min: long enough that a still-running child is never stomped,
 * short enough that a crashed child's abandoned lock is reclaimed within a tick
 * or two rather than wedging the runner for hours.
 */
const LOCK_STALE_MS = 45 * 60_000;

/** Mirrors the jobs/integrations loader: prefer compiled .js, else .ts under tsx. */
const IS_COMPILED = import.meta.url.endsWith('.js');

/** Signature of the injectable spawner — a thin subset of child_process.spawn. */
export type SpawnFn = typeof spawn;

export interface AgentRunnerDeps {
  /** Injected so tests use a fake instead of spawning a real child. */
  spawn?: SpawnFn;
  /** Absolute user-data dir; resolved from the environment when omitted. */
  userDataDir?: string;
  /** Resolves the runner-entry script path; overridable in tests. */
  runnerEntryPath?: () => string;
  /** Master kill-switch check; defaults to reading `agent.enabled` from policies. */
  isEnabled?: () => boolean;
}

/**
 * Resolve the runner-entry script next to this module: from
 * system/jobs/builtin/agent-runner/ up to system/agent/runner-entry.{js,ts}.
 * Compiled runs spawn the .js; tsx dev runs spawn the .ts.
 */
function defaultRunnerEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const ext = IS_COMPILED ? 'js' : 'ts';
  return join(here, '..', '..', '..', 'agent', `runner-entry.${ext}`);
}

/** Path to the persisted round-robin cursor (a single integer). */
function cursorPath(userDataDir: string): string {
  return join(userDataDir, 'state', 'runtime', 'agent-runner-cursor');
}

/** Path to the single-flight lockfile shared with any manual runner invocation. */
function lockPath(userDataDir: string): string {
  return join(userDataDir, 'state', 'runtime', 'agent-runner.lock');
}

/** Read the persisted cursor; defaults to 0 on missing/corrupt/out-of-bounds. */
function readCursor(userDataDir: string): number {
  try {
    const n = Number.parseInt(readFileSync(cursorPath(userDataDir), 'utf8').trim(), 10);
    return Number.isFinite(n) && n >= 0 && n < AUTONOMOUS_HANDLERS.length ? n : 0;
  } catch {
    return 0;
  }
}

/** Persist the next cursor position. */
function writeCursor(userDataDir: string, n: number): void {
  const p = cursorPath(userDataDir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, String(n), 'utf8');
}

/** Bench policy (spec §B4): 3 consecutive failures bench a handler for the next
 * 3 full rotations. The bench expires on its own; the streak query only counts
 * rows newer than the bench timestamp, so an expired bench can't instantly
 * re-trigger on the same three old failures. */
const BENCH_AFTER_FAILURES = 3;
const BENCH_ROTATIONS = 3;

interface AdaptiveState {
  rotation: number;
  /** handler → bench: skipped while rotation < until; `at` is the streak watermark. */
  benches: Record<string, { until: number; at: string }>;
  /** handler → lifetime count of pre-check skips (surfaced by metrics --agents). */
  skips: Record<string, number>;
}

function adaptivePath(userDataDir: string): string {
  return join(userDataDir, 'state', 'runtime', 'agent-runner-adaptive.json');
}

function readAdaptive(userDataDir: string): AdaptiveState {
  try {
    const raw = JSON.parse(
      readFileSync(adaptivePath(userDataDir), 'utf8'),
    ) as Partial<AdaptiveState>;
    return {
      rotation: typeof raw.rotation === 'number' ? raw.rotation : 0,
      benches: raw.benches && typeof raw.benches === 'object' ? raw.benches : {},
      skips: raw.skips && typeof raw.skips === 'object' ? raw.skips : {},
    };
  } catch {
    return { rotation: 0, benches: {}, skips: {} };
  }
}

function writeAdaptive(userDataDir: string, s: AdaptiveState): void {
  const p = adaptivePath(userDataDir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(s), 'utf8');
}

/** Last-N consecutive-failure check for a handler, ignoring rows at/before the
 * given watermark (the handler's last bench). Failure = error/timeout/denied
 * status or a did-work claim its verifier rejected. Quota and offline deferrals
 * are not runs and are skipped (they neither break nor extend a streak). */
function hasFailureStreak(db: RobinDb, handler: string, sinceTs: string | undefined): boolean {
  const rows = db
    .prepare(
      `SELECT status, verified FROM agent_usage
        WHERE surface='agentic-autonomous' AND label=? AND (? IS NULL OR ts > ?)
          AND NOT COALESCE(status='capped' AND subtype IN ('quota', 'offline'), 0)
        ORDER BY ts DESC LIMIT ?`,
    )
    .all(handler, sinceTs ?? null, sinceTs ?? null, BENCH_AFTER_FAILURES) as Array<{
    status: string | null;
    verified: string | null;
  }>;
  if (rows.length < BENCH_AFTER_FAILURES) return false;
  return rows.every(
    (r) =>
      r.status === 'error' ||
      r.status === 'timeout' ||
      r.status === 'denied' ||
      r.verified === 'outcome-mismatch',
  );
}

/** True when the handler's most recent run (post-watermark) was not a failure.
 * Used to clear an expired bench only on observed recovery (spec §B4: "the first
 * successful run afterwards resets the failure counter"). No row → false: an
 * expired bench with no post-bench run has shown no evidence of recovery, so the
 * entry (the streak watermark) and its alert stay put. */
function latestRunSucceeded(db: RobinDb, handler: string, sinceTs: string | undefined): boolean {
  // Quota and offline deferrals are not runs (no work attempted): look past
  // them to the latest real run. A handful of rows is plenty — deferrals are rare.
  const rows = db
    .prepare(
      `SELECT status, subtype, verified FROM agent_usage
        WHERE surface='agentic-autonomous' AND label=? AND (? IS NULL OR ts > ?)
        ORDER BY ts DESC`,
    )
    .all(handler, sinceTs ?? null, sinceTs ?? null) as Array<{
    status: string | null;
    subtype: string | null;
    verified: string | null;
  }>;
  const r = rows.find((x) => !isQuotaDeferred(x) && !isOfflineDeferred(x));
  if (!r) return false;
  return !(
    r.status === 'error' ||
    r.status === 'timeout' ||
    r.status === 'denied' ||
    r.verified === 'outcome-mismatch'
  );
}

/**
 * Tick: pick the next autonomous handler (round-robin), take the single-flight
 * lock, and spawn a DETACHED child that runs the handler to completion outside
 * this 120s tick. Returns immediately — the tick never waits on the child.
 *
 *  - lock held by a fresh run → `{status:'skipped'}` (no spawn, cursor untouched)
 *  - lock acquired → spawn detached + unref, advance cursor, `{status:'ok'}`
 */
export async function runAgentRunner(
  ctx: JobContext,
  deps: AgentRunnerDeps = {},
): Promise<JobResult> {
  const userDataDir = deps.userDataDir ?? resolveUserDataDir();

  // Master kill-switch: agentic runs make real, paid SDK calls, so the feature is
  // OFF unless explicitly enabled. A disabled tick is a clean no-op (never spawns).
  const isEnabled = deps.isEnabled ?? (() => loadPolicies(userDataDir).agent.enabled);
  if (!isEnabled()) {
    return { status: 'skipped', message: 'agent.enabled is false' };
  }

  const spawnFn = deps.spawn ?? spawn;
  const runnerEntry = (deps.runnerEntryPath ?? defaultRunnerEntryPath)();

  const lock = lockPath(userDataDir);
  if (!acquire(lock, { staleMs: LOCK_STALE_MS, now: () => ctx.now().getTime() })) {
    // A prior detached run is still in flight (or a manual one) — back off this tick.
    ctx.log.info({ lock }, 'agent-runner: lock held, skipping tick');
    return { status: 'skipped', message: 'autonomous runner already in flight' };
  }

  // Adaptive dispatch (spec §B4): round-robin is the base order; pre-checks and
  // 3-strikes benching modulate it. Cursor + adaptive state read after the lock
  // so a skipped tick never burns a handler slot.
  const adaptive = readAdaptive(userDataDir);
  const knowledgeDir = join(userDataDir, 'content', 'knowledge');
  const cursor = readCursor(userDataDir);
  let picked: string | undefined;
  let goal: string | undefined;
  let steps = 0;

  // Audit-requested remediation (2026-10-31) jumps the rotation: K runs with the
  // nightly reliability audit's findings as its goal, and the cursor stays put so
  // no other handler loses its turn. A benched K waits out its bench as usual.
  // The request is NOT consumed here: runner-entry clears it once K completes a
  // run on it, so a run skipped for review backlog or one that errors is retried
  // on the next tick — up to MAX_ATTEMPTS, then it waits for the next audit.
  let requestId: string | undefined;
  const request = peekRemediationRequest(userDataDir, ctx.now());
  const kBench = adaptive.benches.K;
  if (request && (request.attempts ?? 0) >= MAX_ATTEMPTS) {
    clearRemediationRequest(userDataDir);
    ctx.log.warn(
      { date: request.date, attempts: request.attempts },
      'agent-runner: remediation request gave up after max attempts',
    );
  } else if (request && !(kBench && adaptive.rotation < kBench.until)) {
    picked = 'K';
    goal = request.goal;
    requestId = request.createdAt;
    writeRemediationRequest(userDataDir, { ...request, attempts: (request.attempts ?? 0) + 1 });
    ctx.log.info({ date: request.date }, 'agent-runner: dispatching K for the reliability audit');
  }

  for (let i = 0; i < AUTONOMOUS_HANDLERS.length && !picked; i++) {
    const h = AUTONOMOUS_HANDLERS[(cursor + i) % AUTONOMOUS_HANDLERS.length] as string;
    steps = i + 1;
    const bench = adaptive.benches[h];

    if (bench && adaptive.rotation < bench.until) {
      ctx.log.info({ handler: h, until: bench.until }, 'agent-runner: benched, skipping');
      continue;
    }
    // Expired bench, recovery observed: the bench entry doubles as the streak
    // watermark, and its alert reads "benched after failures". Clear BOTH only on
    // an observed post-bench SUCCESS (spec §B4: "the first successful run
    // afterwards resets the failure counter") — never on bench expiry alone,
    // which is zero evidence the handler is healthy. If the post-watermark run
    // failed (or hasn't happened yet), the entry stays: it no longer blocks
    // dispatch (rotation >= until), it preserves the watermark, and the alert
    // stays open until real recovery.
    //
    // INVARIANT: the entry is deleted ONLY when a post-bench run succeeded, so
    // the watermark can never be dropped while the old pre-bench failures are
    // still the newest rows. That kills the re-bench-on-stale-failures hazard:
    // after deletion the streak query (watermark `undefined`) returns the latest
    // 3 rows newest-first, and the newest is that success → `every(failure)` is
    // false → no re-bench (see the LIMIT 3 query in hasFailureStreak).
    if (bench && latestRunSucceeded(ctx.db, h, bench.at)) {
      delete adaptive.benches[h];
      try {
        resolveAlert(ctx.db, 'agent-runner', `handler-benched:${h}`);
      } catch {
        /* best-effort: alerting never throws into the job */
      }
    }
    // 3-strikes: bench instead of dispatching. Counts only runs after the bench
    // watermark (`adaptive.benches[h]?.at`, re-read since the success branch above
    // may have just deleted the entry). With the watermark gone after a genuine
    // post-bench success, the LIMIT-3 streak query sees that success as the newest
    // row, so `every(failure)` is false and the old pre-bench failures cannot
    // re-trigger a bench.
    if (hasFailureStreak(ctx.db, h, adaptive.benches[h]?.at)) {
      adaptive.benches[h] = {
        until: adaptive.rotation + BENCH_ROTATIONS,
        at: ctx.now().toISOString(),
      };
      try {
        recordAlert(ctx.db, {
          severity: 'warning',
          source: 'agent-runner',
          key: `handler-benched:${h}`,
          message: `handler ${h} failed ${BENCH_AFTER_FAILURES} consecutive runs — benched for ${BENCH_ROTATIONS} rotations`,
        });
      } catch {
        /* best-effort: alerting never throws into the job */
      }
      ctx.log.warn({ handler: h }, 'agent-runner: benched after failure streak');
      continue;
    }
    const pc = preCheck(h, { db: ctx.db, knowledgeDir, now: ctx.now });
    if (!pc.run) {
      adaptive.skips[h] = (adaptive.skips[h] ?? 0) + 1;
      ctx.log.info({ handler: h, reason: pc.reason }, 'agent-runner: pre-check skip');
      continue;
    }
    picked = h;
  }

  // Advance cursor past everything examined; count completed rotations.
  adaptive.rotation += Math.floor((cursor + steps) / AUTONOMOUS_HANDLERS.length);
  writeCursor(userDataDir, (cursor + steps) % AUTONOMOUS_HANDLERS.length);
  writeAdaptive(userDataDir, adaptive);

  if (!picked) {
    release(lock);
    return { status: 'skipped', message: 'all handlers benched or pre-check-skipped' };
  }
  const handler = picked;

  // Detached child: outlives this process, fully unref'd so the daemon's tick
  // loop is never blocked waiting on the agent run.
  //
  // cwd is pinned to the repo root, derived from the runner-entry path
  // (<root>/{dist|system}/agent/runner-entry.*) — the daemon's own cwd is
  // user-data (launchd WorkingDirectory), and inheriting it broke every
  // cwd-relative resolution in the child until 2026-07-16.
  //
  // stderr/stdout append to observability/logs/agent-runner.log: with
  // stdio:'ignore' a child that died before its ledger write left NO trace,
  // which hid a month of failed runs.
  const repoRoot = dirname(dirname(dirname(runnerEntry)));
  const args = [
    'exec',
    'tsx',
    runnerEntry,
    `--handler=${handler}`,
    ...(goal ? [`--goal=${goal}`] : []),
    ...(requestId ? [`--request=${requestId}`] : []),
  ];
  let logFd: number | undefined;
  try {
    const logDir = join(userDataDir, 'observability', 'logs');
    mkdirSync(logDir, { recursive: true });
    logFd = openSync(join(logDir, 'agent-runner.log'), 'a');
  } catch {
    logFd = undefined; // a log failure must never block dispatch
  }
  let child: ChildProcess;
  try {
    child = spawnFn('pnpm', args, {
      detached: true,
      cwd: repoRoot,
      stdio: logFd === undefined ? 'ignore' : ['ignore', logFd, logFd],
    });
    child.unref();
  } catch (err) {
    if (logFd !== undefined) closeSync(logFd);
    // If the spawn itself fails, release the lock so the next tick can retry
    // instead of waiting for the stale-ms window to expire. The cursor has
    // already advanced past this handler — a failed spawn deliberately consumes
    // the turn rather than pinning the cursor and starving the rest of the
    // rotation; the handler gets retried on its next pass.
    release(lock);
    ctx.log.error({ err, handler }, 'agent-runner: failed to spawn detached runner');
    return { status: 'error', message: `failed to spawn runner for handler ${handler}` };
  }

  if (logFd !== undefined) {
    try {
      writeSync(
        logFd,
        `\n[${ctx.now().toISOString()}] agent-runner: dispatch handler ${handler} (pid ${child.pid})\n`,
      );
    } catch {
      // banner is best-effort
    }
    closeSync(logFd); // the child holds its own duplicate of the fd
  }
  ctx.log.info({ handler, pid: child.pid, runnerEntry }, 'agent-runner: spawned detached runner');
  return { status: 'ok', message: `dispatched autonomous handler ${handler}` };
}

export const job: Job = {
  run: (ctx) => runAgentRunner(ctx),
};

// Re-exported for tests + operators that want to introspect the rotation.
export { AUTONOMOUS_HANDLERS, LOCK_STALE_MS };

/** True when the lockfile currently exists (for tests/diagnostics). */
export function lockExists(userDataDir: string): boolean {
  return existsSync(lockPath(userDataDir));
}
