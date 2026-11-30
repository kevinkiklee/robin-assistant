import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from './db.ts';
import { evidenceTrust, INTERNAL_SOURCES } from './evidence-trust.ts';
import { ingest } from './ingest.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';

const STRUCTURED = ['weather', 'finance_quote'];

function freshDb() {
  const db = openDb(':memory:');
  applyMigrations(db, allMigrations);
  return db;
}

function add(db: ReturnType<typeof freshDb>, kind: string, source: string, content = 'x'): number {
  return ingest(db, null, { kind, source, content }).eventId;
}

test('evidenceTrust: session event is trusted', () => {
  const db = freshDb();
  const id = add(db, 'session.captured', 'mailbox'); // first-party by kind, source irrelevant
  assert.equal(evidenceTrust(db, [id], STRUCTURED), 'trusted');
});

test('evidenceTrust: capture.* kind is trusted', () => {
  const db = freshDb();
  const id = add(db, 'capture.session', 'unknown-feed');
  assert.equal(evidenceTrust(db, [id], STRUCTURED), 'trusted');
});

test('evidenceTrust: structured source event is trusted', () => {
  const db = freshDb();
  const id = add(db, 'integration.weather.reading', 'weather');
  assert.equal(evidenceTrust(db, [id], STRUCTURED), 'trusted');
});

test('evidenceTrust: structured source is only trusted when listed', () => {
  const db = freshDb();
  const id = add(db, 'integration.weather.reading', 'weather');
  assert.equal(evidenceTrust(db, [id], []), 'untrusted');
});

test('evidenceTrust: internal source event is trusted', () => {
  const db = freshDb();
  const id = add(db, 'belief.update', 'belief');
  assert.equal(evidenceTrust(db, [id], []), 'trusted');
});

test('evidenceTrust: mail-like integration event is untrusted', () => {
  const db = freshDb();
  const id = add(db, 'integration.mailbox.message', 'mailbox');
  assert.equal(evidenceTrust(db, [id], STRUCTURED), 'untrusted');
});

test('evidenceTrust: mcp-sourced non-first-party event is untrusted', () => {
  const db = freshDb();
  const id = add(db, 'memory.remember', 'mcp');
  assert.equal(evidenceTrust(db, [id], STRUCTURED), 'untrusted');
  assert.equal(INTERNAL_SOURCES.has('mcp'), false);
});

test('evidenceTrust: session plus mail event is untrusted', () => {
  const db = freshDb();
  const a = add(db, 'session.captured', 'capture');
  const b = add(db, 'integration.mailbox.message', 'mailbox');
  assert.equal(evidenceTrust(db, [a, b], STRUCTURED), 'untrusted');
});

test('evidenceTrust: unknown source name is untrusted (default deny)', () => {
  const db = freshDb();
  const id = add(db, 'misc.note', 'never-heard-of-it');
  assert.equal(evidenceTrust(db, [id], STRUCTURED), 'untrusted');
});

test('evidenceTrust: unknown ids, empty or undefined give none', () => {
  const db = freshDb();
  assert.equal(evidenceTrust(db, [9999, 10000], STRUCTURED), 'none');
  assert.equal(evidenceTrust(db, [], STRUCTURED), 'none');
  assert.equal(evidenceTrust(db, undefined, STRUCTURED), 'none');
});

test('evidenceTrust: unresolved ids are ignored next to a trusted one', () => {
  const db = freshDb();
  const id = add(db, 'session.captured', 'capture');
  assert.equal(evidenceTrust(db, [id, 9999], STRUCTURED), 'trusted');
});

test('INTERNAL_SOURCES: excludes integration-style names', () => {
  for (const s of ['gmail', 'mailbox', 'google_calendar', 'weather', 'docs']) {
    assert.equal(INTERNAL_SOURCES.has(s), false, s);
  }
  assert.equal(INTERNAL_SOURCES.has('belief'), true);
});
