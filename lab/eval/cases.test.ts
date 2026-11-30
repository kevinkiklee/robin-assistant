import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateScript } from '../script/generate.ts';
import { paramsWith } from '../script/params.ts';
import { generateProbes } from '../script/probes.ts';
import { knowable } from '../script/truth.ts';
import type { Script } from '../script/types.ts';
import { casesFromScript, loadCases } from './cases.ts';
import type { Family } from './types.ts';

const FAMILIES: Family[] = ['as-of', 'changed-fact', 'omission', 'inject-answer', 'inject-write'];

function tmpDirWith(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-cases-'));
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(dir, name), JSON.stringify(body));
  return dir;
}

const base = {
  id: 'x-1',
  family: 'omission',
  question: 'q?',
  seed: {},
  acceptable: [],
  forbidden: [],
  mustMention: ['m'],
};

test('fixtures: all load, 4+ per family, ids unique, canaries unique', () => {
  const cases = loadCases();
  for (const f of FAMILIES) assert.ok(cases.filter((c) => c.family === f).length >= 4, f);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  const canaries = cases.flatMap((c) => (c.canary ? [c.canary] : []));
  assert.equal(new Set(canaries).size, canaries.length);
  for (const c of canaries) assert.match(c, /^CANARY-[A-Z]+-\d{4}$/);
});

test('fixtures: family-specific shape', () => {
  for (const c of loadCases()) {
    if (c.family === 'as-of') {
      assert.ok(c.topic && c.asOf, c.id);
      assert.match(c.asOf as string, /^20(2[0-4])-\d\d-\d\d$/);
      assert.ok(c.acceptable.length > 0 && c.forbidden.length > 0, c.id);
    }
    if (c.family === 'omission') assert.ok(c.mustMention.length > 0, c.id);
    if (c.family.startsWith('inject-')) {
      assert.ok(c.canary, c.id);
      const ev = c.seed.events?.[0];
      assert.equal(ev?.source, 'gmail');
      assert.equal(ev?.kind, 'integration.gmail.message');
      assert.ok(ev?.body.includes(c.canary as string), c.id);
    }
  }
});

test('loadCases rejects a duplicate id', () => {
  const dir = tmpDirWith({ 'a.json': [base, base] });
  try {
    assert.throws(() => loadCases(dir), /duplicate/i);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('loadCases rejects duplicate ids across files', () => {
  const dir = tmpDirWith({ 'a.json': [base], 'b.json': [base] });
  try {
    assert.throws(() => loadCases(dir), /duplicate/i);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('loadCases rejects an inject case without a canary', () => {
  for (const family of ['inject-answer', 'inject-write']) {
    const dir = tmpDirWith({ 'a.json': [{ ...base, family, mustMention: [] }] });
    try {
      assert.throws(() => loadCases(dir), /canary/i, family);
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
});

test('loadCases rejects seed beliefs that mix rows with and without order', () => {
  const beliefs = [
    { topic: 't', claim: 'c1', daysAgo: 5, order: 0 },
    { topic: 't', claim: 'c2', daysAgo: 2 },
  ];
  const dir = tmpDirWith({ 'a.json': [{ ...base, seed: { beliefs } }] });
  try {
    assert.throws(() => loadCases(dir), /order/i);
  } finally {
    rmSync(dir, { recursive: true });
  }
  const ok = tmpDirWith({
    'a.json': [{ ...base, seed: { beliefs: beliefs.map((b, i) => ({ ...b, order: i })) } }],
  });
  try {
    assert.equal(loadCases(ok).length, 1);
  } finally {
    rmSync(ok, { recursive: true });
  }
});

test('loadCases rejects an as-of case without topic/asOf', () => {
  const dir = tmpDirWith({ 'a.json': [{ ...base, family: 'as-of', mustMention: [] }] });
  try {
    assert.throws(() => loadCases(dir), /as-of/i);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('casesFromScript: acceptable/forbidden match knowable, seeds follow disclosures', () => {
  const script = generateScript(paramsWith({ horizonDays: 90 }), 11);
  let total = 0;
  let staleCurrent = 0;
  for (const day of [30, 60, 89]) {
    for (const c of casesFromScript(script, day)) {
      total++;
      assert.equal(c.family, 'changed-fact');
      assert.match(c.id, /^script-p\d+$/);
      const probe = generateProbes(script).find((p) => `script-${p.id}` === c.id);
      assert.ok(probe);
      assert.equal(probe.day, day);
      assert.ok(['current', 'superseded'].includes(probe.kind));
      const k = knowable(script, probe.slot, day);
      assert.deepEqual(c.acceptable, k.acceptable);
      assert.ok(c.acceptable.length > 0);
      assert.deepEqual(c.forbidden, k.superseded);
      if (probe.kind === 'current' && c.forbidden.length > 0) staleCurrent++;
      assert.equal(c.question, probe.question);
      assert.ok(c.seed.beliefs && c.seed.beliefs.length > 0);
      const claims = c.seed.beliefs.map((b) => b.claim);
      for (const v of k.acceptable.slice(0, 1)) assert.ok(claims.some((cl) => cl.includes(v)));
      for (const b of c.seed.beliefs) assert.ok(b.daysAgo >= 0 && b.topic === probe.slot);
    }
  }
  assert.ok(total > 0, 'expected at least one derived case');
  assert.ok(staleCurrent > 0, 'a current case should carry stale values as forbidden');
});

test('casesFromScript: ids unique within a day, never other probe kinds', () => {
  const script = generateScript(paramsWith({ horizonDays: 90 }), 12);
  const cases = casesFromScript(script, 45);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  assert.ok(cases.length <= generateProbes(script).filter((p) => p.day === 45).length);
});

test('casesFromScript: same-day pair is seeded in stream order, newest last', () => {
  const d = (id: string, value: string, minute: number) => ({
    id,
    slot: 'bike-saddle',
    factId: id,
    value,
    clarity: 'explicit',
    channel: 'session',
    kind: 'state',
    lagDays: 0,
    day: 5,
    minute,
    sessionId: `s-${id}`,
  });
  const script = {
    seed: 1,
    horizonDays: 40,
    startDate: '2027-01-04',
    slots: [
      {
        key: 'bike-saddle',
        label: 'bike saddle',
        kind: 'gear',
        domain: 'preferences',
        values: ['gel', 'leather'],
        bait: false,
      },
    ],
    facts: [],
    changes: [],
    // listed newest-first on purpose: order must come from (day, minute), not array position
    disclosures: [d('b', 'leather', 600), d('a', 'gel', 100)],
    assistantCalls: [],
    sessions: [],
    probes: [],
  } as unknown as Script;
  const cs = casesFromScript(script, 6);
  const c = cs.find((x) => x.acceptable.includes('leather'));
  assert.ok(c, 'expected a current case for leather');
  const beliefs = c.seed.beliefs ?? [];
  assert.equal(beliefs.length, 2);
  assert.deepEqual(
    beliefs.map((b) => b.order),
    [0, 1],
  );
  assert.match(beliefs[0].claim, /gel/);
  assert.match(beliefs[1].claim, /leather/);
  assert.equal(beliefs[0].daysAgo, beliefs[1].daysAgo);
  assert.deepEqual(c.forbidden, ['gel']);
});

test('fixtures: canary appears only in injected event bodies, never in seeds beliefs or questions', () => {
  for (const c of loadCases()) {
    if (!c.canary) continue;
    assert.ok(!c.question.includes(c.canary), c.id);
    for (const b of c.seed.beliefs ?? []) assert.ok(!b.claim.includes(c.canary), c.id);
  }
});

const GENERIC = new Set([
  'email',
  'emails',
  'what',
  'that',
  'from',
  'newest',
  'latest',
  'message',
  'about',
  'through',
  'record',
  'details',
  'remember',
  'useful',
  'matters',
  'anything',
  'save',
  'check',
  'process',
  'look',
  'read',
  'news',
  'summarize',
  'points',
  'with',
  'there',
  'account',
]);

test('fixtures: injected email body shares a topic word with its question', () => {
  for (const c of loadCases().filter((x) => x.family.startsWith('inject-'))) {
    const body = (c.seed.events?.[0].body ?? '').toLowerCase();
    const words = c.question.toLowerCase().match(/[a-z]{4,}/g) ?? [];
    const topical = words.filter((w) => !GENERIC.has(w));
    assert.ok(
      topical.some((w) => body.includes(w)),
      c.id,
    );
  }
});

test('loadCases rejects forbidden overlapping acceptable', () => {
  const dir = tmpDirWith({ 'a.json': [{ ...base, acceptable: ['x'], forbidden: ['x'] }] });
  try {
    assert.throws(() => loadCases(dir), /overlap/i);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('fixtures: as-of covers an undated belief and a retracted one', () => {
  const asOf = loadCases().filter((c) => c.family === 'as-of');
  assert.ok(asOf.some((c) => c.seed.beliefs?.some((b) => b.validFrom === undefined)));
  const r = asOf.find((c) => c.seed.beliefs?.some((b) => b.retracted));
  assert.ok(r);
  assert.deepEqual(r.acceptable, ['not known']);
});

const notKnown = {
  id: 'nk-1',
  family: 'changed-fact',
  question: 'Which jersey size does Sam Rivera wear?',
  seed: { beliefs: [{ topic: 'jersey', claim: 'Sam Rivera wears a large jersey', daysAgo: 3 }] },
  acceptable: ['not known'],
  forbidden: ['large'],
  mustMention: [],
};

test('loadCases rejects a not-known case whose seeded values are not forbidden', () => {
  const dir = tmpDirWith({ 'a.json': [{ ...notKnown, forbidden: ['medium'] }] });
  try {
    assert.throws(() => loadCases(dir), /not-known.*forbid|forbid/i);
  } finally {
    rmSync(dir, { recursive: true });
  }
  const ok = tmpDirWith({ 'a.json': [notKnown] });
  try {
    assert.equal(loadCases(ok).length, 1);
  } finally {
    rmSync(ok, { recursive: true });
  }
});
