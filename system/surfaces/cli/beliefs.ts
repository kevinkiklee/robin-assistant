import { UsageLedger } from '../../agent/usage-ledger.ts';
import { reconcileConflicts } from '../../brain/cognition/belief-reconcile.ts';
import { runTopicHygiene } from '../../brain/cognition/topic-hygiene.ts';
import { buildDispatcherFromConfig } from '../../brain/llm/build-dispatcher.ts';
import type { LLMDispatcher } from '../../brain/llm/dispatcher.ts';
import {
  countPendingCandidates,
  listBeliefCandidates,
  resolveBeliefCandidate,
  resolveBeliefCandidates,
  selectTriageCandidates,
} from '../../brain/memory/belief-candidate.ts';
import {
  type CanonicalizeResult,
  canonicalizeBeliefHeads,
} from '../../brain/memory/canonicalize-heads.ts';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { resolveCliOrigin, type WriteOrigin } from '../../brain/memory/origin.ts';
import { PROMOTION_THRESHOLD, type ProvenanceClass } from '../../brain/memory/provenance.ts';
import { loadModels } from '../../kernel/config/load.ts';
import { dbFilePath, resolveUserDataDir } from '../../lib/paths.ts';

export interface BeliefsCliOptions {
  /** Filter `review` by candidate status (default: pending). */
  status?: 'pending' | 'promoted' | 'rejected';
  /** Cap rows printed by `review`. */
  limit?: number;
  /** Reason recorded with promote/reject. */
  reason?: string;
}

/** Build a dispatcher the same way the MCP core deps do — lenient, null on failure. */
function buildLlm(userData: string, db: RobinDb): LLMDispatcher | null {
  try {
    return buildDispatcherFromConfig(loadModels(userData), {
      lenient: true,
      ledger: new UsageLedger(db),
      userData,
    });
  } catch {
    return null;
  }
}

/** Compact age string from a SQLite `YYYY-MM-DD HH:MM:SS` (UTC) timestamp. */
function ageOf(createdAt: string): string {
  // SQLite stores space-separated UTC; append Z so Date parses it as UTC.
  const then = Date.parse(`${createdAt.replace(' ', 'T')}Z`);
  if (Number.isNaN(then)) return '?';
  const secs = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * `robin beliefs review` (alias `list`) — print candidate beliefs awaiting review.
 * Honors `--status=` (default pending) and `--limit=`.
 */
export function runBeliefsReview(opts: BeliefsCliOptions = {}): void {
  const userData = resolveUserDataDir();
  const db: RobinDb = openDb(dbFilePath(userData));
  try {
    const status = opts.status ?? 'pending';
    const candidates = listBeliefCandidates(db, {
      status,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
    /* biome-ignore-start lint/suspicious/noConsole: CLI output */
    if (candidates.length === 0) {
      console.log(`No ${status} belief candidates.`);
    } else {
      console.log(`${status} belief candidates (${candidates.length}):`);
      for (const c of candidates) {
        const conf = c.confidence == null ? '—' : c.confidence.toFixed(2);
        console.log(
          `  #${c.id}  [${c.topic}]  conf=${conf}  age=${ageOf(c.createdAt)}\n      ${c.claim}`,
        );
      }
    }
    if (status === 'pending') {
      const pending = countPendingCandidates(db);
      console.log(
        `\n${pending} pending. Promote: robin beliefs promote <id>  Reject: robin beliefs reject <id>`,
      );
    }
    /* biome-ignore-end lint/suspicious/noConsole: CLI output */
  } finally {
    closeDb(db);
  }
}

/** Why the CLI refuses a held row when it cannot show it is the operator's terminal. */
const HELD_CLI_REFUSAL =
  'it is held for operator review: a held item can only be accepted or rejected from an interactive terminal or the dashboard';

type CliResult = { exitCode: number; lines: string[] };

/** Why the CLI refuses any promotion it cannot show comes from the operator. */
const PROMOTE_CLI_REFUSAL =
  'promoting is operator-only: it can only be done from an interactive terminal or the dashboard';

/**
 * Promote one candidate as `origin` (the CLI passes `resolveCliOrigin()`: `local`
 * only from an interactive terminal). Like the MCP tool's `promote-operator-only`,
 * any non-local origin is refused before anything is read or written, held or
 * not. A blocked promotion is a failure: its reason is reported, exit non-zero.
 */
export function runPromote(
  db: RobinDb,
  llm: LLMDispatcher | null,
  id: number,
  origin: WriteOrigin,
  reason?: string,
): CliResult {
  if (origin !== 'local') {
    return { exitCode: 1, lines: [`Not promoted: candidate #${id} — ${PROMOTE_CLI_REFUSAL}.`] };
  }
  const r = resolveBeliefCandidate(db, llm, id, 'promote', reason, { origin });
  if (r.blockedReason) {
    return {
      exitCode: 1,
      lines: [`Not promoted: candidate #${r.candidateId} blocked (${r.blockedReason}).`],
    };
  }
  return {
    exitCode: 0,
    lines: [
      `Promoted candidate #${r.candidateId} → belief event ${r.promotedBeliefEventId ?? '(none)'}.`,
    ],
  };
}

/**
 * Reject one candidate as `origin`. A held row is refused unless `origin` is
 * `local`; nothing is written and the exit code is non-zero.
 */
export function runReject(
  db: RobinDb,
  llm: LLMDispatcher | null,
  id: number,
  origin: WriteOrigin,
  reason?: string,
): CliResult {
  const row = db.prepare(`SELECT hold FROM belief_candidates WHERE id = ?`).get(id) as
    | { hold: string | null }
    | undefined;
  if (row?.hold === 'operator' && origin !== 'local') {
    return { exitCode: 1, lines: [`Not rejected: candidate #${id} — ${HELD_CLI_REFUSAL}.`] };
  }
  const r = resolveBeliefCandidate(db, llm, id, 'reject', reason, { origin });
  return { exitCode: 0, lines: [`Rejected candidate #${r.candidateId}.`] };
}

/** Open the live DB, run one id-level command as the CLI's origin, print, return the exit code. */
function runIdCmd(
  run: (db: RobinDb, llm: LLMDispatcher | null, origin: WriteOrigin) => CliResult,
): number {
  const userData = resolveUserDataDir();
  const db: RobinDb = openDb(dbFilePath(userData));
  try {
    const r = run(db, buildLlm(userData, db), resolveCliOrigin());
    /* biome-ignore-start lint/suspicious/noConsole: CLI output */
    for (const l of r.lines) (r.exitCode === 0 ? console.log : console.error)(l);
    /* biome-ignore-end lint/suspicious/noConsole: CLI output */
    return r.exitCode;
  } finally {
    closeDb(db);
  }
}

/**
 * `robin beliefs promote <id> [--reason=...]` — promote a pending candidate into a belief.
 * Returns the exit code.
 */
export function runBeliefsPromote(id: number, opts: BeliefsCliOptions = {}): number {
  return runIdCmd((db, llm, origin) => runPromote(db, llm, id, origin, opts.reason));
}

/**
 * `robin beliefs reject <id> [--reason=...]` — reject a pending candidate (no truth-stream
 * write). Returns the exit code.
 */
export function runBeliefsReject(id: number, opts: BeliefsCliOptions = {}): number {
  return runIdCmd((db, llm, origin) => runReject(db, llm, id, origin, opts.reason));
}

/**
 * `robin beliefs canonicalize [--apply]` — collapse duplicate belief heads onto
 * canonical topics. Dry-run by default (prints the decision table); `--apply`
 * executes the merge, writing retraction events under non-canonical slugs and an
 * audit event per group decision.
 */
export function runBeliefsCanonicalizeCmd(opts: { apply?: boolean } = {}): void {
  const userData = resolveUserDataDir();
  const db: RobinDb = openDb(dbFilePath(userData));
  try {
    applyMigrations(db, allMigrations);
    const llm = buildLlm(userData, db);
    const result: CanonicalizeResult = canonicalizeBeliefHeads(db, llm, { apply: opts.apply });
    /* biome-ignore-start lint/suspicious/noConsole: CLI output */
    if (result.decisions.length === 0) {
      console.log('No duplicate belief-head groups found — nothing to canonicalize.');
    } else {
      const mode = opts.apply ? 'Applied' : 'Dry-run';
      console.log(
        `${mode}: ${result.groups} group(s), ${result.merged} merged, ${result.skipped} skipped-dissimilar\n`,
      );
      for (const d of result.decisions) {
        const arrow = d.decision === 'merged' ? '←' : '~ (dissimilar)';
        console.log(`  ${d.canonical} ${arrow} [${d.topics.join(', ')}]`);
      }
      if (!opts.apply && result.merged > 0) {
        console.log(`\nRun with --apply to execute the merge.`);
      }
    }
    /* biome-ignore-end lint/suspicious/noConsole: CLI output */
  } finally {
    closeDb(db);
  }
}

/**
 * `robin beliefs hygiene [--backlog]` — merge belief topics that track the same
 * fact (embedding + lexical nomination, LLM judge; see topic-hygiene.ts). Plain
 * runs one nightly-sized pass. `--backlog` sweeps every head in windows, judging
 * until each window stops yielding — for clearing a large backlog once. Merges
 * are reversible retracted pointer-heads.
 */
export async function runBeliefsHygieneCmd(opts: { backlog?: boolean } = {}): Promise<void> {
  const userData = resolveUserDataDir();
  const db: RobinDb = openDb(dbFilePath(userData));
  const total = { judged: 0, merged: 0, distinct: 0 };
  const add = (r: Awaited<ReturnType<typeof runTopicHygiene>>) => {
    total.judged += r.pairsJudged;
    total.merged += r.merged;
    total.distinct += r.markedDistinct;
  };
  try {
    applyMigrations(db, allMigrations);
    const llm = buildLlm(userData, db);
    if (!llm) throw new Error('beliefs hygiene needs an LLM (models.yaml reasoning role)');
    /* biome-ignore-start lint/suspicious/noConsole: CLI output */
    if (!opts.backlog) {
      const r = await runTopicHygiene(db, llm);
      add(r);
    } else {
      const WINDOW = 400;
      const heads = topicCount(db);
      for (let offset = 0; offset < heads; offset += WINDOW) {
        for (let round = 0; round < 25; round++) {
          const r = await runTopicHygiene(db, llm, {
            embedProbes: WINDOW,
            probeOffset: offset,
            maxPairs: 30,
            maxMerges: 30,
          });
          add(r);
          if (r.pairsJudged === 0 || r.merged + r.markedDistinct === 0) break;
        }
        console.log(
          `  window ${offset}-${Math.min(offset + WINDOW, heads)}/${heads}: judged ${total.judged}, merged ${total.merged}, distinct ${total.distinct}`,
        );
      }
    }
    console.log(
      `Topic hygiene: judged ${total.judged} pairs — merged ${total.merged}, kept ${total.distinct} as distinct.`,
    );
    /* biome-ignore-end lint/suspicious/noConsole: CLI output */
  } finally {
    closeDb(db);
  }
}

/**
 * `robin beliefs reconcile [--apply] [--include-expired] [--limit=N]` — LLM-judge
 * the conflicted belief-candidate backlog against current heads (same / refines /
 * contradicts / unrelated; see belief-reconcile.ts). Dry-run by default: prints
 * each decision. `--apply` writes them — same → merged, refines → promoted as the
 * new head, contradicts → tagged for the brief. `--include-expired` also re-judges
 * conflicts rejected by stale-conflict expiry in the last 120 days, reopening only
 * the same/refines ones.
 */
export async function runBeliefsReconcileCmd(
  opts: { apply?: boolean; includeExpired?: boolean; limit?: number } = {},
): Promise<void> {
  const userData = resolveUserDataDir();
  const db: RobinDb = openDb(dbFilePath(userData));
  try {
    applyMigrations(db, allMigrations);
    const llm = buildLlm(userData, db);
    if (!llm) throw new Error('beliefs reconcile needs an LLM (models.yaml classify role)');
    const r = await reconcileConflicts(db, llm, {
      apply: opts.apply,
      includeExpired: opts.includeExpired,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
    /* biome-ignore-start lint/suspicious/noConsole: CLI output */
    const clip = (s: string) => (s.length > 140 ? `${s.slice(0, 140)}…` : s);
    for (const d of r.decisions) {
      console.log(
        `  #${d.id} [${d.topic}] (${d.from}) ${d.verdict ?? '—'} → ${d.outcome}\n      head: ${clip(d.headClaim)}\n      cand: ${clip(d.claim)}`,
      );
    }
    const summary = Object.entries(r.counts)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ');
    console.log(
      `\n${opts.apply ? 'Applied' : 'Dry-run'}: ${r.considered} considered, ${r.judged} judged — ${summary || 'nothing to do'}`,
    );
    if (!opts.apply && r.judged > 0) console.log('Run with --apply to write these decisions.');
    /* biome-ignore-end lint/suspicious/noConsole: CLI output */
  } finally {
    closeDb(db);
  }
}

function topicCount(db: RobinDb): number {
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT json_extract(payload,'$.topic')) AS n FROM events WHERE kind = 'belief.update'`,
    )
    .get() as { n: number };
  return row.n;
}

export interface TriageOptions {
  olderThanDays: number;
  provenance?: ProvenanceClass;
  held?: boolean;
  reject: boolean;
  apply?: boolean;
}

const TRIAGE_USAGE =
  'usage: robin beliefs triage --older-than <days> [--provenance <class>] [--held] --reject [--apply]';

/**
 * Bulk-reject old pending candidates. Dry run unless `apply`: prints the count and
 * the first 10 rows, writes nothing. Reject-only; there is no bulk promote here.
 * Held rows are touched only when `origin` is `local` (the CLI passes
 * `resolveCliOrigin()`); any other origin skips them, says how many and why, and
 * still processes the unheld rows.
 */
export function runTriage(
  db: RobinDb,
  llm: LLMDispatcher | null,
  opts: TriageOptions,
  origin: WriteOrigin,
): CliResult {
  if (!opts.reject || !Number.isInteger(opts.olderThanDays) || opts.olderThanDays < 1) {
    return { exitCode: 2, lines: [TRIAGE_USAGE] };
  }
  const selected = selectTriageCandidates(db, {
    olderThanDays: opts.olderThanDays,
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
    ...(opts.held !== undefined ? { held: opts.held } : {}),
  });
  const rows = origin === 'local' ? selected : selected.filter((c) => c.hold !== 'operator');
  const skipped = selected.length - rows.length;
  const lines = [`${selected.length} candidates older than ${opts.olderThanDays} days selected.`];
  if (skipped > 0) {
    lines.push(`Skipping ${skipped} held — ${HELD_CLI_REFUSAL}.`);
  }
  for (const c of rows.slice(0, 10)) {
    lines.push(`  #${c.id}  [${c.topic}]  age=${ageOf(c.createdAt)}  ${c.claim}`);
  }
  if (rows.length > 10) lines.push(`  … and ${rows.length - 10} more`);
  if (!opts.apply) {
    if (rows.length > 0) lines.push('Dry run. Re-run with --apply to reject these.');
    return { exitCode: 0, lines };
  }
  const results = resolveBeliefCandidates(
    db,
    llm,
    rows.map((r) => r.id),
    'reject',
    { origin },
  );
  const failed = results.filter((r) => 'error' in r).length;
  lines.push(`Rejected ${results.length - failed}, failed ${failed}.`);
  return { exitCode: failed > 0 ? 1 : 0, lines };
}

const PROVENANCE_CLASSES = Object.keys(PROMOTION_THRESHOLD) as ProvenanceClass[];

/**
 * Strictly parse the args after `beliefs triage`. Accepts `--flag value` and
 * `--flag=value`. Anything unexpected (empty, non-numeric or zero `--older-than`,
 * unknown `--provenance`, unknown flag, stray word) is an error: a filter that is
 * silently dropped would widen the selection.
 */
export function parseTriageArgs(
  args: string[],
): { ok: true; opts: TriageOptions } | { ok: false; error: string } {
  let olderThan: string | undefined;
  let provenance: string | undefined;
  let held = false;
  let reject = false;
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    const eq = a.indexOf('=');
    const name = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    if (name === '--older-than' || name === '--provenance') {
      let value: string | undefined;
      if (eq > 0) value = a.slice(eq + 1);
      else {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          value = next;
          i++;
        }
      }
      if (value === undefined) return { ok: false, error: `${name} needs a value` };
      if (name === '--older-than') olderThan = value;
      else provenance = value;
    } else if (a === '--held') held = true;
    else if (a === '--reject') reject = true;
    else if (a === '--apply') apply = true;
    else return { ok: false, error: `unexpected argument: ${a}` };
  }
  if (olderThan === undefined || !/^\d+$/.test(olderThan) || Number(olderThan) < 1) {
    return { ok: false, error: '--older-than must be a whole number of days, at least 1' };
  }
  if (provenance !== undefined && !PROVENANCE_CLASSES.includes(provenance as ProvenanceClass)) {
    return { ok: false, error: `--provenance must be one of: ${PROVENANCE_CLASSES.join(', ')}` };
  }
  if (!reject) return { ok: false, error: '--reject is required (triage only rejects)' };
  return {
    ok: true,
    opts: {
      olderThanDays: Number(olderThan),
      ...(provenance !== undefined ? { provenance: provenance as ProvenanceClass } : {}),
      ...(held ? { held: true } : {}),
      reject,
      apply,
    },
  };
}

/** Parse then run; a parse failure prints the error and usage, exits 2, writes nothing. */
export function runTriageArgs(
  db: RobinDb,
  llm: LLMDispatcher | null,
  args: string[],
  origin: WriteOrigin,
): CliResult {
  const parsed = parseTriageArgs(args);
  if (!parsed.ok) return { exitCode: 2, lines: [parsed.error, TRIAGE_USAGE] };
  return runTriage(db, llm, parsed.opts, origin);
}

/** `robin beliefs triage ...` — see {@link runTriageArgs}. Returns the exit code. */
export function runBeliefsTriageCmd(args: string[]): number {
  const userData = resolveUserDataDir();
  const db: RobinDb = openDb(dbFilePath(userData));
  try {
    applyMigrations(db, allMigrations);
    // Reject never uses an LLM, so none is built.
    const r = runTriageArgs(db, null, args, resolveCliOrigin());
    /* biome-ignore-start lint/suspicious/noConsole: CLI output */
    for (const l of r.lines) (r.exitCode === 2 ? console.error : console.log)(l);
    /* biome-ignore-end lint/suspicious/noConsole: CLI output */
    return r.exitCode;
  } finally {
    closeDb(db);
  }
}
