import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb, type RobinDb } from '../../memory/db.ts';
import { isPersonalDomain } from '../../memory/domains.ts';
import { ingest } from '../../memory/ingest.ts';
import { allMigrations, applyMigrations } from '../../memory/migrations/index.ts';
import {
  careerScout,
  loadScoutConfigs,
  SCOUT_CONFIGS,
  socialScout,
  travelScout,
} from './configs.ts';

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-scout-configs-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

const NOW = new Date('2027-03-01T12:00:00Z');
/** Inside every scout's lookback window relative to NOW. */
const FRESH_TS = '2027-02-27T00:00:00.000Z';
/** Outside every scout's lookback window relative to NOW. */
const OLD_TS = '2026-12-15T00:00:00.000Z';

/** Seed one event with a pinned ts (ingest stamps the current time). */
function seedEvent(
  db: RobinDb,
  input: { kind: string; source: string; payload: Record<string, unknown>; ts?: string },
): void {
  const { eventId } = ingest(db, null, {
    kind: input.kind,
    source: input.source,
    payload: input.payload,
  });
  db.prepare(`UPDATE events SET ts = ? WHERE id = ?`).run(input.ts ?? FRESH_TS, eventId);
}

// ---------------------------------------------------------------------------
// Registry shape + extension loading
// ---------------------------------------------------------------------------

test('scout configs: built-in configs use core sources and real PERSONAL_DOMAINS members', () => {
  const ids = SCOUT_CONFIGS.map((c) => c.id).sort();
  assert.deepEqual(ids, ['career', 'social', 'travel']);
  for (const c of SCOUT_CONFIGS) {
    assert.ok(isPersonalDomain(c.domain), `${c.id} domain '${c.domain}' is a real domain`);
    assert.ok(c.sources.length > 0, `${c.id} has sources`);
    assert.ok(c.guidance.trim().length > 0, `${c.id} has guidance`);
  }
  assert.equal(careerScout.domain, 'career');
  assert.equal(socialScout.domain, 'relationships');
  assert.equal(travelScout.domain, 'travel');
});

test('scout configs: built-in sources match shipped core integrations', () => {
  assert.deepEqual(
    travelScout.sources.map((s) => s.source),
    ['google_calendar', 'weather'],
  );
  assert.deepEqual(
    careerScout.sources.map((s) => s.source),
    ['gmail'],
  );
  assert.deepEqual(
    socialScout.sources.map((s) => s.source),
    ['google_calendar'],
  );
});

test('loadScoutConfigs merges user extension scouts and overrides matching ids', () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'robin-scouts-empty-'));
  assert.deepEqual(
    loadScoutConfigs(emptyDir)
      .map((c) => c.id)
      .sort(),
    ['career', 'social', 'travel'],
  );

  const extDir = mkdtempSync(join(tmpdir(), 'robin-scouts-ext-'));
  mkdirSync(join(extDir, 'extensions', 'scouts'), { recursive: true });
  writeFileSync(
    join(extDir, 'extensions', 'scouts', 'index.js'),
    `export const USER_SCOUTS = [
      {
        id: 'finance',
        domain: 'finance',
        sources: [{ source: 'ledger', maxAgeDays: 7 }],
        digest: () => 'custom finance digest',
        guidance: 'Check recurring charges.',
      },
      {
        id: 'social',
        domain: 'relationships',
        sources: [{ source: 'google_calendar', maxAgeDays: 14 }, { source: 'clubs', maxAgeDays: 14 }],
        digest: () => 'custom social digest',
        guidance: 'Check meetups.',
      },
    ];\n`,
  );
  const merged = loadScoutConfigs(extDir);
  assert.deepEqual(merged.map((c) => c.id).sort(), ['career', 'finance', 'social', 'travel']);
  const social = merged.find((c) => c.id === 'social');
  assert.deepEqual(
    social?.sources.map((s) => s.source),
    ['google_calendar', 'clubs'],
  );
});

test('scout configs: travel guidance demands explicit expiresAt (windowed items)', () => {
  assert.match(travelScout.guidance, /expiresAt/);
});

test('scout configs: every built-in digest returns null on an empty DB', () => {
  const db = freshDb();
  for (const c of SCOUT_CONFIGS) {
    const allSources = c.sources.map((s) => s.source);
    assert.equal(c.digest(db, NOW, allSources), null, `${c.id} digest null on empty DB`);
  }
  closeDb(db);
});

// ---------------------------------------------------------------------------
// travel
// ---------------------------------------------------------------------------

function seedCalendarEvent(
  db: RobinDb,
  overrides: Partial<{
    id: string;
    summary: string;
    start: string;
    location: string;
    status: string;
    attendees: number;
  }> = {},
): void {
  seedEvent(db, {
    kind: 'integration.google_calendar.event',
    source: 'google_calendar',
    payload: {
      id: overrides.id ?? `cal-${Math.random().toString(36).slice(2)}`,
      summary: overrides.summary ?? 'Board game night — TENTATIVE',
      start: overrides.start ?? '2027-03-06T09:00:00-05:00',
      end: '2027-03-06T17:00:00-05:00',
      location: overrides.location,
      attendees: overrides.attendees ?? 0,
      status: overrides.status ?? 'confirmed',
    },
  });
}

test('travel digest: next-30d calendar items + season note; cancelled/past excluded; re-emits deduped', () => {
  const db = freshDb();
  seedCalendarEvent(db, {
    id: 'games',
    summary: 'Board game night — TENTATIVE',
    start: '2027-03-06T09:00:00-05:00',
    location: 'Rook & Pawn Café',
  });
  // Re-emit of the SAME calendar event (changed time) — newest emission must win, once.
  seedCalendarEvent(db, {
    id: 'games',
    summary: 'Board game night — Rook & Pawn Café',
    start: '2027-03-06T13:30:00-05:00',
    location: 'Rook & Pawn Café',
  });
  seedCalendarEvent(db, { id: 'past', summary: 'Past thing', start: '2027-02-20T10:00:00-05:00' });
  seedCalendarEvent(db, {
    id: 'gone',
    summary: 'Cancelled thing',
    start: '2027-03-10T10:00:00-05:00',
    status: 'cancelled',
  });
  seedCalendarEvent(db, {
    id: 'far',
    summary: 'Beyond thirty days',
    start: '2027-04-20T10:00:00-04:00',
  });
  seedEvent(db, {
    kind: 'weather.current',
    source: 'weather',
    payload: { kind: 'current', location: 'Cedarvale', temp_f: 58.0, desc: 'overcast' },
  });

  const digest = travelScout.digest(db, NOW, ['google_calendar', 'weather']);
  assert.ok(digest);
  assert.match(digest, /Board game night — Rook & Pawn Café/, 'newest re-emit wins');
  assert.ok(!digest.includes('TENTATIVE'), 'superseded emission of the same event dropped');
  assert.ok(!digest.includes('Past thing'), 'past items excluded');
  assert.ok(!digest.includes('Cancelled thing'), 'cancelled items excluded');
  assert.ok(!digest.includes('Beyond thirty days'), 'items past 30d excluded');
  assert.match(digest, /Cedarvale/, 'weather context rendered');
  assert.match(digest, /spring/i, 'season note rendered');
  closeDb(db);
});

test('travel digest: weather omitted when stale; null without upcoming calendar items', () => {
  const db = freshDb();
  seedCalendarEvent(db, { id: 'games', start: '2027-03-06T09:00:00-05:00' });
  seedEvent(db, {
    kind: 'weather.current',
    source: 'weather',
    payload: { kind: 'current', location: 'Cedarvale', temp_f: 58.0, desc: 'overcast' },
  });

  const noWeather = travelScout.digest(db, NOW, ['google_calendar']);
  assert.ok(noWeather);
  assert.ok(!noWeather.includes('Cedarvale'), 'stale weather source not rendered');

  // Weather alone is context, not a travel signal — no calendar items → null.
  const db2 = freshDb();
  seedEvent(db2, {
    kind: 'weather.current',
    source: 'weather',
    payload: { kind: 'current', location: 'Cedarvale', temp_f: 58.0, desc: 'overcast' },
  });
  assert.equal(travelScout.digest(db2, NOW, ['google_calendar', 'weather']), null);
  closeDb(db);
  closeDb(db2);
});

// ---------------------------------------------------------------------------
// career — privacy hard rule: subjects + sender-domains with counts, NEVER bodies
// ---------------------------------------------------------------------------

const BODY_SENTINEL = 'CONFIDENTIAL-BODY-TEXT-DO-NOT-RENDER';

function seedGmail(
  db: RobinDb,
  overrides: Partial<{ from: string; subject: string; ts: string }> = {},
): void {
  seedEvent(db, {
    kind: 'integration.gmail.message',
    source: 'gmail',
    payload: {
      id: Math.random().toString(36).slice(2),
      threadId: Math.random().toString(36).slice(2),
      from: overrides.from ?? '"Amazon.com" <auto-confirm@amazon.com>',
      subject: overrides.subject ?? 'Ordered: 1 Kitchen item',
      // Defensive fixtures: the live gmail integration stores ONLY {id, threadId,
      // from, subject}, but if a future integration change ever adds body-ish
      // fields, the digest must STILL never render them.
      body: BODY_SENTINEL,
      snippet: BODY_SENTINEL,
      bodyText: BODY_SENTINEL,
    },
    ts: overrides.ts,
  });
}

test('career digest: sender-domains + subjects with counts — and NEVER body text', () => {
  const db = freshDb();
  seedGmail(db, { subject: 'Ordered: 1 Kitchen item' });
  seedGmail(db, { subject: 'Delivered: 1 Home item' });
  seedGmail(db, {
    from: 'Riley <riley@example.org>',
    subject: 'quillnote PR review — routing rules',
  });
  seedGmail(db, { from: 'Old Sender <old@stale.example>', subject: 'Ancient thing', ts: OLD_TS });

  const digest = careerScout.digest(db, NOW, ['gmail']);
  assert.ok(digest);
  assert.match(digest, /amazon\.com ×2/, 'sender-domain grouped with count');
  assert.match(digest, /example\.org ×1/, 'second sender-domain counted');
  assert.match(digest, /Ordered: 1 Kitchen item/, 'subject text rendered');
  assert.match(digest, /quillnote PR review — routing rules/, 'subject text rendered');
  assert.ok(!digest.includes('stale.example'), 'messages outside 14d excluded');
  // The privacy hard rule.
  assert.ok(!digest.includes(BODY_SENTINEL), 'body text is NEVER rendered');
  closeDb(db);
});

test('career digest: null when no gmail messages fall inside the window', () => {
  const db = freshDb();
  seedGmail(db, { ts: OLD_TS });
  assert.equal(careerScout.digest(db, NOW, ['gmail']), null);
  closeDb(db);
});

// ---------------------------------------------------------------------------
// social
// ---------------------------------------------------------------------------

test('social digest: upcoming calendar items with attendee count; empty → null', () => {
  const db = freshDb();
  seedCalendarEvent(db, {
    id: 'dinner',
    summary: 'Dinner with Riley',
    start: '2027-03-04T19:00:00-05:00',
    attendees: 2,
  });

  const digest = socialScout.digest(db, NOW, ['google_calendar']);
  assert.ok(digest);
  assert.match(digest, /Dinner with Riley/);
  assert.match(digest, /2 attendees/, 'attendee count rendered for social reading');

  const db2 = freshDb();
  assert.equal(socialScout.digest(db2, NOW, ['google_calendar']), null);
  closeDb(db);
  closeDb(db2);
});
