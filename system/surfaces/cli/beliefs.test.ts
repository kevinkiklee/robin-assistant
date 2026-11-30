import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  insertBeliefCandidate,
  listBeliefCandidates,
} from '../../brain/memory/belief-candidate.ts';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import type { WriteOrigin } from '../../brain/memory/origin.ts';
import { runPromote, runReject, runTriage, runTriageArgs } from './beliefs.ts';

/** The operator's interactive terminal; tests inject it instead of reading real TTYs. */
const LOCAL: WriteOrigin = 'local';

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-cli-beliefs-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function seed(db: RobinDb, n: number, ageDays: number, hold?: 'operator'): number[] {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) {
    const { id } = insertBeliefCandidate(db, {
      topic: `knitting.pattern.n${i}${hold ? 'h' : ''}a${ageDays}`,
      claim: `Knits pattern number ${i} in merino${hold ? ' held' : ''} (${ageDays})`,
      ...(hold ? { hold } : {}),
    });
    db.prepare(`UPDATE belief_candidates SET created_at = datetime('now', ?) WHERE id = ?`).run(
      `-${ageDays} days`,
      id,
    );
    ids.push(id);
  }
  return ids;
}

const pending = (db: RobinDb) => listBeliefCandidates(db, { status: 'pending' }).length;

test('triage dry run prints count + first 10 rows and writes nothing', () => {
  const db = freshDb();
  seed(db, 12, 40);
  const r = runTriage(db, null, { olderThanDays: 30, reject: true }, LOCAL);
  assert.equal(r.exitCode, 0);
  assert.match(r.lines[0], /12 candidates/);
  assert.equal(r.lines.filter((l) => l.startsWith('  #')).length, 10);
  assert.equal(pending(db), 12);
  closeDb(db);
});

test('triage --apply rejects exactly the selected rows', () => {
  const db = freshDb();
  seed(db, 3, 40);
  const [heldId] = seed(db, 1, 40, 'operator');
  const [young] = seed(db, 1, 3);
  const r = runTriage(
    db,
    null,
    { olderThanDays: 30, reject: true, held: true, apply: true },
    LOCAL,
  );
  assert.equal(r.exitCode, 0);
  const rest = listBeliefCandidates(db, { status: 'pending' }).map((c) => c.id);
  assert.ok(!rest.includes(heldId), 'held row rejected');
  assert.equal(rest.length, 4, 'unheld and young rows untouched');
  assert.ok(rest.includes(young));

  runTriage(db, null, { olderThanDays: 30, reject: true, apply: true }, LOCAL);
  assert.deepEqual(
    listBeliefCandidates(db, { status: 'pending' }).map((c) => c.id),
    [young],
  );
  closeDb(db);
});

test('triage without --reject exits non-zero and writes nothing', () => {
  const db = freshDb();
  seed(db, 2, 40);
  const r = runTriage(db, null, { olderThanDays: 30, reject: false, apply: true }, LOCAL);
  assert.notEqual(r.exitCode, 0);
  assert.match(r.lines.join('\n'), /usage/i);
  assert.equal(pending(db), 2);
  closeDb(db);
});

// ── argument parsing: bad input is a usage error and writes nothing ────────

function snapshot(db: RobinDb): string {
  return JSON.stringify(
    db.prepare(`SELECT id, status, resolved_at FROM belief_candidates ORDER BY id`).all(),
  );
}

test('triage args: bad --older-than values are usage errors with --apply, nothing written', () => {
  const bad: string[][] = [
    ['--older-than='],
    ['--older-than', ''],
    ['--older-than', ' '],
    ['--older-than', ' 7'],
    ['--older-than=abc'],
    ['--older-than=0'],
    ['--older-than=-5'],
    ['--older-than=1.5'],
    ['--older-than'],
    [],
  ];
  for (const flags of bad) {
    const db = freshDb();
    seed(db, 3, 40);
    const before = snapshot(db);
    const r = runTriageArgs(db, null, [...flags, '--reject', '--apply'], LOCAL);
    assert.notEqual(r.exitCode, 0, JSON.stringify(flags));
    assert.match(r.lines.join('\n'), /usage/i, JSON.stringify(flags));
    assert.equal(snapshot(db), before, JSON.stringify(flags));
    closeDb(db);
  }
});

test('triage args: empty or unknown --provenance, misspelt or stray flags are usage errors', () => {
  const bad: string[][] = [
    ['--provenance='],
    ['--provenance', ''],
    ['--provenance=bogus'],
    ['--provenence', 'inferred'],
    ['--provenence=inferred'],
    ['--hold'],
    ['stray'],
  ];
  for (const flags of bad) {
    const db = freshDb();
    seed(db, 3, 40);
    const before = snapshot(db);
    const r = runTriageArgs(
      db,
      null,
      ['--older-than', '30', ...flags, '--reject', '--apply'],
      LOCAL,
    );
    assert.notEqual(r.exitCode, 0, JSON.stringify(flags));
    assert.match(r.lines.join('\n'), /usage/i, JSON.stringify(flags));
    assert.equal(snapshot(db), before, JSON.stringify(flags));
    closeDb(db);
  }
});

test('triage args: --held and --provenance compose', () => {
  const db = freshDb();
  const mk = (
    topic: string,
    hold: 'operator' | undefined,
    provenance: 'inferred' | 'first-party',
  ) => {
    const { id } = insertBeliefCandidate(db, {
      topic,
      claim: `Claim for ${topic}`,
      provenance,
      ...(hold ? { hold } : {}),
    });
    db.prepare(
      `UPDATE belief_candidates SET created_at = datetime('now','-40 days') WHERE id = ?`,
    ).run(id);
    return id;
  };
  const heldInferred = mk('baking.a.one', 'operator', 'inferred');
  const heldFirst = mk('baking.a.two', 'operator', 'first-party');
  const looseInferred = mk('baking.a.three', undefined, 'inferred');
  const r = runTriageArgs(
    db,
    null,
    ['--older-than=30', '--provenance', 'inferred', '--held', '--reject', '--apply'],
    LOCAL,
  );
  assert.equal(r.exitCode, 0, r.lines.join('\n'));
  const left = listBeliefCandidates(db, { status: 'pending' })
    .map((c) => c.id)
    .sort();
  assert.deepEqual(left, [heldFirst, looseInferred].sort());
  assert.ok(!left.includes(heldInferred));
  closeDb(db);
});

const statusOf = (db: RobinDb, id: number) =>
  (db.prepare(`SELECT status FROM belief_candidates WHERE id = ?`).get(id) as { status: string })
    .status;

function heldRow(db: RobinDb): number {
  return insertBeliefCandidate(db, {
    topic: 'knitting.yarn.weight',
    claim: 'Prefers worsted weight merino for scarves',
    hold: 'operator',
  }).id;
}

test('promote: a held row is accepted from a local origin and prints the event id', () => {
  const db = freshDb();
  const id = heldRow(db);
  const r = runPromote(db, null, id, LOCAL);
  assert.equal(r.exitCode, 0);
  assert.equal(statusOf(db, id), 'promoted');
  assert.match(r.lines.join('\n'), /Promoted candidate #\d+ → belief event \d+\./);
  closeDb(db);
});

test('promote: a held row is refused for an agent origin, non-zero, row still pending', () => {
  const db = freshDb();
  const id = heldRow(db);
  const r = runPromote(db, null, id, 'agent');
  assert.equal(r.exitCode, 1);
  assert.equal(statusOf(db, id), 'pending');
  const out = r.lines.join('\n');
  assert.doesNotMatch(out, /Promoted/);
  assert.match(out, /operator-only.*interactive terminal or the dashboard/);
  closeDb(db);
});

const beliefEvents = (db: RobinDb) =>
  (
    db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'belief.update'`).get() as {
      n: number;
    }
  ).n;

test('promote: an unheld row is refused for an agent origin, nothing written', () => {
  const db = freshDb();
  const { id } = insertBeliefCandidate(db, { topic: 'knitting.needle', claim: 'Uses 4mm needles' });
  const r = runPromote(db, null, id, 'agent');
  assert.equal(r.exitCode, 1);
  assert.match(r.lines.join('\n'), /operator-only.*interactive terminal or the dashboard/);
  assert.equal(statusOf(db, id), 'pending');
  assert.equal(beliefEvents(db), 0);
  closeDb(db);
});

test('promote: an unheld row promotes from a local origin', () => {
  const db = freshDb();
  const { id } = insertBeliefCandidate(db, { topic: 'knitting.needle', claim: 'Uses 4mm needles' });
  const r = runPromote(db, null, id, LOCAL);
  assert.equal(r.exitCode, 0, r.lines.join('\n'));
  assert.equal(statusOf(db, id), 'promoted');
  assert.equal(beliefEvents(db), 1);
  closeDb(db);
});

test('reject: a held row is refused for an agent origin, accepted for local', () => {
  const db = freshDb();
  const id = heldRow(db);
  const refused = runReject(db, null, id, 'agent');
  assert.equal(refused.exitCode, 1);
  assert.match(refused.lines.join('\n'), /interactive terminal or the dashboard/);
  assert.equal(statusOf(db, id), 'pending');
  const ok = runReject(db, null, id, LOCAL);
  assert.equal(ok.exitCode, 0);
  assert.equal(statusOf(db, id), 'rejected');
  closeDb(db);
});

test('reject: an unheld row is rejected from any origin', () => {
  const db = freshDb();
  const { id } = insertBeliefCandidate(db, { topic: 'knitting.needle', claim: 'Uses 4mm needles' });
  assert.equal(runReject(db, null, id, 'agent').exitCode, 0);
  assert.equal(statusOf(db, id), 'rejected');
  closeDb(db);
});

test('triage: an agent origin skips held rows, says so, and rejects the unheld ones', () => {
  const db = freshDb();
  const loose = seed(db, 2, 40);
  const held = seed(db, 1, 40, 'operator');
  const r = runTriage(db, null, { olderThanDays: 30, reject: true, apply: true }, 'agent');
  assert.equal(r.exitCode, 0, r.lines.join('\n'));
  assert.match(r.lines.join('\n'), /Skipping 1 held — .*interactive terminal or the dashboard/);
  assert.match(r.lines.join('\n'), /Rejected 2, failed 0/);
  for (const id of loose) assert.equal(statusOf(db, id), 'rejected');
  assert.equal(statusOf(db, held[0] as number), 'pending');
  closeDb(db);
});
