import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, type RobinDb } from '../../memory/db.ts';
import {
  compactRegistry,
  describeRegistry,
  loadUserMetricsFromDir,
  METRIC_REGISTRY,
  resetUserMetricsForTests,
} from './readers.ts';
import { readSpec } from './resolve-spec.ts';
import { type PredictionSpec, specAtEndMs, validateSpec } from './spec.ts';
import { addEvent, addReadiness, freshDb, setupTestMetrics } from './test-helpers.ts';

setupTestMetrics();

/** Validate + read a spec at its `at`; null = no trustworthy reading. */
function read(db: RobinDb, spec: Omit<PredictionSpec, 'op' | 'threshold'>): number | null {
  const v = validateSpec({ op: '>=', threshold: 0, ...spec });
  assert.ok(v.ok, v.ok ? '' : v.error);
  return readSpec(db, v.spec, v.metric, specAtEndMs(v.spec.at) as number)?.value ?? null;
}

test('series reader: latest finalized reading as of `at`; provisional + later days ignored', () => {
  const db = freshDb();
  addReadiness(db, '2026-10-04', 41);
  addReadiness(db, '2026-10-05', 55);
  addReadiness(db, '2026-10-06', 99, { provisional: true, external_id: 'fitness:readiness:p' });
  addReadiness(db, '2026-10-07', 70); // after `at`
  assert.equal(read(db, { source: 'fitness', metric: 'readiness', at: '2026-10-06' }), 55);
  closeDb(db);
});

test('series reader: re-synced rows dedupe by external_id (latest ingest wins)', () => {
  const db = freshDb();
  addReadiness(db, '2026-10-05', 30);
  addReadiness(db, '2026-10-05', 62); // same external_id, re-scored
  assert.equal(read(db, { source: 'fitness', metric: 'readiness', at: '2026-10-05' }), 62);
  closeDb(db);
});

test('series reader: stale stream → null (a dead stream never resolves a prediction)', () => {
  const db = freshDb();
  addReadiness(db, '2026-09-20', 60);
  assert.equal(read(db, { source: 'fitness', metric: 'readiness', at: '2026-10-06' }), null);
  closeDb(db);
});

test('series reader: windowed aggregates over window_days ending at `at`', () => {
  const db = freshDb();
  for (const [d, v] of [
    ['2026-09-28', 90], // outside a 7d window ending 10-06
    ['2026-09-30', 40],
    ['2026-10-02', 50],
    ['2026-10-06', 60],
  ] as const) {
    addReadiness(db, d, v);
  }
  const base = { source: 'fitness', metric: 'readiness', at: '2026-10-06', window_days: 7 };
  assert.equal(read(db, { ...base, agg: 'mean' }), 50);
  assert.equal(read(db, { ...base, agg: 'max' }), 60);
  assert.equal(read(db, { ...base, agg: 'min' }), 40);
  closeDb(db);
});

test('window reader: sessions counts by activity in the window; needs a live stream', () => {
  const db = freshDb();
  const spec = {
    source: 'fitness',
    metric: 'sessions',
    key: 'cycling',
    at: '2026-10-06',
    window_days: 7,
  };
  assert.equal(read(db, spec), null, 'no stream at all → no reading');
  addReadiness(db, '2026-10-06', 50);
  const sess = (id: string, start: string, activity: string) =>
    addEvent(db, 'fitness.session', start, { external_id: `s:${id}`, start, activity });
  sess('a', '2026-10-01T22:00:00.000Z', 'cycling');
  sess('b', '2026-10-03T22:00:00.000Z', 'walking');
  sess('c', '2026-09-20T22:00:00.000Z', 'cycling'); // outside the window
  assert.equal(read(db, spec), 1);
  assert.equal(read(db, { ...spec, key: undefined }), 2);
  closeDb(db);
});

test('finance: quote_price and quote_change_pct read the symbol tick', () => {
  const db = freshDb();
  addEvent(db, 'integration.finance_quote.tick', '2026-10-05T14:00:00.000Z', {
    symbol: 'ACME',
    price: 12.5,
    change_pct: 1.6,
  });
  const at = '2026-10-05';
  assert.equal(read(db, { source: 'finance', metric: 'quote_price', key: 'acme', at }), 12.5);
  assert.equal(read(db, { source: 'finance', metric: 'quote_change_pct', key: 'ACME', at }), 1.6);
  assert.equal(read(db, { source: 'finance', metric: 'quote_price', key: 'QQQ', at }), null);
  closeDb(db);
});

test('linear: state as of `at` from change events; later changes unseen; unknown issue → null', () => {
  const db = freshDb();
  const issue = (id: string, state: string, type: string, updatedAt: string) =>
    addEvent(db, 'integration.linear.issue', updatedAt, {
      identifier: id,
      state,
      state_type: type,
      team: 'ENG',
      updatedAt,
    });
  issue('ENG-12', 'Backlog', 'backlog', '2026-06-01T00:00:00.000Z');
  issue('ENG-12', 'Done', 'completed', '2026-06-20T00:00:00.000Z');
  issue('ENG-13', 'In Progress', 'started', '2026-06-02T00:00:00.000Z');
  const at = '2026-06-19';
  assert.equal(read(db, { source: 'linear', metric: 'issue_in_backlog', key: 'eng-12', at }), 1);
  assert.equal(
    read(db, { source: 'linear', metric: 'issue_open', key: 'ENG-12', at: '2026-06-20' }),
    0,
  );
  assert.equal(read(db, { source: 'linear', metric: 'open_issues', at }), 2);
  assert.equal(read(db, { source: 'linear', metric: 'state_count', key: 'in progress', at }), 1);
  assert.equal(read(db, { source: 'linear', metric: 'issue_open', key: 'ENG-99', at }), null);
  closeDb(db);
});

test('registry: catalog renders every metric; compact form flags keys/windows/states', () => {
  const full = describeRegistry();
  const compact = compactRegistry();
  for (const [source, metrics] of Object.entries(METRIC_REGISTRY)) {
    for (const name of Object.keys(metrics)) assert.ok(full.includes(`${source}.${name}`));
  }
  assert.match(compact, /quote_price\(key\)/);
  assert.match(compact, /sessions~/);
  assert.match(compact, /issue_open\(key\)@/);
});

test('loadUserMetricsFromDir merges extension readers without clobbering built-in finance metrics', () => {
  const extDir = mkdtempSync(join(tmpdir(), 'robin-pred-ext-'));
  mkdirSync(join(extDir, 'extensions', 'predictions'), { recursive: true });
  writeFileSync(
    join(extDir, 'extensions', 'predictions', 'readers.js'),
    `export const USER_METRIC_SOURCES = {
      finance: {
        custom_cash: {
          kind: 'series',
          description: 'custom cash',
          maxStaleDays: 3,
          points: () => [],
        },
      },
      garden: {
        yield_kg: {
          kind: 'series',
          description: 'tomato yield',
          maxStaleDays: 7,
          points: () => [],
        },
      },
    };\n`,
  );
  try {
    resetUserMetricsForTests(true);
    loadUserMetricsFromDir(extDir);
    assert.ok(METRIC_REGISTRY.finance.quote_price, 'built-in finance metric preserved');
    assert.ok(METRIC_REGISTRY.finance.custom_cash, 'user finance metric merged');
    assert.ok(METRIC_REGISTRY.garden.yield_kg, 'new user source registered');
  } finally {
    setupTestMetrics();
  }
});
