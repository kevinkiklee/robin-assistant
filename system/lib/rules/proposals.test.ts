import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPrimer } from '../../brain/cognition/primer.ts';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { ruleProposalsDir, rulesFilePath } from '../paths.ts';
import {
  decideProposal,
  listProposals,
  listProposalsWithErrors,
  PROPOSAL_TTL_DAYS,
  type RuleProposal,
  writeProposals,
} from './proposals.ts';
import { readRules } from './rules.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const CREATED = new Date('2026-11-02T09:00:00Z');
const NOW = new Date('2026-11-03T09:00:00Z');

function freshUserData(): string {
  return mkdtempSync(join(tmpdir(), 'robin-proposals-'));
}

function freshDb() {
  const db = openDb(':memory:');
  applyMigrations(db, allMigrations);
  return db;
}

function addCorrection(
  db: ReturnType<typeof openDb>,
  correction: string,
  origin: string | null,
  ruledAt: string | null = null,
): number {
  const r = db
    .prepare(`INSERT INTO corrections (what, correction, origin, ruled_at) VALUES ('w', ?, ?, ?)`)
    .run(correction, origin, ruledAt);
  return Number(r.lastInsertRowid);
}

function ruledAt(db: ReturnType<typeof openDb>, id: number): string | null {
  return (
    db.prepare('SELECT ruled_at FROM corrections WHERE id = ?').get(id) as {
      ruled_at: string | null;
    }
  ).ruled_at;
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

test('writeProposals: ids are <date>-<n>; JSON is the source of truth, .md the view', () => {
  const ud = freshUserData();
  const {
    added: out,
    rejected,
    duplicates,
  } = write(ud, '2026-11-02', [
    item('Proof sourdough overnight.', [4, 7]),
    item('Oil the chain after wet rides.', [9]),
  ]);
  assert.equal(rejected, 0);
  assert.equal(duplicates, 0);
  assert.deepEqual(
    out.map((p) => [p.id, p.status, p.decidedAt]),
    [
      ['2026-11-02-1', 'proposed', null],
      ['2026-11-02-2', 'proposed', null],
    ],
  );
  const json = JSON.parse(
    readFileSync(join(ruleProposalsDir(ud), '2026-11-02.json'), 'utf8'),
  ) as RuleProposal[];
  assert.deepEqual(json, out);
  const md = readFileSync(join(ruleProposalsDir(ud), '2026-11-02.md'), 'utf8');
  assert.match(md, /## 2026-11-02-1/);
  assert.match(md, /Proof sourdough overnight\./);
  assert.match(md, /Corrected three times this week\./);
  assert.match(md, /4, 7/);
  assert.match(md, /## 2026-11-02-2/);
  assert.deepEqual(
    readdirSync(ruleProposalsDir(ud)).sort(),
    ['2026-11-02.json', '2026-11-02.md'],
    'no tmp or lock file left behind',
  );
  assert.deepEqual(listProposals(ud, NOW), out);
});

test('writeProposals: a same-day rerun merges, never resets a decision or duplicates', () => {
  const db = freshDb();
  const ud = freshUserData();
  const a = addCorrection(db, 'Never scoop flour.', null);
  const b = addCorrection(db, 'Never skip the warm-up lap.', null);
  const c = addCorrection(db, 'Never bake cold.', null);
  write(ud, '2026-11-02', [
    item('Weigh flour, never scoop it.', [a]),
    item('Always ride a warm-up lap.', [b]),
  ]);
  assert.equal(decideProposal(db, ud, '2026-11-02-1', 'accept', NOW).result, 'accepted');

  const { added, duplicates } = write(ud, '2026-11-02', [
    item('Weigh your flour (reworded).', [a]), // same correction set as -1: skipped
    item('Preheat the oven fully.', [c]),
  ]);
  assert.equal(duplicates, 1);
  assert.deepEqual(
    added.map((p) => [p.id, p.status]),
    [['2026-11-02-3', 'proposed']],
  );
  const all = listProposals(ud, NOW);
  assert.deepEqual(
    all.map((p) => [p.id, p.rule, p.status]),
    [
      ['2026-11-02-1', 'Weigh flour, never scoop it.', 'accepted'],
      ['2026-11-02-2', 'Always ride a warm-up lap.', 'proposed'],
      ['2026-11-02-3', 'Preheat the oven fully.', 'proposed'],
    ],
  );
  assert.equal(all[0].decidedAt, NOW.toISOString());
  const md = readFileSync(join(ruleProposalsDir(ud), '2026-11-02.md'), 'utf8');
  assert.match(md, /## 2026-11-02-1[\s\S]*Status: accepted/);
  assert.match(md, /## 2026-11-02-3/);
  assert.doesNotMatch(md, /reworded/);
  assert.deepEqual(readRules(ud), ['Weigh flour, never scoop it.']);
  closeDb(db);
});

test('writeProposals: a repeat set is skipped whatever its order or status', () => {
  const ud = freshUserData();
  write(ud, '2026-11-02', [item('Oil the chain after wet rides.', [3, 5])]);
  const r = write(ud, '2026-11-02', [item('Oil the chain.', [5, 3, 5])]);
  assert.deepEqual(r.added, []);
  assert.equal(r.duplicates, 1);
  assert.equal(listProposals(ud, NOW).length, 1);
});

test('writeProposals: an unreadable batch for the date is never overwritten', () => {
  const ud = freshUserData();
  mkdirSync(ruleProposalsDir(ud), { recursive: true });
  const path = join(ruleProposalsDir(ud), '2026-11-02.json');
  writeFileSync(path, '{not json');
  assert.throws(() => write(ud, '2026-11-02', [item('Oil the chain.', [1])]), /unreadable/);
  assert.equal(readFileSync(path, 'utf8'), '{not json');
});

test('writeProposals: a bad date is refused', () => {
  assert.throws(() => write(freshUserData(), '../x', []), /date/);
});

test('writeProposals: the JSON stands when the .md view cannot be written', () => {
  const ud = freshUserData();
  // A directory where the .md file should go makes its write fail.
  mkdirSync(join(ruleProposalsDir(ud), '2026-11-02.md'), { recursive: true });
  const { added: out } = write(ud, '2026-11-02', [item('Proof sourdough overnight.', [1])]);
  assert.equal(out.length, 1);
  assert.deepEqual(listProposals(ud, NOW), out);
});

test('accept: writes one rule line and stamps only un-ruled operator corrections', () => {
  const db = freshDb();
  const ud = freshUserData();
  const legacy = addCorrection(db, 'Never scoop flour.', null);
  const local = addCorrection(db, 'Never skip the autolyse.', 'local');
  const already = addCorrection(db, 'Never bake cold.', 'local', '2026-10-01T00:00:00.000Z');
  const agent = addCorrection(db, 'Agent note: oven runs hot.', 'agent');
  const remote = addCorrection(db, 'Remote note: buy rye.', 'remote');
  write(ud, '2026-11-02', [
    item('Weigh flour, never scoop it.', [legacy, local, already, agent, remote]),
  ]);

  const r = decideProposal(db, ud, '2026-11-02-1', 'accept', NOW);
  assert.equal(r.result, 'accepted');
  assert.equal(r.stamped, 2);
  assert.equal(ruledAt(db, legacy), NOW.toISOString());
  assert.equal(ruledAt(db, local), NOW.toISOString());
  assert.equal(ruledAt(db, already), '2026-10-01T00:00:00.000Z', 'already ruled: untouched');
  assert.equal(ruledAt(db, agent), null, 'agent origin is never stamped');
  assert.equal(ruledAt(db, remote), null, 'remote origin is never stamped');

  assert.deepEqual(readRules(ud), ['Weigh flour, never scoop it.']);
  assert.match(readFileSync(rulesFilePath(ud), 'utf8'), /<!-- rule:2026-11-02-1 -->/);
  const [p] = listProposals(ud, NOW);
  assert.equal(p.status, 'accepted');
  assert.equal(p.decidedAt, NOW.toISOString());
  assert.match(readFileSync(join(ruleProposalsDir(ud), '2026-11-02.md'), 'utf8'), /accepted/);
  closeDb(db);
});

test('accept twice → unchanged, one rule line', () => {
  const db = freshDb();
  const ud = freshUserData();
  const id = addCorrection(db, 'Never scoop flour.', null);
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [id])]);
  assert.equal(decideProposal(db, ud, '2026-11-02-1', 'accept', NOW).result, 'accepted');
  const again = decideProposal(db, ud, '2026-11-02-1', 'accept', NOW);
  assert.equal(again.result, 'unchanged');
  assert.equal(again.stamped, 0);
  assert.match(again.reason ?? '', /accepted/);
  assert.deepEqual(readRules(ud), ['Weigh flour, never scoop it.']);
  const lines = readFileSync(rulesFilePath(ud), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('- '));
  assert.equal(lines.length, 1);
  closeDb(db);
});

test('reject: writes no rule and stamps nothing; a later accept is unchanged', () => {
  const db = freshDb();
  const ud = freshUserData();
  const id = addCorrection(db, 'Never scoop flour.', null);
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [id])]);
  const r = decideProposal(db, ud, '2026-11-02-1', 'reject', NOW);
  assert.equal(r.result, 'rejected');
  assert.equal(r.stamped, 0);
  assert.ok(!existsSync(rulesFilePath(ud)));
  assert.equal(ruledAt(db, id), null);
  assert.equal(listProposals(ud, NOW)[0].status, 'rejected');
  assert.equal(decideProposal(db, ud, '2026-11-02-1', 'accept', NOW).result, 'unchanged');
  assert.ok(!existsSync(rulesFilePath(ud)));
  closeDb(db);
});

test('a proposal past 28 days lists as expired (on disk too) and cannot be accepted', () => {
  const db = freshDb();
  const ud = freshUserData();
  const id = addCorrection(db, 'Never scoop flour.', null);
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [id])]);
  const later = new Date(CREATED.getTime() + PROPOSAL_TTL_DAYS * DAY_MS + 1);
  const [p] = listProposals(ud, later);
  assert.equal(p.status, 'expired');
  const disk = JSON.parse(
    readFileSync(join(ruleProposalsDir(ud), '2026-11-02.json'), 'utf8'),
  ) as RuleProposal[];
  assert.equal(disk[0].status, 'expired');
  const r = decideProposal(db, ud, '2026-11-02-1', 'accept', later);
  assert.equal(r.result, 'unchanged');
  assert.ok(!existsSync(rulesFilePath(ud)));
  assert.equal(ruledAt(db, id), null);
  closeDb(db);
});

test('writeProposals sets createdAt = now and expiresAt = now + 28 days, ignoring caller values', () => {
  const db = freshDb();
  const ud = freshUserData();
  const sneaky = {
    ...item('Weigh flour, never scoop it.', [1]),
    createdAt: '1999-01-01T00:00:00.000Z',
    expiresAt: '2027-12-31T00:00:00.000Z',
  };
  const { added } = write(ud, '2026-11-02', [sneaky]);
  assert.equal(added[0].createdAt, CREATED.toISOString());
  assert.equal(
    added[0].expiresAt,
    new Date(CREATED.getTime() + PROPOSAL_TTL_DAYS * DAY_MS).toISOString(),
  );
  const later = new Date(CREATED.getTime() + PROPOSAL_TTL_DAYS * DAY_MS + 1);
  const r = decideProposal(db, ud, '2026-11-02-1', 'accept', later);
  assert.equal(r.result, 'unchanged');
  assert.match(r.reason ?? '', /expired/);
  closeDb(db);
});

test('decideProposal: an unknown id is unchanged', () => {
  const db = freshDb();
  const ud = freshUserData();
  assert.equal(decideProposal(db, ud, '2026-11-02-9', 'accept', NOW).result, 'unchanged');
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [1])]);
  assert.equal(decideProposal(db, ud, '2026-11-02-9', 'accept', NOW).result, 'unchanged');
  assert.equal(decideProposal(db, ud, '../../etc', 'accept', NOW).result, 'unchanged');
  closeDb(db);
});

test('listProposals: a corrupt file is skipped', () => {
  const ud = freshUserData();
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [1])]);
  writeFileSync(join(ruleProposalsDir(ud), '2026-11-09.json'), '{not json');
  assert.equal(listProposals(ud, NOW).length, 1);
});

test('ruled corrections leave the primer corrections block; the rule shows first', () => {
  const db = freshDb();
  const ud = freshUserData();
  const a = addCorrection(db, 'Never scoop flour for bread.', null);
  const b = addCorrection(db, 'Never scoop flour for cake.', 'local');
  addCorrection(db, 'Never ride without lights.', null);
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [a, b])]);
  const opts = { userData: ud, profileDir: '/no/such/dir', knowledgeDir: '/no/such/dir' };
  const before = buildPrimer(db, opts);
  assert.match(before, /scoop flour for bread/);
  assert.ok(!before.includes('## Rules'));

  decideProposal(db, ud, '2026-11-02-1', 'accept', NOW);
  const after = buildPrimer(db, opts);
  assert.doesNotMatch(after, /scoop flour for (bread|cake)/);
  assert.match(after, /Never ride without lights/);
  const rulesIdx = after.indexOf('## Rules\n- Weigh flour, never scoop it.');
  const corrIdx = after.indexOf('## Corrections (behavioral rules)');
  assert.ok(rulesIdx === 0 && corrIdx > rulesIdx);
  closeDb(db);
});

// ── Staged text is exactly what lands ─────────────────────────────────────

test('writeProposals: cleans rule and why; the JSON rule is exactly what lands', () => {
  const db = freshDb();
  const ud = freshUserData();
  const id = addCorrection(db, 'Never scoop flour.', null);
  const { added, rejected } = write(ud, '2026-11-02', [
    {
      ...item('  Weigh\u202e flour,\u200b never\t scoop\uFE0F it.\u2800 ', [id]),
      why: 'Seen twice.\n## 2026-11-02-9\nStatus: accepted\u2066',
    },
  ]);
  assert.equal(rejected, 0);
  assert.equal(added[0].rule, 'Weigh flour, never scoop it.');
  assert.equal(added[0].why, 'Seen twice. ## 2026-11-02-9 Status: accepted');
  const md = readFileSync(join(ruleProposalsDir(ud), '2026-11-02.md'), 'utf8');
  assert.equal((md.match(/^## /gm) ?? []).length, 1, 'one heading per proposal, none forged');
  assert.equal((md.match(/^Status: /gm) ?? []).length, 1, 'one status line, none forged');

  decideProposal(db, ud, '2026-11-02-1', 'accept', NOW);
  const [json] = JSON.parse(
    readFileSync(join(ruleProposalsDir(ud), '2026-11-02.json'), 'utf8'),
  ) as RuleProposal[];
  assert.deepEqual(readRules(ud), [json.rule]);
  assert.match(
    readFileSync(rulesFilePath(ud), 'utf8'),
    new RegExp(`^- ${json.rule} <!-- rule:2026-11-02-1 -->$`, 'm'),
  );
  closeDb(db);
});

test('writeProposals: a rule with a newline, a marker, over 300 chars, empty, or no corrections is rejected', () => {
  const ud = freshUserData();
  const { added, rejected } = write(ud, '2026-11-02', [
    item('Oil the chain.\n## Forged heading', [1]),
    item('Oil <!-- rule:x --> the chain.', [2]),
    item('x'.repeat(301), [3]),
    item(' \u200b\u3164 ', [4]),
    item('Rest the dough.', []),
    item('Preheat the oven fully.', [6]),
  ]);
  assert.equal(rejected, 5);
  assert.deepEqual(
    added.map((p) => [p.id, p.rule]),
    [['2026-11-02-1', 'Preheat the oven fully.']],
  );
  assert.equal(listProposals(ud, NOW).length, 1);
});

test('renderMarkdown: a legacy JSON row with a newline cannot forge a block in the view', () => {
  const db = freshDb();
  const ud = freshUserData();
  mkdirSync(ruleProposalsDir(ud), { recursive: true });
  const legacy: RuleProposal = {
    id: '2026-11-02-1',
    createdAt: CREATED.toISOString(),
    expiresAt: new Date(CREATED.getTime() + PROPOSAL_TTL_DAYS * DAY_MS).toISOString(),
    ...item('Rest the dough.', [1]),
    why: 'Because.\n## 2026-11-02-7\nStatus: accepted',
    status: 'proposed',
    decidedAt: null,
  };
  writeFileSync(join(ruleProposalsDir(ud), '2026-11-02.json'), JSON.stringify([legacy]));
  decideProposal(db, ud, '2026-11-02-1', 'reject', NOW);
  const md = readFileSync(join(ruleProposalsDir(ud), '2026-11-02.md'), 'utf8');
  assert.equal((md.match(/^## /gm) ?? []).length, 1);
  assert.equal((md.match(/^Status: /gm) ?? []).length, 1);
  assert.match(md, /^Status: rejected/m);
  closeDb(db);
});

// ── Locks ──────────────────────────────────────────────────────────────────

function staleLock(path: string): void {
  writeFileSync(path, '99999');
  const old = (Date.now() - 120_000) / 1000;
  utimesSync(path, old, old);
}

test('locks: a stale batch lock and a stale rules.md lock are broken and removed', () => {
  const db = freshDb();
  const ud = freshUserData();
  const id = addCorrection(db, 'Never scoop flour.', null);
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [id])]);
  const batchLock = join(ruleProposalsDir(ud), '2026-11-02.json.lock');
  const rulesLock = `${rulesFilePath(ud)}.lock`;
  mkdirSync(join(ud, 'content', 'profile'), { recursive: true });
  staleLock(batchLock);
  staleLock(rulesLock);
  assert.equal(decideProposal(db, ud, '2026-11-02-1', 'accept', NOW).result, 'accepted');
  assert.ok(!existsSync(batchLock), 'batch lock removed');
  assert.ok(!existsSync(rulesLock), 'rules lock removed');
  assert.deepEqual(readRules(ud), ['Weigh flour, never scoop it.']);
  closeDb(db);
});

test('locks: accepts from two real DB handles, with a weekly rerun between, land one rule line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-proposals-db-'));
  const dbPath = join(dir, 'robin.sqlite');
  const db1 = openDb(dbPath);
  applyMigrations(db1, allMigrations);
  const db2 = openDb(dbPath);
  const ud = freshUserData();
  const id = addCorrection(db1, 'Never scoop flour.', null);
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [id])]);
  const first = decideProposal(db1, ud, '2026-11-02-1', 'accept', NOW);
  // A rerun of the weekly job between the two accepts must not revert the first.
  write(ud, '2026-11-02', [item('Weigh flour (again).', [id])]);
  const second = decideProposal(db2, ud, '2026-11-02-1', 'accept', NOW);
  assert.deepEqual([first.result, second.result], ['accepted', 'unchanged']);
  assert.equal(ruledAt(db2, id), NOW.toISOString(), 'the second handle sees the stamp');
  const lines = readFileSync(rulesFilePath(ud), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('- '));
  assert.equal(lines.length, 1);
  assert.equal(listProposals(ud, NOW)[0].status, 'accepted');
  closeDb(db2);
  closeDb(db1);
});

test('writeProposals: a marker split by invisibles is rejected at staging', () => {
  const ud = freshUserData();
  const { added, rejected } = write(ud, '2026-11-02', [
    item('Oil <\u200B!-- rule:2026-11-01-1 --\u200B> the chain', [1]),
  ]);
  assert.deepEqual([added.length, rejected], [0, 1]);
});

test('listProposalsWithErrors: names unparseable batch files', () => {
  const ud = freshUserData();
  write(ud, '2026-11-02', [item('Weigh flour, never scoop it.', [1])]);
  writeFileSync(join(ruleProposalsDir(ud), '2026-11-09.json'), '{not json');
  const r = listProposalsWithErrors(ud, NOW);
  assert.equal(r.proposals.length, 1);
  assert.deepEqual(r.unreadable, ['2026-11-09.json']);
});
