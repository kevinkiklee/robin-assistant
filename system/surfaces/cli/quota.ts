import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveUserDataDir } from '../../lib/paths.ts';
import {
  type QuotaBucket,
  type QuotaProvider,
  readAgy,
  readClaude,
  runningProcesses,
} from '../../lib/quota/read.ts';

/**
 * `robin quota` — measure how much subscription quota one task costs in
 * Claude Code and in agy. `begin`, run the task by hand in one CLI, `end`;
 * then the same task in the other CLI. Deltas are percentage points of each
 * vendor's window; `--claude-usd` / `--agy-usd` (monthly plan price) turn
 * weekly deltas into dollars so two plans compare on one scale.
 */

export interface Snapshot {
  atMs: number;
  buckets: QuotaBucket[];
  errors: Array<{ provider: QuotaProvider; message: string }>;
  procs: Record<QuotaProvider, number>;
}

export interface Delta {
  provider: QuotaProvider;
  group: string;
  window: string;
  beforePct: number;
  afterPct: number;
  deltaPct: number;
  stepPct: number;
  /** The window rolled over mid-test, so the delta is not the task's cost. */
  reset: boolean;
}

export interface TestRecord {
  label: string;
  startedAtMs: number;
  endedAtMs: number;
  deltas: Delta[];
  procs: { before: Record<QuotaProvider, number>; after: Record<QuotaProvider, number> };
  errors: Snapshot['errors'];
}

export type PlanPrices = Partial<Record<QuotaProvider, number>>;

const key = (b: { provider: string; group: string; window: string }) =>
  `${b.provider}|${b.group}|${b.window}`;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The window rolled: usage fell, or both reset markers are timestamps an hour
 * or more apart. Claude's markers are display text that drifts while the
 * window stays put ("Nov 29 at 12am" → "Nov 28 at 11:59pm"), so for them
 * only a drop counts.
 */
function rolled(b: QuotaBucket, a: QuotaBucket, deltaPct: number): boolean {
  if (deltaPct < 0) return true;
  const tb = Date.parse(b.resets ?? '');
  const ta = Date.parse(a.resets ?? '');
  return Number.isFinite(tb) && Number.isFinite(ta) && Math.abs(ta - tb) >= 3_600_000;
}

export function diffSnapshots(before: Snapshot, after: Snapshot): Delta[] {
  const prior = new Map(before.buckets.map((b) => [key(b), b]));
  const out: Delta[] = [];
  for (const a of after.buckets) {
    const b = prior.get(key(a));
    if (!b) continue;
    const deltaPct = round2(a.usedPct - b.usedPct);
    out.push({
      provider: a.provider,
      group: a.group,
      window: a.window,
      beforePct: b.usedPct,
      afterPct: a.usedPct,
      deltaPct,
      stepPct: a.stepPct,
      reset: rolled(b, a, deltaPct),
    });
  }
  return out;
}

/** Weekly share × monthly plan price, as a week's slice of it. */
export function weeklyUsd(d: Delta, prices: PlanPrices): number | undefined {
  const monthly = prices[d.provider];
  if (monthly === undefined || d.window !== 'weekly' || d.reset) return undefined;
  return (d.deltaPct / 100) * monthly * (12 / 52);
}

function pct(n: number, step: number): string {
  return step >= 1 ? `${Math.round(n)}%` : `${n.toFixed(2)}%`;
}

function table(rows: string[][]): string {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows
    .map((r) =>
      r
        .map((c, i) => c.padEnd(widths[i]))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

function duration(ms: number): string {
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m ${String(s).padStart(2, '0')}s`;
}

export function renderSnapshot(s: Snapshot): string {
  const rows = [['provider', 'group', 'window', 'used', 'resets']];
  for (const b of s.buckets) {
    rows.push([b.provider, b.group, b.window, pct(b.usedPct, b.stepPct), b.resets ?? '—']);
  }
  const lines = s.buckets.length ? [table(rows)] : ['No quota readings.'];
  for (const e of s.errors) lines.push(`${e.provider}: ${e.message}`);
  return lines.join('\n');
}

export function renderTest(t: TestRecord, prices: PlanPrices): string {
  const head = `Quota test "${t.label}" — ${duration(t.endedAtMs - t.startedAtMs)}`;
  const anyUsd = t.deltas.some((d) => weeklyUsd(d, prices) !== undefined);
  const rows = [
    ['provider', 'group', 'window', 'before', 'after', 'used', ...(anyUsd ? ['≈ $'] : [])],
  ];
  for (const d of t.deltas) {
    const used = d.reset
      ? 'reset mid-test'
      : `+${d.stepPct >= 1 ? d.deltaPct : d.deltaPct.toFixed(2)} pp${d.stepPct >= 1 ? ' (±1)' : ''}`;
    const usd = weeklyUsd(d, prices);
    rows.push([
      d.provider,
      d.group,
      d.window,
      pct(d.beforePct, d.stepPct),
      pct(d.afterPct, d.stepPct),
      used,
      ...(anyUsd ? [usd === undefined ? '' : `$${usd.toFixed(2)}`] : []),
    ]);
  }
  const lines = [head, t.deltas.length ? table(rows) : 'No buckets matched between readings.'];
  for (const e of t.errors) lines.push(`${e.provider}: ${e.message}`);
  const busy = (['claude', 'agy'] as const)
    .map((p) => `${p} ×${Math.max(t.procs.before[p], t.procs.after[p])}`)
    .join(', ');
  lines.push(`Processes running: ${busy}. Meters are account-wide: anything else running counts.`);
  if (t.deltas.some((d) => d.provider === 'claude' && !d.reset && d.deltaPct === 0)) {
    lines.push('Claude shows whole percents: a 0 means under 1 pp. Use a bigger task to see it.');
  }
  return lines.join('\n');
}

export function renderLog(records: TestRecord[], prices: PlanPrices): string {
  if (records.length === 0) return 'No quota tests yet. Run: robin quota begin <label>';
  const rows = [['ended', 'label', 'time', 'provider', 'window', 'used', '≈ $']];
  for (const t of records) {
    const ended = new Date(t.endedAtMs).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    for (const d of t.deltas.filter((x) => x.deltaPct !== 0 || x.reset)) {
      const usd = weeklyUsd(d, prices);
      rows.push([
        ended,
        t.label,
        duration(t.endedAtMs - t.startedAtMs),
        `${d.provider} ${d.group}`,
        d.window,
        d.reset ? 'reset' : `+${d.deltaPct} pp`,
        usd === undefined ? '' : `$${usd.toFixed(2)}`,
      ]);
    }
  }
  return rows.length > 1 ? table(rows) : 'No test moved a meter yet.';
}

export async function takeSnapshot(env: Record<string, string | undefined>): Promise<Snapshot> {
  const [claude, agy, procs] = await Promise.all([
    readClaude(env),
    readAgy(env),
    runningProcesses(),
  ]);
  const errors: Snapshot['errors'] = [];
  for (const r of [claude, agy])
    if (r.error) errors.push({ provider: r.provider, message: r.error });
  return { atMs: Date.now(), buckets: [...claude.buckets, ...agy.buckets], errors, procs };
}

function paths(userData: string) {
  const dir = join(userData, 'state', 'runtime');
  return { dir, pending: join(dir, 'quota-test.json'), log: join(dir, 'quota-tests.jsonl') };
}

function readPending(file: string): Record<string, Snapshot> {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function readLog(file: string): TestRecord[] {
  if (!existsSync(file)) return [];
  const out: TestRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as TestRecord);
    } catch {
      // skip a torn line
    }
  }
  return out;
}

export function parseArgs(args: string[]): {
  sub: string;
  label: string;
  prices: PlanPrices;
  limit: number;
  json: boolean;
  bad?: string;
} {
  const prices: PlanPrices = {};
  let limit = 20;
  let json = false;
  const pos: string[] = [];
  for (const a of args) {
    const m = /^--(claude-usd|agy-usd|limit)=(.+)$/.exec(a);
    if (m) {
      const n = Number(m[2]);
      if (!Number.isFinite(n) || n <= 0) return { sub: '', label: '', prices, limit, json, bad: a };
      if (m[1] === 'limit') limit = Math.floor(n);
      else prices[m[1] === 'claude-usd' ? 'claude' : 'agy'] = n;
    } else if (a === '--json') json = true;
    else if (a.startsWith('--')) return { sub: '', label: '', prices, limit, json, bad: a };
    else pos.push(a);
  }
  return { sub: pos[0] ?? '', label: pos[1] ?? 'test', prices, limit, json };
}

const USAGE = `usage: robin quota                     current Claude Code + agy quota
       robin quota begin [label]       snapshot before a task
       robin quota end [label]         snapshot after; print and log the change
       robin quota log [--limit=N]     past tests
options: --claude-usd=N --agy-usd=N    monthly plan price → weekly $ per task
         --json`;

export async function runQuotaCommand(args: string[]): Promise<void> {
  const o = parseArgs(args);
  if (o.bad || !['', 'begin', 'end', 'log'].includes(o.sub)) {
    console.error(o.bad ? `unknown option ${o.bad}\n${USAGE}` : USAGE);
    process.exitCode = 2;
    return;
  }
  const p = paths(resolveUserDataDir());

  if (o.sub === 'log') {
    const recs = readLog(p.log).slice(-o.limit);
    console.log(o.json ? JSON.stringify(recs, null, 2) : renderLog(recs, o.prices));
    return;
  }

  const snap = await takeSnapshot(process.env);
  if (o.sub === '') {
    console.log(o.json ? JSON.stringify(snap, null, 2) : renderSnapshot(snap));
    if (snap.buckets.length === 0) process.exitCode = 1;
    return;
  }

  mkdirSync(p.dir, { recursive: true });
  const pending = readPending(p.pending);

  if (o.sub === 'begin') {
    if (snap.buckets.length === 0) {
      console.error(renderSnapshot(snap));
      process.exitCode = 1;
      return;
    }
    const replaced = pending[o.label] !== undefined;
    pending[o.label] = snap;
    writeFileSync(p.pending, `${JSON.stringify(pending, null, 2)}\n`);
    console.log(renderSnapshot(snap));
    console.log(
      `\n${replaced ? 'Restarted' : 'Started'} "${o.label}". Run the task, then: robin quota end ${o.label}`,
    );
    return;
  }

  const before = pending[o.label];
  if (!before) {
    const open = Object.keys(pending);
    console.error(
      `No open test "${o.label}".${open.length ? ` Open: ${open.join(', ')}` : ' Run: robin quota begin <label>'}`,
    );
    process.exitCode = 1;
    return;
  }
  const rec: TestRecord = {
    label: o.label,
    startedAtMs: before.atMs,
    endedAtMs: snap.atMs,
    deltas: diffSnapshots(before, snap),
    procs: { before: before.procs, after: snap.procs },
    errors: [...before.errors, ...snap.errors],
  };
  appendFileSync(p.log, `${JSON.stringify(rec)}\n`);
  delete pending[o.label];
  writeFileSync(p.pending, `${JSON.stringify(pending, null, 2)}\n`);
  console.log(o.json ? JSON.stringify(rec, null, 2) : renderTest(rec, o.prices));
}
