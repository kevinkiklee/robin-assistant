import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { resolveUserDataDir } from '../../../lib/paths.ts';
import type { RobinDb } from '../../memory/db.ts';
import type { ScoutConfig } from './types.ts';

/**
 * Domain Scouts (value-loops W4) — built-in scout configs + optional user extensions.
 * Design ref: docs/design/2026-08-10-value-loops-plan-3-scouts.md (Task 4);
 * spec docs/design/2026-08-10-value-loops-redesign.md §6.
 *
 * Built-in scouts read only core shipped integrations (google_calendar, weather, gmail).
 * Operator-specific scouts for user-data extensions (e.g. finance ledgers, health wearables,
 * extra social discovery feeds) live in the gitignored `user-data/extensions/scouts/index.ts`
 * (exporting `USER_SCOUTS: ScoutConfig[]`) and are merged by {@link loadScoutConfigs}.
 *
 * Each digest is bounded, deterministic SQL over `events`: raw rows are capped, output is
 * compact per-line text, and `null` means "nothing worth scanning" (the engine skips the
 * pass — and the LLM spend — entirely). Digests receive `freshSources` from the engine's
 * freshness rule and must render ONLY those sources' sections.
 *
 * Domain notes (PERSONAL_DOMAINS is a closed set — never extended from here):
 * - career → `career`
 * - social → `relationships` (social plans, occasions, and group outings are relationship upkeep).
 */

/** Max sender-domain groups in the career digest. */
const MAX_SENDER_DOMAINS = 15;
/** Max distinct subjects rendered per sender-domain in the career digest. */
const MAX_SUBJECTS_PER_DOMAIN = 5;
/** Max rendered length of one gmail subject. */
const MAX_SUBJECT_CHARS = 80;
/** Raw gmail rows scanned per pass. */
const MAX_GMAIL_ROWS = 800;
/** Max upcoming calendar lines rendered (travel + social). */
const MAX_CALENDAR_LINES = 30;

function iso(now: Date): string {
  return now.toISOString();
}

// ---------------------------------------------------------------------------
// shared: upcoming calendar items (travel + social read the same stream)
// ---------------------------------------------------------------------------

interface CalendarItem {
  summary: string | null;
  start: string | null;
  location: string | null;
  attendees: number | null;
}

/**
 * Next-30d calendar items from `integration.google_calendar.event` (the kind the
 * behavioral-signal allowlist and the brief's calendarItems read). The integration
 * re-emits an event row whenever a calendar entry CHANGES, so rows are deduped by
 * payload.id with the newest emission winning; cancelled items are dropped.
 */
function upcomingCalendarItems(db: RobinDb, now: Date): CalendarItem[] {
  const rows = db
    .prepare(
      `SELECT json_extract(payload, '$.id') AS eid,
              json_extract(payload, '$.summary') AS summary,
              json_extract(payload, '$.start') AS start,
              json_extract(payload, '$.location') AS location,
              json_extract(payload, '$.attendees') AS attendees,
              json_extract(payload, '$.status') AS status
         FROM events
        WHERE source = 'google_calendar' AND kind = 'integration.google_calendar.event'
          AND datetime(json_extract(payload, '$.start')) >= datetime(?)
          AND datetime(json_extract(payload, '$.start')) < datetime(?, '+30 days')
        ORDER BY id ASC
        LIMIT 200`,
    )
    .all(iso(now), iso(now)) as Array<CalendarItem & { eid: string | null; status: string | null }>;
  const byId = new Map<string, CalendarItem & { status: string | null }>();
  for (const r of rows) byId.set(r.eid ?? `row-${byId.size}`, r); // newest emission wins
  return [...byId.values()]
    .filter((r) => r.status !== 'cancelled')
    .sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''))
    .slice(0, MAX_CALENDAR_LINES);
}

function calendarLine(item: CalendarItem, withAttendees: boolean): string {
  const when = (item.start ?? '').slice(0, 16).replace('T', ' ');
  const bits = [item.location ? `@ ${item.location}` : null];
  if (withAttendees && (item.attendees ?? 0) > 0) bits.push(`${item.attendees} attendees`);
  const suffix = bits.filter(Boolean).join('; ');
  return `- ${when} ${item.summary ?? '(untitled)'}${suffix ? ` (${suffix})` : ''}`;
}

// ---------------------------------------------------------------------------
// travel
// ---------------------------------------------------------------------------

const SEASONS = [
  'winter',
  'winter',
  'spring',
  'spring',
  'spring',
  'summer',
  'summer',
  'summer',
  'fall',
  'fall',
  'fall',
  'winter',
] as const;

function travelDigest(db: RobinDb, now: Date, freshSources: string[]): string | null {
  // Calendar items are the travel signal; weather is context only — without at
  // least one upcoming item there is nothing to scout, so the pass skips.
  if (!freshSources.includes('google_calendar')) return null;
  const items = upcomingCalendarItems(db, now);
  if (items.length === 0) return null;

  const sections = [`Calendar, next 30d:\n${items.map((i) => calendarLine(i, false)).join('\n')}`];

  if (freshSources.includes('weather')) {
    const w = db
      .prepare(
        `SELECT json_extract(payload, '$.location') AS location,
                json_extract(payload, '$.temp_f') AS tempF,
                json_extract(payload, '$.desc') AS desc
           FROM events
          WHERE source = 'weather' AND kind = 'weather.current'
          ORDER BY id DESC LIMIT 1`,
      )
      .get() as { location: string | null; tempF: number | null; desc: string | null } | undefined;
    const season = SEASONS[now.getUTCMonth()];
    if (w) {
      sections.push(
        `Now in ${w.location ?? 'town'}: ${w.tempF ?? '?'}°F, ${w.desc ?? '?'}. Season: ${season}.`,
      );
    }
  }

  return sections.join('\n\n');
}

export const travelScout: ScoutConfig & { id: 'travel' } = {
  id: 'travel',
  domain: 'travel',
  sources: [
    { source: 'google_calendar', maxAgeDays: 14 },
    { source: 'weather', maxAgeDays: 7 },
  ],
  digest: travelDigest,
  guidance:
    'Look for: prep windows opening before booked trips (gear, permits, reservations), booking/permit deadlines approaching, and seasonal windows worth acting on. Every candidate here is time-windowed — ALWAYS set an explicit expiresAt.',
};

// ---------------------------------------------------------------------------
// career — privacy hard rule: render SUBJECTS and sender-domains with counts,
// NEVER body text. The SQL selects only $.from and $.subject; no other payload
// field ever reaches the render.
// ---------------------------------------------------------------------------

function senderDomain(from: string): string | null {
  const m = /@([A-Za-z0-9][A-Za-z0-9.-]*)/.exec(from);
  return m ? m[1].toLowerCase().replace(/\.+$/, '') : null;
}

function careerDigest(db: RobinDb, now: Date, _freshSources: string[]): string | null {
  const cutoff = new Date(now.getTime() - 14 * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT json_extract(payload, '$.from') AS sender,
              json_extract(payload, '$.subject') AS subject
         FROM events
        WHERE source = 'gmail' AND kind = 'integration.gmail.message' AND ts >= ?
        ORDER BY id DESC
        LIMIT ?`,
    )
    .all(cutoff, MAX_GMAIL_ROWS) as Array<{ sender: string | null; subject: string | null }>;
  if (rows.length === 0) return null;

  const byDomain = new Map<string, { count: number; subjects: string[] }>();
  for (const r of rows) {
    const domain = r.sender ? senderDomain(r.sender) : null;
    if (!domain) continue;
    const entry = byDomain.get(domain) ?? { count: 0, subjects: [] };
    entry.count += 1;
    const subject = (r.subject ?? '').trim().slice(0, MAX_SUBJECT_CHARS);
    if (
      subject &&
      entry.subjects.length < MAX_SUBJECTS_PER_DOMAIN &&
      !entry.subjects.includes(subject)
    ) {
      entry.subjects.push(subject);
    }
    byDomain.set(domain, entry);
  }
  if (byDomain.size === 0) return null;

  const lines = [...byDomain.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, MAX_SENDER_DOMAINS)
    .map(([domain, e]) => `- ${domain} ×${e.count}: ${e.subjects.map((s) => `"${s}"`).join('; ')}`);
  return `Inbox, last 14d — subjects grouped by sender-domain (counts only, no bodies):\n${lines.join('\n')}`;
}

export const careerScout: ScoutConfig & { id: 'career' } = {
  id: 'career',
  domain: 'career',
  sources: [{ source: 'gmail', maxAgeDays: 7 }],
  digest: careerDigest,
  guidance:
    'Look for: stalled commitments (threads that went quiet after the user owed a reply), follow-ups owed, and cadence slips with regular correspondents. You see ONLY subjects and sender-domains — never invent thread content beyond them.',
};

// ---------------------------------------------------------------------------
// social (built-in: google_calendar; user extensions may override with extra sources)
// ---------------------------------------------------------------------------

function socialDigest(db: RobinDb, now: Date, freshSources: string[]): string | null {
  if (!freshSources.includes('google_calendar')) return null;
  const items = upcomingCalendarItems(db, now);
  if (items.length === 0) return null;
  return `Calendar, next 30d:\n${items.map((i) => calendarLine(i, true)).join('\n')}`;
}

export const socialScout: ScoutConfig & { id: 'social' } = {
  id: 'social',
  domain: 'relationships',
  sources: [{ source: 'google_calendar', maxAgeDays: 14 }],
  digest: socialDigest,
  guidance:
    'Look for: plans mentioned but never scheduled, occasion windows (birthdays, visits, meetups) approaching, and group outings worth joining. Time-windowed candidates MUST set expiresAt.',
};

/** Scout ids double as the per-domain policy keys (`policies.scouts.<id>`). */
export type ScoutId = 'finance' | 'health' | 'travel' | 'career' | 'social';

/** Built-in scouts shipped with core integrations. */
export const SCOUT_CONFIGS: ReadonlyArray<ScoutConfig> = [travelScout, careerScout, socialScout];

function isScoutConfig(v: unknown): v is ScoutConfig {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.domain === 'string' &&
    Array.isArray(r.sources) &&
    typeof r.digest === 'function' &&
    typeof r.guidance === 'string'
  );
}

/**
 * Load built-in scouts merged with optional operator extensions from
 * `<userDataDir>/extensions/scouts/index.{js,ts}` (`export const USER_SCOUTS: ScoutConfig[]`).
 * A user scout with the same `id` replaces the built-in one; new ids (such as `finance` or
 * `health`) are appended. Missing or unreadable extension files degrade to built-ins only.
 */
export function loadScoutConfigs(userDataDir?: string): ScoutConfig[] {
  const byId = new Map<string, ScoutConfig>(SCOUT_CONFIGS.map((c) => [c.id, c]));
  let dir: string;
  try {
    dir = userDataDir ?? resolveUserDataDir();
  } catch (err) {
    if ((err as Error)?.name === 'LabIsolationError') throw err;
    return [...byId.values()];
  }
  const candidates = [
    join(dir, 'extensions', 'scouts', 'index.js'),
    join(dir, 'extensions', 'scouts', 'index.ts'),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) return [...byId.values()];

  try {
    const req = createRequire(import.meta.url);
    const mod = req(file) as { USER_SCOUTS?: unknown; default?: unknown };
    const rawList = Array.isArray(mod.USER_SCOUTS)
      ? mod.USER_SCOUTS
      : Array.isArray(mod.default)
        ? mod.default
        : [];
    for (const item of rawList) {
      if (isScoutConfig(item)) byId.set(item.id, item);
    }
  } catch {
    // Broken user extension must never prevent built-in scouts from registering.
  }
  return [...byId.values()];
}
