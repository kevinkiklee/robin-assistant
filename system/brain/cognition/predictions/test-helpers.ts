import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type RobinDb } from '../../memory/db.ts';
import { allMigrations, applyMigrations } from '../../memory/migrations/index.ts';
import {
  DAY_MS,
  type MetricDef,
  registerMetricSource,
  resetUserMetricsForTests,
} from './readers.ts';

/** Test-only: a migrated temp DB. */
export function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-pred-spec-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

/** Test-only: insert a raw event row. */
export function addEvent(
  db: RobinDb,
  kind: string,
  ts: string,
  payload: Record<string, unknown>,
  source = kind.split('.')[0],
): void {
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload) VALUES (?, ?, ?, 'ok', ?)`,
  ).run(ts, kind, source, JSON.stringify(payload));
}

/**
 * Test-only: isolate the metric registry from operator extensions and register a
 * fictional `fitness` source (series + windowed metrics) for resolver/spec tests.
 */
export function setupTestMetrics(): void {
  resetUserMetricsForTests(true);
  const fitness: Record<string, MetricDef> = {
    readiness: {
      kind: 'series',
      description: 'daily readiness score per morning',
      maxStaleDays: 2,
      points: (db, q) => {
        const rows = db
          .prepare(`SELECT id, payload FROM events WHERE kind = 'fitness.readiness' ORDER BY id`)
          .all() as Array<{ id: number; payload: string }>;
        const byExt = new Map<string, { t: number; v: number }>();
        for (const r of rows) {
          const p = JSON.parse(r.payload) as Record<string, unknown>;
          if (p.provisional === true) continue;
          const t = Date.parse(String(p.created_at ?? ''));
          const v = typeof p.score === 'number' ? p.score : Number.NaN;
          if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
          byExt.set(String(p.external_id ?? r.id), { t, v });
        }
        return [...byExt.values()].filter((pt) => pt.t >= q.fromMs && pt.t <= q.toMs);
      },
    },
    sessions: {
      kind: 'window',
      description: 'count of fitness sessions started in the window',
      optionalKey: 'activity filter, e.g. "cycling"',
      maxStaleDays: 2,
      read: (db, q) => {
        const hbRow = db
          .prepare(
            `SELECT MAX(ts) AS t FROM events WHERE kind IN ('fitness.readiness', 'fitness.session')`,
          )
          .get() as { t: string | null };
        const hb = hbRow.t ? Date.parse(hbRow.t) : Number.NaN;
        if (!Number.isFinite(hb)) return null;
        const from = q.atEndMs - q.windowDays * DAY_MS;
        const want = q.key?.trim().toLowerCase();
        const rows = db
          .prepare(`SELECT payload FROM events WHERE kind = 'fitness.session'`)
          .all() as Array<{ payload: string }>;
        let n = 0;
        for (const r of rows) {
          const p = JSON.parse(r.payload) as Record<string, unknown>;
          const t = Date.parse(String(p.start ?? ''));
          if (!Number.isFinite(t) || t <= from || t > q.atEndMs) continue;
          if (want && String(p.activity ?? '').toLowerCase() !== want) continue;
          n += 1;
        }
        return { value: n, asOf: hb };
      },
    },
  };
  registerMetricSource('fitness', fitness);
}

/** Test-only: a finalized fictional readiness reading for the morning of `day`. */
export function addReadiness(
  db: RobinDb,
  day: string,
  score: number,
  extra: Record<string, unknown> = {},
): void {
  addEvent(db, 'fitness.readiness', `${day}T12:10:00.000Z`, {
    external_id: `fitness:readiness:${day}`,
    provisional: false,
    created_at: `${day}T12:00:00.000Z`,
    score,
    ...extra,
  });
}
