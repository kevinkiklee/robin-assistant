import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addEvent,
  freshDb,
  setupTestMetrics,
} from '../../brain/cognition/predictions/test-helpers.ts';
import { closeDb } from '../../brain/memory/db.ts';
import { dueDateLabel, proposalsText, specsText } from './predictions.ts';

test('predictions specs: lists spec’d open rows with a live reading once due', () => {
  // Built-in and fictional metrics only: operator extensions are not loaded, so the
  // result is the same with or without a user-data dir on the machine.
  setupTestMetrics();
  const db = freshDb();
  addEvent(db, 'integration.finance_quote.tick', '2026-03-10T12:10:00.000Z', {
    symbol: 'ACME',
    price: 33,
  });
  const ins = db.prepare(
    `INSERT INTO predictions (claim, confidence, deadline, spec) VALUES (?, ?, ?, ?)`,
  );
  ins.run(
    'due one',
    0.5,
    '2026-03-10',
    JSON.stringify({
      source: 'finance',
      metric: 'quote_price',
      key: 'ACME',
      op: '>=',
      threshold: 70,
    }),
  );
  ins.run(
    'future one',
    0.5,
    '2027-03-31',
    JSON.stringify({
      source: 'fitness',
      metric: 'readiness',
      op: '<',
      threshold: 60,
    }),
  );
  ins.run('no spec', 0.5, '2026-12-31', null);
  const out = specsText(db, new Date('2026-10-07T08:00:00Z'), () => 'Pacific/Kiritimati');
  assert.match(out, /Open predictions: 3 \(2 with a spec\)/);
  assert.match(out, /finance\.quote_price\[ACME\] >= 70 — reading 33/);
  // A date-only deadline is the operator's day as written, whatever the zone.
  assert.match(out, /fitness\.readiness < 60 — due 2027-03-31/);
  closeDb(db);
});

test('predictions specs: a datetime due date is shown in the operator zone, not UTC', () => {
  const at = '2027-03-31T02:30:00.000Z';
  const ms = Date.parse(at);
  assert.equal(
    dueDateLabel(at, ms, () => 'America/Los_Angeles'),
    '2027-03-30',
  );
  assert.equal(
    dueDateLabel(at, ms, () => 'UTC'),
    '2027-03-31',
  );
  assert.equal(
    dueDateLabel(at, ms, () => 'Asia/Tokyo'),
    '2027-03-31',
  );
  const endOfDay = Date.parse('2027-03-31T23:59:59.999Z');
  for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'UTC']) {
    assert.equal(
      dueDateLabel(' 2027-03-31 ', endOfDay, () => tz),
      '2027-03-31',
    );
  }
});

test('predictions specs --backfill: dry-run text says nothing was written', () => {
  const text = proposalsText(
    [
      {
        id: 1,
        claim: 'c1',
        deadline: null,
        spec: {
          source: 'finance',
          metric: 'quote_price',
          key: 'ACME',
          op: '<',
          threshold: 48,
          at: '2026-10-09',
        },
      },
      { id: 2, claim: 'c2', deadline: null, spec: null, error: 'unknown metric' },
      { id: 3, claim: 'c3', deadline: null, spec: null },
    ],
    null,
  );
  assert.match(
    text,
    /3 open spec-less prediction\(s\): 1 proposed, 1 rejected by validation, 1 left/,
  );
  assert.match(text, /#2 REJECTED: unknown metric/);
  assert.match(text, /Dry run — nothing written/);
  assert.match(proposalsText([], 0), /Applied: 0/);
});
