import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { resolveUserDataDir } from '../../../lib/paths.ts';
import type { RobinDb } from '../../memory/db.ts';

/**
 * Deterministic metric readers over Robin's own events table — the data the
 * prediction resolver checks a `spec` against (design
 * docs/design/2026-10-03-prediction-specs.md). Pure reads, no LLM, no I/O
 * beyond the db handle.
 *
 * Built-in sources cover core shipped integrations (`finance` market quotes and
 * `linear` issues). Operator-specific sources (wearables, ledgers, catalogs) live
 * in the gitignored `user-data/extensions/predictions/readers.{js,ts}` (exporting
 * `USER_METRIC_SOURCES: Record<string, Record<string, MetricDef>>`) and are loaded
 * lazily via {@link registerMetricSource}.
 *
 * Three metric shapes:
 *  - `series`: dated point values (a quote per tick, a balance per snapshot day).
 *    The resolver aggregates them (`value` = latest as of `at`, or mean/min/max/sum
 *    over `window_days`).
 *  - `window`: a quantity only defined over a window (events logged in N days).
 *    The reader computes it directly for `window_days` ending at `at`.
 *  - `state`: point-in-time state as of `at` (no window), e.g. Linear issue states.
 *
 * Every metric carries `maxStaleDays`: a reading whose freshest datum (series)
 * or stream heartbeat (window) is older than that before `at` returns null —
 * a dead stream must leave the prediction open, never resolve it on stale data.
 */

export const DAY_MS = 86_400_000;

export interface Point {
  /** Measurement time (epoch ms) — payload time, not ingest time, where one exists. */
  t: number;
  v: number;
}

export interface SeriesQuery {
  key?: string;
  /** Inclusive bounds (epoch ms) on the measurement time. */
  fromMs: number;
  toMs: number;
}

export interface WindowQuery {
  key?: string;
  /** Window end (epoch ms, inclusive). */
  atEndMs: number;
  windowDays: number;
}

export interface WindowReading {
  value: number;
  /** Stream heartbeat (epoch ms) — freshest event of the underlying stream. */
  asOf: number;
}

interface MetricBase {
  description: string;
  /** Required `key` (account, symbol, issue id, …) and what it means. */
  key?: string;
  /** Optional key (filters when present). */
  optionalKey?: string;
  maxStaleDays: number;
}

export interface SeriesMetric extends MetricBase {
  kind: 'series';
  points: (db: RobinDb, q: SeriesQuery) => Point[];
}

export interface WindowMetric extends MetricBase {
  kind: 'window';
  read: (db: RobinDb, q: WindowQuery) => WindowReading | null;
}

/** Point-in-time state as of `at` (no window): Linear issue states. */
export interface StateMetric extends MetricBase {
  kind: 'state';
  read: (db: RobinDb, q: Omit<WindowQuery, 'windowDays'>) => WindowReading | null;
}

export type MetricDef = SeriesMetric | WindowMetric | StateMetric;

// ---------------------------------------------------------------------------
// helpers

interface Row {
  id: number;
  ts: string;
  p: Record<string, unknown>;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function time(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/** Events of `kinds` ingested at or after `sinceMs`, oldest first. */
function rows(db: RobinDb, kinds: string[], sinceMs: number | null): Row[] {
  const ph = kinds.map(() => '?').join(',');
  const sql =
    sinceMs === null
      ? `SELECT id, ts, payload FROM events WHERE kind IN (${ph}) ORDER BY id`
      : `SELECT id, ts, payload FROM events WHERE kind IN (${ph}) AND ts >= ? ORDER BY id`;
  const args: unknown[] = sinceMs === null ? kinds : [...kinds, iso(sinceMs)];
  const out = db.prepare(sql).all(...args) as Array<{ id: number; ts: string; payload: string }>;
  return out.map((r) => {
    let p: Record<string, unknown> = {};
    try {
      p = JSON.parse(r.payload) as Record<string, unknown>;
    } catch {
      /* unparseable payload → empty */
    }
    return { id: r.id, ts: r.ts, p };
  });
}

const inRange = (t: number, q: SeriesQuery) => t >= q.fromMs && t <= q.toMs;

// ---------------------------------------------------------------------------
// finance (built-in: market quotes from integration.finance_quote.tick)

function quotePoints(db: RobinDb, q: SeriesQuery, field: 'price' | 'change_pct'): Point[] {
  const sym = (q.key ?? '').trim().toUpperCase();
  const out: Point[] = [];
  for (const r of rows(db, ['integration.finance_quote.tick'], q.fromMs)) {
    if (String(r.p.symbol ?? '').toUpperCase() !== sym) continue;
    const t = time(r.ts);
    const v = num(r.p[field]);
    if (t !== null && v !== null && inRange(t, q)) out.push({ t, v });
  }
  return out;
}

const FINANCE: Record<string, MetricDef> = {
  quote_price: {
    kind: 'series',
    description: 'market quote price per tick',
    key: 'ticker symbol, e.g. "SPY"',
    maxStaleDays: 4,
    points: (db, q) => quotePoints(db, q, 'price'),
  },
  quote_change_pct: {
    kind: 'series',
    description: 'daily % change per quote tick',
    key: 'ticker symbol',
    maxStaleDays: 4,
    points: (db, q) => quotePoints(db, q, 'change_pct'),
  },
};

// ---------------------------------------------------------------------------
// linear — events are emitted on change (one per updatedAt), so the latest event
// at or before `at` IS the state at `at`; no freshness bound applies.

const CLOSED_TYPES = new Set(['completed', 'canceled']);

function linearStates(db: RobinDb, atEndMs: number): Map<string, Record<string, unknown>> {
  const latest = new Map<string, { t: number; p: Record<string, unknown> }>();
  for (const r of rows(db, ['integration.linear.issue'], null)) {
    const id = typeof r.p.identifier === 'string' ? r.p.identifier.toUpperCase() : null;
    const t = time(r.p.updatedAt) ?? time(r.ts);
    if (!id || t === null || t > atEndMs) continue;
    const cur = latest.get(id);
    if (!cur || t >= cur.t) latest.set(id, { t, p: r.p });
  }
  return new Map([...latest].map(([k, v]) => [k, v.p]));
}

const linearState = (
  f: (states: Map<string, Record<string, unknown>>, key: string) => number | null,
): StateMetric['read'] => {
  return (db, q) => {
    const states = linearStates(db, q.atEndMs);
    const v = f(states, (q.key ?? '').trim());
    return v === null ? null : { value: v, asOf: q.atEndMs };
  };
};

const LINEAR: Record<string, MetricDef> = {
  issue_open: {
    kind: 'state',
    description: '1 if the issue is open (not completed/canceled) at `at`, else 0',
    key: 'issue identifier, e.g. "ENG-12"',
    maxStaleDays: Number.POSITIVE_INFINITY,
    read: linearState((s, key) => {
      const p = s.get(key.toUpperCase());
      return p ? (CLOSED_TYPES.has(String(p.state_type)) ? 0 : 1) : null;
    }),
  },
  issue_in_backlog: {
    kind: 'state',
    description: '1 if the issue is still in a backlog state at `at`, else 0',
    key: 'issue identifier, e.g. "ENG-12"',
    maxStaleDays: Number.POSITIVE_INFINITY,
    read: linearState((s, key) => {
      const p = s.get(key.toUpperCase());
      return p ? (String(p.state_type) === 'backlog' ? 1 : 0) : null;
    }),
  },
  open_issues: {
    kind: 'state',
    description: 'count of issues open (not completed/canceled) at `at`',
    optionalKey: 'team key filter, e.g. "ENG"',
    maxStaleDays: Number.POSITIVE_INFINITY,
    read: linearState((s, key) => {
      if (s.size === 0) return null;
      let n = 0;
      for (const p of s.values()) {
        if (key && String(p.team ?? '').toUpperCase() !== key.toUpperCase()) continue;
        if (!CLOSED_TYPES.has(String(p.state_type))) n += 1;
      }
      return n;
    }),
  },
  state_count: {
    kind: 'state',
    description: 'count of issues whose state name (or state type) matches `key` at `at`',
    key: 'state name or type, e.g. "Backlog", "In Progress", "completed"',
    maxStaleDays: Number.POSITIVE_INFINITY,
    read: linearState((s, key) => {
      if (s.size === 0) return null;
      const want = key.toLowerCase();
      let n = 0;
      for (const p of s.values()) {
        if (String(p.state ?? '').toLowerCase() === want || String(p.state_type ?? '') === want)
          n += 1;
      }
      return n;
    }),
  },
};

const BUILTIN_METRICS: Record<string, Record<string, MetricDef>> = {
  finance: FINANCE,
  linear: LINEAR,
};

/** source → metric → reader. Populated with built-ins plus registered/loaded user sources. */
export const METRIC_REGISTRY: Record<string, Record<string, MetricDef>> = {
  finance: { ...FINANCE },
  linear: { ...LINEAR },
};

let userMetricsLoaded = false;

/** Register (or merge into) a metric source so it becomes spec-able everywhere. */
export function registerMetricSource(source: string, metrics: Record<string, MetricDef>): void {
  const key = source.trim();
  if (!key) return;
  METRIC_REGISTRY[key] = { ...(METRIC_REGISTRY[key] ?? {}), ...metrics };
}

/**
 * Load optional operator metric readers from `<userDataDir>/extensions/predictions/readers.{js,ts}`
 * (`export const USER_METRIC_SOURCES: Record<string, Record<string, MetricDef>>`).
 */
export function loadUserMetricsFromDir(userDataDir: string): void {
  const candidates = [
    join(userDataDir, 'extensions', 'predictions', 'readers.js'),
    join(userDataDir, 'extensions', 'predictions', 'readers.ts'),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) return;
  try {
    const req = createRequire(import.meta.url);
    const mod = req(file) as { USER_METRIC_SOURCES?: unknown; default?: unknown };
    const sources =
      mod.USER_METRIC_SOURCES && typeof mod.USER_METRIC_SOURCES === 'object'
        ? (mod.USER_METRIC_SOURCES as Record<string, unknown>)
        : mod.default && typeof mod.default === 'object'
          ? (mod.default as Record<string, unknown>)
          : null;
    if (!sources) return;
    for (const [source, metrics] of Object.entries(sources)) {
      if (metrics && typeof metrics === 'object' && !Array.isArray(metrics)) {
        registerMetricSource(source, metrics as Record<string, MetricDef>);
      }
    }
  } catch {
    // Broken user extension must never prevent built-in readers from working.
  }
}

function ensureUserMetricsLoaded(): void {
  if (userMetricsLoaded) return;
  userMetricsLoaded = true;
  let dir: string;
  try {
    dir = resolveUserDataDir();
  } catch (err) {
    if ((err as Error)?.name === 'LabIsolationError') throw err;
    return;
  }
  loadUserMetricsFromDir(dir);
}

/**
 * Tests only. Reset the registry to built-in sources only. By default disables automatic
 * loading of `user-data/extensions/predictions/readers.*` so public tests stay isolated
 * from operator extensions; pass `false` to re-enable lazy disk loading.
 */
export function resetUserMetricsForTests(skipAutoLoad = true): void {
  for (const key of Object.keys(METRIC_REGISTRY)) {
    delete METRIC_REGISTRY[key];
  }
  for (const [source, metrics] of Object.entries(BUILTIN_METRICS)) {
    METRIC_REGISTRY[source] = { ...metrics };
  }
  userMetricsLoaded = skipAutoLoad;
}

export function getMetric(source: string, metric: string): MetricDef | null {
  ensureUserMetricsLoaded();
  return METRIC_REGISTRY[source]?.[metric] ?? null;
}

/**
 * One-line-per-source catalog for tool descriptions (token-cheap):
 * `finance: quote_price(key), … | linear: issue_open(key)@, …`.
 * `(key)` = key required, `~` = windowed (window_days required), `@` = point-in-time state.
 */
export function compactRegistry(): string {
  ensureUserMetricsLoaded();
  return Object.entries(METRIC_REGISTRY)
    .map(
      ([source, metrics]) =>
        `${source}: ${Object.entries(metrics)
          .map(
            ([n, m]) =>
              `${n}${m.key ? '(key)' : ''}${m.kind === 'window' ? '~' : m.kind === 'state' ? '@' : ''}`,
          )
          .join(', ')}`,
    )
    .join(' | ');
}

/** Full catalog for prompts/docs: `source.metric [key: …] (shape) — description`. */
export function describeRegistry(): string {
  ensureUserMetricsLoaded();
  const lines: string[] = [];
  for (const [source, metrics] of Object.entries(METRIC_REGISTRY)) {
    for (const [name, m] of Object.entries(metrics)) {
      const key = m.key
        ? ` [key REQUIRED: ${m.key}]`
        : m.optionalKey
          ? ` [key optional: ${m.optionalKey}]`
          : '';
      const shape =
        m.kind === 'window'
          ? ' (windowed: window_days REQUIRED, no agg)'
          : m.kind === 'state'
            ? ' (state at `at`: no agg, no window_days)'
            : ' (series: agg value|mean|min|max|sum; non-value agg needs window_days)';
      lines.push(`- ${source}.${name}${key}${shape} — ${m.description}`);
    }
  }
  return lines.join('\n');
}
