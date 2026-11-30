import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb, type RobinDb } from '../../memory/db.ts';
import { ingest } from '../../memory/ingest.ts';
import { allMigrations, applyMigrations } from '../../memory/migrations/index.ts';
import {
  followUpMatchesPrompt,
  followupsPolicyFor,
  normalizeFollowUpText,
  recordFollowUp,
  recordSessionFollowUp,
} from './followups.ts';
import { applyRecommendGate } from './gate.ts';
import {
  getRecommendation,
  insertRecommendation,
  listOpenRecommendations,
  listRecommendations,
} from './store.ts';

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-followups-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

// source_event_id is a real FK, so tests seed actual session events.
function seedEvent(db: RobinDb): number {
  return ingest(db, null, { kind: 'session.captured', source: 'test', content: 'session' }).eventId;
}

test('null, blank and over-long text write nothing', () => {
  const db = freshDb();
  for (const text of [null, '', '   ', 'x'.repeat(501)]) {
    assert.equal(recordFollowUp(db, { text, sessionEventId: 1, expiryDays: 14 }), null);
  }
  assert.equal(listRecommendations(db, { kind: 'all' }).length, 0);
  closeDb(db);
});

test('same follow-up from two sessions is one row', () => {
  const db = freshDb();
  const [s1, s2] = [seedEvent(db), seedEvent(db)];
  recordFollowUp(db, { text: 'Order the sourdough starter', sessionEventId: s1, expiryDays: 14 });
  const second = recordFollowUp(db, {
    text: 'Order the sourdough starter',
    sessionEventId: s2,
    expiryDays: 14,
  });
  assert.equal(second?.action, 'duplicate');
  assert.equal(listOpenRecommendations(db, { kind: 'followup' }).length, 1);
  closeDb(db);
});

test('expiry is now + expiryDays; row shape matches the spec', () => {
  const db = freshDb();
  const now = new Date('2026-03-01T12:00:00Z');
  const text = `  ${'a'.repeat(100)}  `;
  const r = recordFollowUp(db, { text, sessionEventId: seedEvent(db), expiryDays: 10, now });
  assert.equal(r?.action, 'inserted');
  const row = getRecommendation(db, (r as { id: number }).id);
  assert.equal(row?.kind, 'followup');
  assert.equal(row?.subject, 'a'.repeat(80));
  assert.equal(row?.claim, text.trim());
  assert.equal(row?.verdict, null);
  assert.equal(row?.domain, 'life_events');
  assert.equal(row?.confidence, 0.6);
  assert.equal(row?.expiresAt?.slice(0, 10), '2026-03-11');
  closeDb(db);
});

test('newlines, tabs and control characters collapse to one line; length checks the normalised text', () => {
  const db = freshDb();
  const r = recordFollowUp(db, {
    text: '  Knit the\nsecond \t sleeve\u0007 now \n',
    sessionEventId: seedEvent(db),
    expiryDays: 14,
  });
  const row = getRecommendation(db, (r as { id: number }).id);
  assert.equal(row?.claim, 'Knit the second sleeve now');
  assert.equal(row?.subject, 'Knit the second sleeve now');
  const padded = `${'x'.repeat(500)}\n\n   `;
  assert.notEqual(
    recordFollowUp(db, { text: padded, sessionEventId: seedEvent(db), expiryDays: 14 }),
    null,
  );
  closeDb(db);
});

test('a first word longer than 80 characters is cut at 80', () => {
  const db = freshDb();
  const text = `${'k'.repeat(90)} purl`;
  const r = recordFollowUp(db, { text, sessionEventId: seedEvent(db), expiryDays: 14 });
  assert.equal(getRecommendation(db, (r as { id: number }).id)?.subject, 'k'.repeat(80));
  closeDb(db);
});

test('followupsPolicyFor: reads policies.yaml, falls back to defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-followups-policy-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  assert.equal(followupsPolicyFor(undefined).enabled, true, 'no user data → defaults');
  assert.equal(followupsPolicyFor(dir).enabled, true, 'no policies file → defaults');
  writeFileSync(join(dir, 'config', 'policies.yaml'), 'followups:\n  enabled: false\n');
  assert.equal(followupsPolicyFor(dir).enabled, false);
  writeFileSync(join(dir, 'config', 'policies.yaml'), 'followups: [not, a, map\n');
  assert.equal(followupsPolicyFor(dir).enabled, true, 'unreadable policies → defaults');
});

test('format characters are stripped before whitespace collapses', () => {
  const db = freshDb();
  const r = recordFollowUp(db, {
    text: 'Block​ the ‮shawl‬ on \u{E0041}Sunday',
    sessionEventId: seedEvent(db),
    expiryDays: 14,
  });
  const row = getRecommendation(db, (r as { id: number }).id);
  assert.equal(row?.claim, 'Block the shawl on Sunday');
  assert.equal(normalizeFollowUpText('a ​ b'), 'a b');
  closeDb(db);
});

test('the subject is cut at the last word boundary at or before 80 characters', () => {
  const db = freshDb();
  const words =
    'Cast on the cabled cardigan in aran weight wool and swatch carefully for gauge before the weekend';
  assert.ok(words.length > 80);
  const r = recordFollowUp(db, { text: words, sessionEventId: seedEvent(db), expiryDays: 14 });
  const subject = getRecommendation(db, (r as { id: number }).id)?.subject ?? '';
  assert.ok(subject.length <= 80);
  assert.ok(words.startsWith(subject));
  assert.equal(words[subject.length], ' ', 'cut lands on a word boundary');
  assert.equal(
    subject,
    'Cast on the cabled cardigan in aran weight wool and swatch carefully for gauge',
  );
  closeDb(db);
});

test('followUpMatchesPrompt: proportional distinctive-token match', () => {
  // 8 distinctive tokens: merino yarn circular needles stitch markers blocking mats.
  const eight = 'Order merino yarn circular needles stitch markers blocking mats';
  assert.equal(
    followUpMatchesPrompt(eight, 'where are my needles, the blocking mats and the merino?'),
    true,
    '4 of 8',
  );
  assert.equal(followUpMatchesPrompt(eight, 'need more merino'), false, '1 of 8');
  assert.equal(followUpMatchesPrompt(eight, 'merino needles and mats'), false, '3 of 8');
  // 2 distinctive tokens: frog, sweater — both required.
  assert.equal(followUpMatchesPrompt('Frog the sweater', 'should I frog it?'), false);
  assert.equal(followUpMatchesPrompt('Frog the sweater', 'the sweater I meant to frog'), true);
  // The old literal test still matches on its own.
  assert.equal(followUpMatchesPrompt('Frog the sweater', 'ok, frog the sweater now'), true);
});

test('a follow-up with a rec subject is its own row; the rec is untouched', () => {
  const db = freshDb();
  const { id: recId } = insertRecommendation(db, {
    subject: 'Order the sourdough starter',
    claim: 'buy it',
    verdict: null,
    domain: 'life_events',
  });
  const r = recordFollowUp(db, {
    text: 'Order the sourdough starter',
    sessionEventId: seedEvent(db),
    expiryDays: 14,
  });
  assert.equal(r?.action, 'inserted');
  const rec = getRecommendation(db, recId);
  assert.equal(rec?.status, 'open');
  assert.doesNotMatch(rec?.evidence ?? '', /re-recommended/);
  closeDb(db);
});

test('a rec overlapping an open follow-up does not supersede it', () => {
  const db = freshDb();
  const fu = recordFollowUp(db, {
    text: 'Order the sourdough starter',
    sessionEventId: seedEvent(db),
    expiryDays: 14,
  });
  const r = applyRecommendGate(db, {
    subject: 'Order the sourdough starter',
    claim: 'worth it',
    verdict: 'buy',
    domain: 'life_events',
  });
  assert.equal(r.action, 'inserted');
  assert.equal(getRecommendation(db, (fu as { id: number }).id)?.status, 'open');
  closeDb(db);
});

test('recordSessionFollowUp: followUp yields one row sourced to the session; null yields none', () => {
  const db = freshDb();
  const policy = { enabled: true, expiryDays: 14 };
  const ev = seedEvent(db);
  recordSessionFollowUp(db, ev, { followUp: null }, policy);
  assert.equal(listRecommendations(db, { kind: 'all' }).length, 0);
  recordSessionFollowUp(db, ev, { followUp: 'Knit the second sleeve' }, policy);
  const rows = listRecommendations(db, { kind: 'followup' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceEventId, ev);
  closeDb(db);
});

test('recordSessionFollowUp: policy off writes nothing', () => {
  const db = freshDb();
  recordSessionFollowUp(
    db,
    1,
    { followUp: 'Knit the second sleeve' },
    { enabled: false, expiryDays: 14 },
  );
  assert.equal(listRecommendations(db, { kind: 'all' }).length, 0);
  closeDb(db);
});

test('recordSessionFollowUp: a failure is swallowed', () => {
  const db = freshDb();
  closeDb(db);
  assert.doesNotThrow(() =>
    recordSessionFollowUp(
      db,
      1,
      { followUp: 'Knit the second sleeve' },
      { enabled: true, expiryDays: 14 },
    ),
  );
});
