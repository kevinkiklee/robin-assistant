import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { QuotaBucket } from '../../lib/quota/read.ts';
import {
  diffSnapshots,
  parseArgs,
  renderLog,
  renderTest,
  type Snapshot,
  weeklyUsd,
} from './quota.ts';

const T0 = Date.UTC(2026, 11, 4, 9);

function snap(atMs: number, buckets: QuotaBucket[]): Snapshot {
  return { atMs, buckets, errors: [], procs: { claude: 1, agy: 1 } };
}

const cw = (usedPct: number, resets = 'Dec 6 at 12am'): QuotaBucket => ({
  provider: 'claude',
  group: 'all models',
  window: 'weekly',
  usedPct,
  resets,
  stepPct: 1,
});
const g5 = (usedPct: number, resets = '2026-12-04T13:00:00Z'): QuotaBucket => ({
  provider: 'agy',
  group: 'Gemini Models',
  window: '5h',
  usedPct,
  resets,
  stepPct: 0.01,
});

test('diffSnapshots: matched buckets give deltas; new buckets are skipped', () => {
  const fable = { ...cw(2), group: 'Fable' };
  const d = diffSnapshots(
    snap(T0, [cw(40), g5(10.5)]),
    snap(T0 + 600_000, [cw(43), g5(22.75), fable]),
  );
  assert.equal(d.length, 2);
  assert.equal(d[0].deltaPct, 3);
  assert.equal(d[1].deltaPct, 12.25);
  assert.equal(d[0].reset, false);
});

test('diffSnapshots: Claude reset text drift is not a reset; an agy timestamp jump is', () => {
  const [c] = diffSnapshots(
    snap(T0, [cw(40, 'Dec 6 at 12am')]),
    snap(T0 + 1, [cw(41, 'Dec 5 at 11:59pm')]),
  );
  assert.equal(c.reset, false);
  const [g] = diffSnapshots(snap(T0, [g5(10)]), snap(T0 + 1, [g5(12, '2026-12-04T18:00:00Z')]));
  assert.equal(g.reset, true);
  const [s] = diffSnapshots(snap(T0, [g5(10)]), snap(T0 + 1, [g5(12, '2026-12-04T13:00:01Z')]));
  assert.equal(s.reset, false);
});

test('diffSnapshots: a changed reset marker or a drop flags reset', () => {
  const [a] = diffSnapshots(snap(T0, [g5(80)]), snap(T0 + 1, [g5(5, '2026-12-04T18:00:00Z')]));
  assert.equal(a.reset, true);
  const [b] = diffSnapshots(snap(T0, [cw(40)]), snap(T0 + 1, [cw(39)]));
  assert.equal(b.reset, true);
});

test('weeklyUsd: weekly only, needs a price, skips resets', () => {
  const [w] = diffSnapshots(snap(T0, [cw(40)]), snap(T0 + 1, [cw(44)]));
  assert.ok(Math.abs((weeklyUsd(w, { claude: 130 }) ?? 0) - 1.2) < 1e-9); // 4% × 130 × 12/52
  assert.equal(weeklyUsd(w, {}), undefined);
  const [f] = diffSnapshots(snap(T0, [g5(1)]), snap(T0 + 1, [g5(2)]));
  assert.equal(weeklyUsd(f, { agy: 130 }), undefined);
});

test('renderTest: shows ±1 for Claude, dollars when priced, the zero hint', () => {
  const before = snap(T0, [cw(40), g5(10)]);
  const after = snap(T0 + 14 * 60_000 + 5000, [cw(40), g5(12.5)]);
  const out = renderTest(
    {
      label: 'refactor',
      startedAtMs: before.atMs,
      endedAtMs: after.atMs,
      deltas: diffSnapshots(before, after),
      procs: { before: before.procs, after: { claude: 3, agy: 1 } },
      errors: [],
    },
    { claude: 130 },
  );
  assert.match(out, /Quota test "refactor" — 14m 05s/);
  assert.match(out, /\+0 pp \(±1\)/);
  assert.match(out, /\+2\.50 pp/);
  assert.match(out, /\$0\.00/);
  assert.match(out, /claude ×3/);
  assert.match(out, /under 1 pp/);
});

test('renderLog: empty and non-moving cases', () => {
  assert.match(renderLog([], {}), /No quota tests yet/);
  const s = snap(T0, [cw(40)]);
  const rec = {
    label: 'x',
    startedAtMs: T0,
    endedAtMs: T0 + 1,
    deltas: diffSnapshots(s, s),
    procs: { before: s.procs, after: s.procs },
    errors: [],
  };
  assert.match(renderLog([rec], {}), /No test moved a meter/);
});

test('parseArgs: label default, prices, bad options', () => {
  assert.deepEqual(parseArgs(['begin']).label, 'test');
  const o = parseArgs(['end', 'neon', '--claude-usd=130', '--agy-usd=90', '--json']);
  assert.equal(o.label, 'neon');
  assert.deepEqual(o.prices, { claude: 130, agy: 90 });
  assert.equal(o.json, true);
  assert.equal(parseArgs(['end', '--claude-usd=abc']).bad, '--claude-usd=abc');
  assert.equal(parseArgs(['--nope']).bad, '--nope');
});
