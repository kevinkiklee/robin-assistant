import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import type { WriteOrigin } from '../../brain/memory/origin.ts';
import { ruleProposalsDir, rulesFilePath } from '../../lib/paths.ts';
import { decideProposal, PROPOSAL_TTL_DAYS, writeProposals } from '../../lib/rules/proposals.ts';
import { runRulesCli } from './rules.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const CREATED = new Date('2026-11-02T09:00:00Z');
const NOW = new Date('2026-11-03T09:00:00Z');
const CORRECTION_TEXT = 'Never scoop the flour, sift it twice';

function freshDb(): RobinDb {
  const db = openDb(':memory:');
  applyMigrations(db, allMigrations);
  return db;
}

function freshUserData(): string {
  return mkdtempSync(join(tmpdir(), 'robin-cli-rules-'));
}

function addCorrection(db: RobinDb, correction: string, origin: string | null = null): number {
  const r = db
    .prepare(`INSERT INTO corrections (what, correction, origin) VALUES ('w', ?, ?)`)
    .run(correction, origin);
  return Number(r.lastInsertRowid);
}

function write(
  userData: string,
  date: string,
  items: Parameters<typeof writeProposals>[2],
  now: Date = CREATED,
) {
  return writeProposals(userData, date, items, now);
}

function item(rule: string, correctionIds: number[]) {
  return {
    rule,
    why: 'Corrected three times this week.',
    correctionIds,
  };
}

function run(
  db: RobinDb,
  userData: string,
  argv: string[],
  origin: WriteOrigin = 'local',
): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = runRulesCli(argv, {
    db,
    userData,
    origin,
    now: NOW,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** Every file under the proposals dir and rules.md, with contents, for no-change checks. */
function snapshot(userData: string): Record<string, string> {
  const files: Record<string, string> = {};
  const dir = ruleProposalsDir(userData);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      files[name] = readFileSync(join(dir, name), 'utf8');
    }
  }
  if (existsSync(rulesFilePath(userData))) {
    files['rules.md'] = readFileSync(rulesFilePath(userData), 'utf8');
  }
  return files;
}

test('rules: no subcommand or --help prints usage and exits 0', () => {
  const db = freshDb();
  const ud = freshUserData();
  for (const argv of [[], ['--help'], ['-h'], ['help']]) {
    const r = run(db, ud, argv);
    assert.equal(r.code, 0, argv.join(' '));
    assert.match(r.out, /usage: robin rules proposals/);
    assert.match(r.out, /robin rules accept <id>/);
  }
  closeDb(db);
});

test('rules: an unknown subcommand is a usage error (exit 2)', () => {
  const db = freshDb();
  const r = run(db, freshUserData(), ['frobnicate']);
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown subcommand: frobnicate/);
  assert.match(r.err, /usage: robin rules/);
  closeDb(db);
});

test('rules proposals: lists only proposed rows, one line each, never correction text', () => {
  const db = freshDb();
  const ud = freshUserData();
  const a = addCorrection(db, CORRECTION_TEXT);
  const b = addCorrection(db, 'Never skip the warm-up lap');
  const c = addCorrection(db, 'Never bake cold');
  const d = addCorrection(db, 'Never ride without lights');
  const old = new Date(NOW.getTime() - (PROPOSAL_TTL_DAYS + 2) * DAY_MS);
  write(ud, '2026-11-02', [
    item('Weigh flour, never scoop it.', [a, c]),
    item('Always ride a warm-up lap.', [b]),
    item('Preheat the oven fully.', [c]),
  ]);
  write(ud, '2026-10-01', [item('Fit lights before dusk rides.', [d])], old);
  decideProposal(db, ud, '2026-11-02-2', 'accept', NOW);
  decideProposal(db, ud, '2026-11-02-3', 'reject', NOW);

  const r = run(db, ud, ['proposals']);
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  const lines = r.out.split('\n');
  assert.deepEqual(lines, [
    '2026-11-02-1  Weigh flour, never scoop it.  (2 corrections)  expires 2026-11-30',
  ]);
  assert.doesNotMatch(r.out, /sift it twice|warm-up lap|Preheat|Fit lights/);
  closeDb(db);
});

test('rules proposals: nothing waiting says so; an unreadable batch is warned about', () => {
  const db = freshDb();
  const ud = freshUserData();
  let r = run(db, ud, ['proposals']);
  assert.equal(r.code, 0);
  assert.equal(r.out, 'No rule proposals waiting.');

  write(ud, '2026-11-02', [item('Rest the dough.', [addCorrection(db, 'Never rush')])]);
  writeFileSync(join(ruleProposalsDir(ud), '2026-11-09.json'), '{not json');
  r = run(db, ud, ['proposals']);
  assert.equal(r.code, 0);
  assert.equal(r.out, '2026-11-02-1  Rest the dough.  (1 correction)  expires 2026-11-30');
  assert.match(r.err, /^warning: .*2026-11-09\.json/);
  closeDb(db);
});

test('rules accept: local origin writes the rule and reports the stamp count', () => {
  const db = freshDb();
  const ud = freshUserData();
  const a = addCorrection(db, CORRECTION_TEXT);
  const b = addCorrection(db, 'Agent note: oven runs hot', 'agent');
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [a, b])]);
  const r = run(db, ud, ['accept', '2026-11-02-1']);
  assert.equal(r.code, 0);
  assert.equal(
    r.out,
    'Accepted 2026-11-02-1: "Weigh flour, never scoop it." \u2014 1 correction(s) marked as ruled.',
  );
  assert.match(readFileSync(rulesFilePath(ud), 'utf8'), /- Weigh flour, never scoop it\./);

  const again = run(db, ud, ['accept', '2026-11-02-1']);
  assert.equal(again.code, 1);
  assert.match(again.err, /already accepted/);
  closeDb(db);
});

test('rules reject: local origin rejects and writes no rule', () => {
  const db = freshDb();
  const ud = freshUserData();
  write(ud, '2026-11-02', [item('Rest the dough.', [addCorrection(db, 'Never rush')])]);
  const r = run(db, ud, ['reject', '2026-11-02-1']);
  assert.equal(r.code, 0);
  assert.equal(r.out, 'Rejected 2026-11-02-1.');
  assert.ok(!existsSync(rulesFilePath(ud)));
  assert.equal(run(db, ud, ['reject', '2026-11-02-1']).code, 1);
  closeDb(db);
});

test('rules accept/reject: a non-local origin is refused and no file changes', () => {
  const db = freshDb();
  const ud = freshUserData();
  const a = addCorrection(db, CORRECTION_TEXT);
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [a])]);
  const before = snapshot(ud);
  for (const origin of ['agent', 'remote'] as const) {
    for (const sub of ['accept', 'reject']) {
      const r = run(db, ud, [sub, '2026-11-02-1'], origin);
      assert.equal(r.code, 1, `${sub} as ${origin}`);
      assert.equal(r.err, 'rules are accepted from an interactive terminal');
      assert.equal(r.out, '');
    }
  }
  assert.deepEqual(snapshot(ud), before);
  const row = db.prepare('SELECT ruled_at FROM corrections WHERE id = ?').get(a) as {
    ruled_at: string | null;
  };
  assert.equal(row.ruled_at, null);
  closeDb(db);
});

test('rules accept/reject: an unknown id exits 1; a missing id is a usage error', () => {
  const db = freshDb();
  const ud = freshUserData();
  write(ud, '2026-11-02', [item('Rest the dough.', [addCorrection(db, 'Never rush')])]);
  for (const sub of ['accept', 'reject']) {
    for (const id of ['2026-11-02-9', '2026-12-25-1', 'nonsense']) {
      const r = run(db, ud, [sub, id]);
      assert.equal(r.code, 1, `${sub} ${id}`);
      assert.match(r.err, /no rule proposal/);
    }
    const missing = run(db, ud, [sub]);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /needs one proposal id/);
  }
  assert.ok(!existsSync(rulesFilePath(ud)));
  closeDb(db);
});

test('rules list: prints current rules numbered, or says there are none', () => {
  const db = freshDb();
  const ud = freshUserData();
  assert.equal(run(db, ud, ['list']).out, 'No rules yet.');
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [addCorrection(db, 'x')])]);
  run(db, ud, ['accept', '2026-11-02-1']);
  writeFileSync(rulesFilePath(ud), '- Oil the chain after wet rides.\n', { flag: 'a' });
  const r = run(db, ud, ['list']);
  assert.equal(r.code, 0);
  assert.equal(r.out, '1. Weigh flour, never scoop it.\n2. Oil the chain after wet rides.');
  closeDb(db);
});
