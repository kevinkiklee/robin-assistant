import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ruleProposalsDir, rulesFilePath } from '../paths.ts';
import { appendRule, cleanRuleText, readRules, validateRuleText } from './rules.ts';

function freshUserData(): string {
  return mkdtempSync(join(tmpdir(), 'robin-rules-'));
}

function writeRulesFile(userData: string, body: string): void {
  const path = rulesFilePath(userData);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

test('paths: rules file and proposals dir sit under user-data', () => {
  assert.equal(rulesFilePath('/u'), join('/u', 'content', 'profile', 'rules.md'));
  assert.equal(ruleProposalsDir('/u'), join('/u', 'state', 'rule-proposals'));
});

test('readRules: missing file → []', () => {
  assert.deepEqual(readRules(freshUserData()), []);
});

test('readRules: empty file → []', () => {
  const ud = freshUserData();
  writeRulesFile(ud, '');
  assert.deepEqual(readRules(ud), []);
});

test('readRules: list items only, markers stripped, headings and prose skipped', () => {
  const ud = freshUserData();
  writeRulesFile(
    ud,
    [
      '# Rules',
      '',
      'Some prose the operator wrote.',
      '- Proof sourdough overnight. <!-- rule:2026-11-01-1 -->',
      '* Oil the chain after wet rides.',
      '-   ',
      '- <!-- rule:2026-11-01-2 -->',
      '## Later',
      '  - Weigh flour, never scoop it.  ',
    ].join('\n'),
  );
  assert.deepEqual(readRules(ud), [
    'Proof sourdough overnight.',
    'Oil the chain after wet rides.',
    'Weigh flour, never scoop it.',
  ]);
});

test('appendRule: creates the file with a heading and one marked line', () => {
  const ud = freshUserData();
  appendRule(ud, 'Check tyre pressure before every ride.', '2026-11-02-1');
  const body = readFileSync(rulesFilePath(ud), 'utf8');
  assert.equal(
    body,
    '# Rules\n\n- Check tyre pressure before every ride. <!-- rule:2026-11-02-1 -->\n',
  );
  assert.deepEqual(readRules(ud), ['Check tyre pressure before every ride.']);
});

test('appendRule: appends to a hand-written file and keeps what was there', () => {
  const ud = freshUserData();
  writeRulesFile(ud, '# Rules\n- Weigh flour, never scoop it.');
  appendRule(ud, 'Rest dough for 20 minutes.', '2026-11-02-2');
  assert.deepEqual(readRules(ud), ['Weigh flour, never scoop it.', 'Rest dough for 20 minutes.']);
  const body = readFileSync(rulesFilePath(ud), 'utf8');
  assert.ok(body.endsWith('- Rest dough for 20 minutes. <!-- rule:2026-11-02-2 -->\n'));
});

test('appendRule: a duplicate id returns without writing', () => {
  const ud = freshUserData();
  appendRule(ud, 'Rest dough for 20 minutes.', '2026-11-02-2');
  const before = readFileSync(rulesFilePath(ud), 'utf8');
  appendRule(ud, 'A different text with the same id.', '2026-11-02-2');
  assert.equal(readFileSync(rulesFilePath(ud), 'utf8'), before);
});

test('appendRule: refuses a newline, over-length text, empty text and a bad id', () => {
  const ud = freshUserData();
  assert.throws(() => appendRule(ud, 'Line one\nline two', '2026-11-02-3'), /newline/);
  assert.throws(() => appendRule(ud, 'Line one\rline two', '2026-11-02-3'), /newline/);
  assert.throws(() => appendRule(ud, 'x'.repeat(301), '2026-11-02-3'), /300/);
  assert.throws(() => appendRule(ud, ' \u200B ', '2026-11-02-3'), /empty/);
  assert.throws(() => appendRule(ud, 'Fine text', 'bad id -->'), /id/);
  assert.throws(() => appendRule(ud, 'Sneaky <!-- rule:x --> text', '2026-11-02-3'), /marker/);
  assert.deepEqual(readRules(ud), []);
  // Exactly 300 is allowed.
  appendRule(ud, 'y'.repeat(300), '2026-11-02-4');
  assert.equal(readRules(ud)[0].length, 300);
});

test('appendRule: strips control and bidi characters and collapses whitespace', () => {
  const ud = freshUserData();
  appendRule(ud, '  Clean\u202E the\t\tcassette\u200B  weekly\u0007. ', '2026-11-02-5');
  assert.deepEqual(readRules(ud), ['Clean the cassette weekly.']);
});

test('cleanRuleText: strips variation selectors and blank-looking fillers', () => {
  const invisibles = [
    '\uFE00',
    '\uFE0F',
    '\u{E0100}',
    '\u{E01EF}',
    '\u034F',
    '\u115F',
    '\u1160',
    '\u3164',
    '\uFFA0',
    '\u2800',
  ];
  for (const ch of invisibles) {
    assert.equal(
      cleanRuleText(`Oil${ch} the chain`),
      'Oil the chain',
      `U+${ch.codePointAt(0)?.toString(16)}`,
    );
  }
  assert.equal(cleanRuleText('Oil \u3164 the chain'), 'Oil the chain');
});

test('readRules: cleans hand-written lines to their visible text', () => {
  const ud = freshUserData();
  writeRulesFile(ud, '- Weigh\u202e flour,\u200b  never\u2800 scoop it.\n');
  assert.deepEqual(readRules(ud), ['Weigh flour, never scoop it.']);
});

test('readRules: a duplicate marker id renders once, the first occurrence winning', () => {
  const ud = freshUserData();
  writeRulesFile(
    ud,
    [
      '- Proof overnight. <!-- rule:2026-11-01-1 -->',
      '- Proof overnight (dup). <!-- rule:2026-11-01-1 -->',
      '- Hand-written, no marker.',
      '- Hand-written, no marker.',
    ].join('\n'),
  );
  assert.deepEqual(readRules(ud), [
    'Proof overnight.',
    'Hand-written, no marker.',
    'Hand-written, no marker.',
  ]);
});

test('appendRule: a stale rules.md lock is broken; the lock is gone afterwards', () => {
  const ud = freshUserData();
  const lock = `${rulesFilePath(ud)}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '99999');
  const old = (Date.now() - 120_000) / 1000;
  utimesSync(lock, old, old);
  appendRule(ud, 'Rest dough for 20 minutes.', '2026-11-02-6');
  assert.deepEqual(readRules(ud), ['Rest dough for 20 minutes.']);
  assert.ok(!existsSync(lock));
});

test('validateRuleText / appendRule: a marker split by invisibles is refused after cleaning', () => {
  const ud = freshUserData();
  const split = 'Oil <\u200B!-- rule:2026-11-01-1 --\u200B> the chain';
  assert.throws(() => validateRuleText(split), /marker/);
  assert.throws(() => appendRule(ud, split, '2026-11-02-7'), /marker/);
  assert.throws(() => appendRule(ud, 'Oil <\u2060!\u2060-- the chain', '2026-11-02-7'), /marker/);
  assert.ok(!existsSync(rulesFilePath(ud)));
});

test('appendRule: an existing id is found by parsing markers, not by exact text', () => {
  const ud = freshUserData();
  writeRulesFile(ud, '# Rules\n- Proof overnight. <!--rule:2026-11-02-8-->\n');
  const before = readFileSync(rulesFilePath(ud), 'utf8');
  appendRule(ud, 'Proof for two hours.', '2026-11-02-8');
  assert.equal(readFileSync(rulesFilePath(ud), 'utf8'), before, 'no write for a known id');
  // A different id whose text merely contains the first id as a prefix still lands.
  appendRule(ud, 'Rest the dough.', '2026-11-02-80');
  assert.deepEqual(readRules(ud), ['Proof overnight.', 'Rest the dough.']);
});

test('readRules: a hand-written marker split by invisibles is stripped, not shown', () => {
  const ud = freshUserData();
  writeRulesFile(ud, '- Oil the chain. <\u200B!-- rule:2026-11-01-3 --\u200B>\n');
  assert.deepEqual(readRules(ud), ['Oil the chain.']);
});
