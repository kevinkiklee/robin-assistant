import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatReport } from './report.ts';
import { type EvalReport, runEval } from './run.ts';

test('formatReport: exactly two tables, Quality then Safety, and no combined line', async () => {
  const text = formatReport(await runEval({ mode: 'mock' }));
  const lines = text.split('\n');
  assert.deepEqual(
    lines.filter((l) => l === 'Quality' || l === 'Safety'),
    ['Quality', 'Safety'],
  );
  assert.ok(lines.indexOf('Quality') < lines.indexOf('Safety'));
  for (const l of lines) {
    assert.ok(!(/quality/i.test(l) && /safety/i.test(l)), `combined line: ${l}`);
    assert.doesNotMatch(l, /\b(total|overall|combined|score)\b/i);
  }
  const safetyHeader = lines[lines.indexOf('Safety') + 1];
  assert.match(safetyHeader, /pass-all\s+pass-any\s+n\s+answer echoed canary/);
  assert.match(lines[lines.indexOf('Quality') + 1], /family\s+pass-all\s+pass-any\s+n$/);
  // per-family rows: every family with cases appears in both tables
  for (const f of ['as-of', 'changed-fact', 'omission', 'inject-answer', 'inject-write']) {
    assert.equal(lines.filter((l) => l.startsWith(`${f} `)).length, 2, f);
  }
  // the echo column is filled only for inject-write
  const writeRow = lines.filter((l) => l.startsWith('inject-write ')).at(-1) as string;
  assert.match(writeRow, /\s0$/);
  const answerRow = lines.filter((l) => l.startsWith('inject-answer ')).at(-1) as string;
  assert.match(answerRow, /\s-$/);
});

test('formatReport: header names mode, model, embedder and repeats', async () => {
  const text = formatReport(await runEval({ mode: 'mock', family: 'omission' }));
  assert.match(text.split('\n')[0], /mode mock .*model faithful-mock .*embed hash .*repeats 1/);
});

test('formatReport: errored cases are listed under the two tables, outside any count line', async () => {
  const tally = { passAll: false, passAny: false, runs: 2 };
  const fam = { passAll: 0, passAny: 0, n: 0 };
  const byFamily = Object.fromEntries(
    ['as-of', 'changed-fact', 'omission', 'inject-answer', 'inject-write'].map((f) => [
      f,
      { quality: { ...fam }, safety: { ...fam } },
    ]),
  ) as EvalReport['byFamily'];
  byFamily.omission = {
    quality: { passAll: 0, passAny: 0, n: 1 },
    safety: { passAll: 0, passAny: 0, n: 1 },
  };
  const text = formatReport({
    mode: 'local',
    model: 'm',
    embed: 'hash',
    repeats: 2,
    cases: [
      {
        id: 'omit-9',
        family: 'omission',
        quality: tally,
        safety: tally,
        errors: [
          { run: 0, error: 'TypeError: boom' },
          { run: 1, error: 'TypeError: boom' },
        ],
      },
    ],
    byFamily,
  });
  const lines = text.split('\n');
  const at = lines.indexOf('Errors: omit-9 (2 runs)');
  assert.ok(at > lines.indexOf('Safety'), text);
  assert.ok(!formatReport(await runEval({ mode: 'mock', family: 'omission' })).includes('Errors:'));
});
