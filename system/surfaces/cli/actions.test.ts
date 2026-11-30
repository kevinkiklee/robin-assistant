import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import {
  type ActionKind,
  beginAction,
  completeAction,
  failAction,
  stageAction,
} from '../../lib/actions/ledger.ts';
import { runActionsCli } from './actions.ts';

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-cli-actions-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

const MARKER = 'SECRET-MARKER-ZZ';

function stage(db: RobinDb, key: string, kind: ActionKind, payload: unknown): number {
  return stageAction(db, {
    idempotencyKey: key,
    kind,
    class: 'reversible',
    payload,
    requestedBy: 'operator',
  }).row.id;
}

function draft(
  db: RobinDb,
  key: string,
  subject: string,
  body = `Whisk the batter. ${MARKER}`,
): number {
  return stage(db, key, 'gmail.draft', {
    to: ['baker@example.com', 'second@example.com', 'third@example.com'],
    cc: [],
    subject,
    body,
  });
}

function run(db: RobinDb, argv: string[]): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = runActionsCli(argv, {
    db,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function seed(db: RobinDb): { done: number; unknown: number; event: number } {
  const done = draft(db, 'k1', 'Sourdough starter schedule');
  beginAction(db, done);
  completeAction(db, done, { externalRef: 'd-1', undo: { draftId: 'd-1' } });
  const unknown = draft(db, 'k2', 'Rye loaf timing');
  beginAction(db, unknown);
  db.prepare("UPDATE action_ledger SET status = 'unknown' WHERE id = ?").run(unknown);
  const event = stage(db, 'k3', 'calendar.event', {
    summary: 'Knitting circle',
    start: '2026-12-01T18:00:00Z',
    end: '2026-12-01T19:00:00Z',
    description: `Bring yarn ${MARKER}`,
  });
  beginAction(db, event);
  completeAction(db, event, { externalRef: 'e-1' });
  const failed = draft(db, 'k4', 'Brioche notes');
  beginAction(db, failed);
  failAction(db, failed, 'boom');
  return { done, unknown, event };
}

test('list puts unknown first and prints the manual-check line once', () => {
  const db = freshDb();
  const ids = seed(db);
  const { code, out } = run(db, ['list']);
  assert.equal(code, 0);
  const lines = out.split('\n');
  assert.match(lines[0], new RegExp(`^#${ids.unknown}  gmail\\.draft  unknown  `));
  assert.match(lines[0], /to baker@example\.com \(\+2\)/);
  assert.match(lines[0], /Rye loaf timing/);
  const check =
    'needs a manual check: the call may or may not have gone through — look in Gmail or Calendar before retrying.';
  assert.equal(lines.filter((l) => l === check).length, 1);
  // newest first after the unknown row
  const order = lines.filter((l) => l.startsWith('#')).map((l) => Number(l.slice(1).split(' ')[0]));
  assert.deepEqual(order, [...order.slice(0, 1), ...order.slice(1).sort((a, b) => b - a)]);
  assert.ok(lines.some((l) => l.includes('calendar.event') && l.includes('Knitting circle')));
  closeDb(db);
});

test('list prints no manual-check line when nothing is unknown', () => {
  const db = freshDb();
  draft(db, 'a', 'Plain');
  const { out } = run(db, ['list']);
  assert.ok(!out.includes('needs a manual check'));
  closeDb(db);
});

test('list never prints a body or description', () => {
  const db = freshDb();
  seed(db);
  const { out } = run(db, ['list', '--limit', '200']);
  assert.ok(!out.includes(MARKER));
  closeDb(db);
});

test('--status done filters', () => {
  const db = freshDb();
  const ids = seed(db);
  const { code, out } = run(db, ['list', '--status', 'done']);
  assert.equal(code, 0);
  const rows = out.split('\n').filter((l) => l.startsWith('#'));
  assert.equal(rows.length, 2);
  assert.ok(rows.every((l) => l.includes('  done  ')));
  assert.ok(!out.includes(`#${ids.unknown} `));
  assert.ok(!out.includes('needs a manual check'));
  closeDb(db);
});

test('--limit caps the rows, unknown rows included in the cap', () => {
  const db = freshDb();
  seed(db);
  const { out } = run(db, ['list', '--limit=2']);
  assert.equal(out.split('\n').filter((l) => l.startsWith('#')).length, 2);
  closeDb(db);
});

test('bad --limit and --status values are usage errors', () => {
  const db = freshDb();
  seed(db);
  for (const argv of [
    ['list', '--limit', '0'],
    ['list', '--limit', '500'],
    ['list', '--limit', 'abc'],
    ['list', '--status', 'nonsense'],
    ['list', '--bogus'],
    ['list', 'extra'],
    ['frobnicate'],
    [],
  ]) {
    const r = run(db, argv);
    assert.notEqual(r.code, 0, argv.join(' '));
    assert.match(r.err, /usage|--limit|--status|unknown/i, argv.join(' '));
    assert.equal(r.out, '', argv.join(' '));
  }
  closeDb(db);
});

test('show prints the body for a draft row', () => {
  const db = freshDb();
  const ids = seed(db);
  const { code, out } = run(db, ['show', String(ids.done)]);
  assert.equal(code, 0);
  assert.ok(out.includes(MARKER));
  assert.match(out, /payload:/);
  assert.match(out, /undo:/);
  assert.match(out, /"draftId": "d-1"/);
  assert.match(out, /status: +done/);
  assert.match(out, /external_ref: +d-1/);
  closeDb(db);
});

test('show rejects a non-numeric or unknown id', () => {
  const db = freshDb();
  seed(db);
  const a = run(db, ['show', 'abc']);
  assert.notEqual(a.code, 0);
  assert.match(a.err, /id/i);
  const b = run(db, ['show', '999']);
  assert.notEqual(b.code, 0);
  assert.match(b.err, /no action #999/);
  const c = run(db, ['show']);
  assert.notEqual(c.code, 0);
  closeDb(db);
});

test('a subject with a newline and format characters prints on one line', () => {
  const db = freshDb();
  draft(db, 'nl', 'Line one\nLine two‮\r\u0007end');
  const { out } = run(db, ['list']);
  const rows = out.split('\n').filter((l) => l.startsWith('#'));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /Line one Line two end/);
  assert.ok(!/[\p{Cc}\p{Cf}]/u.test(out.replaceAll('\n', '')));
  closeDb(db);
});

test('long subjects clip to 60 characters', () => {
  const db = freshDb();
  draft(db, 'long', 'x'.repeat(200));
  const { out } = run(db, ['list']);
  assert.ok(out.includes(`${'x'.repeat(59)}…`));
  assert.ok(!out.includes('x'.repeat(60)));
  closeDb(db);
});

test('commands do not write to the database', () => {
  const db = freshDb();
  const ids = seed(db);
  const before = JSON.stringify(db.prepare('SELECT * FROM action_ledger ORDER BY id').all());
  run(db, ['list']);
  run(db, ['show', String(ids.unknown)]);
  const after = JSON.stringify(db.prepare('SELECT * FROM action_ledger ORDER BY id').all());
  assert.equal(after, before);
  closeDb(db);
});

test('show keeps the JSON on separate lines and escapes control and bidi characters in values', () => {
  const db = freshDb();
  const id = draft(db, 'k-esc', 'plain', 'line one\nline two‮evil\u0007bell');
  const { code, out } = run(db, ['show', String(id)]);
  assert.equal(code, 0);
  assert.ok(!out.includes('‮'), 'bidi override must not be printed raw');
  assert.ok(!out.includes('\u0007'), 'control character must not be printed raw');
  assert.ok(!out.includes('\\u000a'), "the pretty-printer's own newlines must stay newlines");
  assert.match(out, /line one\\nline two\\u202eevil\\u0007bell/);
  const lines = out.split('\n');
  assert.ok(lines.includes('  "to": ['), 'structure is multi-line');
  assert.ok(lines.some((l) => l.startsWith('  "body": "line one')));
  closeDb(db);
});
