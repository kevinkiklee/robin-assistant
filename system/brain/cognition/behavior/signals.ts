import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { resolveUserDataDir } from '../../../lib/paths.ts';
import type { RobinDb } from '../../memory/db.ts';
import { isPersonalDomain, type PersonalDomain } from '../../memory/domains.ts';
import type { BehavioralSignal } from './types.ts';

/**
 * Behavioral Habit Inference (Phase 2) — signal allowlist + read-time normalizer + cursor.
 * Design ref: docs/design/2026-06-17-behavioral-habit-inference-design.md §3.
 *
 * The event stream carries high-volume captured sessions plus all integration ticks — the
 * engine must NEVER scan the whole firehose. Selection is by (1) this closed allowlist
 * (built-in kinds + operator-configured `signal_kinds` in `user-data/config/cognition.yaml`)
 * and (2) an incremental cursor (event-id based, mirroring the biographer's resume cursor).
 */

/** Operator-configured extension signal kind (loaded from `user-data/config/cognition.yaml`). */
export interface SignalKindConfig {
  domain: PersonalDomain;
  action: string;
  /** Include in recommendation LLM matching evidence. */
  evidence?: boolean;
  /** Search signal text for the rec subject (and join content body). */
  mention?: boolean;
  /** Explicit payload key to lift as the signal's `object` instead of `pickObject()`. */
  objectKey?: string;
  /** Drop rows whose extracted `object` is empty. */
  requireObject?: boolean;
}

/** The gmail integration's per-message kind (payload: {id, threadId, from, subject}). */
export const GMAIL_MESSAGE_KIND = 'integration.gmail.message';
/** The Google Calendar integration's per-event kind (payload: {id, summary, start, …}). */
export const CALENDAR_EVENT_KIND = 'integration.google_calendar.event';
/**
 * The event kind the Recommendation→Action Loop linker emits when an open recommendation
 * is detected as acted-on (Phase 1). It IS allowlisted, but normalized specially (its
 * domain is carried in the payload, not a fixed per-kind domain).
 */
export const RECOMMENDATION_ACTED_KIND = 'behavior.recommendation_acted';

/**
 * Built-in behavioral signal kinds shipped with the core framework.
 * Extension-specific kinds (finance ledgers, fitness trackers, diaries, parcel trackers)
 * are configured in the gitignored `user-data/config/cognition.yaml` under `signal_kinds:`.
 *
 * Intentionally excluded:
 * - Discovery/reference scrapers and telemetry ticks (weather/sports/quotes) — environment,
 *   not the operator acting.
 * - Legacy v2 import streams (`v2.google_calendar`).
 * - Ordinary received mail — only commerce/booking confirmations survive `classifyCommerceEmail`.
 */
export const CORE_BEHAVIORAL_SIGNAL_KINDS = [
  CALENDAR_EVENT_KIND,
  GMAIL_MESSAGE_KIND,
  RECOMMENDATION_ACTED_KIND,
] as const;

export const BEHAVIORAL_SIGNAL_KINDS = CORE_BEHAVIORAL_SIGNAL_KINDS;

export type BehavioralSignalKind = string;

const CORE_SIGNAL_KIND_SET: ReadonlySet<string> = new Set(CORE_BEHAVIORAL_SIGNAL_KINDS);

const CORE_KIND_META: Record<string, SignalKindConfig> = {
  [CALENDAR_EVENT_KIND]: {
    domain: 'travel',
    action: 'schedule',
    evidence: true,
    mention: true,
  },
};

let cachedExtra: Record<string, SignalKindConfig> | null = null;
let testExtraOverride: Record<string, SignalKindConfig> | null = null;

function parseSignalKindConfig(raw: unknown): SignalKindConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const domain = typeof r.domain === 'string' ? r.domain.trim() : '';
  const action = typeof r.action === 'string' ? r.action.trim() : '';
  if (!isPersonalDomain(domain) || !action) return null;
  const cfg: SignalKindConfig = { domain, action };
  if (r.evidence === true) cfg.evidence = true;
  if (r.mention === true) cfg.mention = true;
  if (typeof r.objectKey === 'string' && r.objectKey.trim()) cfg.objectKey = r.objectKey.trim();
  if (r.requireObject === true) cfg.requireObject = true;
  return cfg;
}

function readExtraSignalKinds(): Record<string, SignalKindConfig> {
  if (testExtraOverride !== null) return testExtraOverride;
  if (cachedExtra !== null) return cachedExtra;
  try {
    const file = join(resolveUserDataDir(), 'config', 'cognition.yaml');
    if (!existsSync(file)) {
      cachedExtra = {};
      return cachedExtra;
    }
    const raw = (parseYaml(readFileSync(file, 'utf8')) ?? {}) as Record<string, unknown>;
    const map = raw.signal_kinds;
    const out: Record<string, SignalKindConfig> = {};
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [kind, val] of Object.entries(map as Record<string, unknown>)) {
        const k = kind.trim();
        if (!k) continue;
        const parsed = parseSignalKindConfig(val);
        if (parsed) out[k] = parsed;
      }
    }
    cachedExtra = out;
    return cachedExtra;
  } catch (err) {
    if ((err as Error)?.name === 'LabIsolationError') throw err;
    return {};
  }
}

/** Tests only. Pass `null` to clear the override and reload from disk on next read. */
export function setExtraSignalKindsForTests(kinds: Record<string, SignalKindConfig> | null): void {
  testExtraOverride = kinds ? { ...kinds } : null;
  if (kinds === null) cachedExtra = null;
}

/** All allowlisted behavioral signal kinds (built-ins + configured extensions). */
export function behavioralSignalKinds(): string[] {
  const extra = Object.keys(readExtraSignalKinds());
  if (extra.length === 0) return [...CORE_BEHAVIORAL_SIGNAL_KINDS];
  return [...new Set([...CORE_BEHAVIORAL_SIGNAL_KINDS, ...extra])];
}

/** True for an exact member of the behavioral-signal allowlist. */
export function isBehavioralSignalKind(kind: string): boolean {
  return CORE_SIGNAL_KIND_SET.has(kind) || Object.hasOwn(readExtraSignalKinds(), kind);
}

/**
 * Biographer-extracted session decisions are NOT a separate event kind — they live in
 * the `session.captured` event's `payload.summary.decisions[]` (written in place by
 * the biographer's summary pass). They are still a behavioral signal (an explicit
 * choice the operator made), so `selectNewSignals` additionally scans summarized sessions and
 * `normalizeSignal` knows how to lift decisions out of that payload.
 */
export const DECISION_SOURCE_KIND = 'session.captured';

/**
 * Signal kinds whose text should be searched FOR the rec subject (the rec's product /
 * place named inside an email, parcel alert, or calendar title) rather than matched by
 * `subjectMatches(subject, object)`. The linker and LLM matcher branch on this set.
 */
export function mentionSignalKinds(): ReadonlySet<string> {
  const out = new Set<string>([GMAIL_MESSAGE_KIND, CALENDAR_EVENT_KIND]);
  for (const [kind, cfg] of Object.entries(readExtraSignalKinds())) {
    if (cfg.mention) out.add(kind);
  }
  return out;
}

/**
 * Signal kinds worth showing the recommendation LLM judge (objectless telemetry
 * aggregates are excluded).
 */
export function evidenceSignalKinds(): string[] {
  const out = new Set<string>([CALENDAR_EVENT_KIND, GMAIL_MESSAGE_KIND]);
  for (const [kind, cfg] of Object.entries(readExtraSignalKinds())) {
    if (cfg.evidence) out.add(kind);
  }
  return [...out];
}

const COMMERCE_EXCLUDE =
  /\b(return|returned|refund|refunded|cancel|canceled|cancelled|cancellation|price drop|back in stock|wishlist|wish list|cart|abandoned|review your|rate your|newsletter|unsubscribe|sale ends)\b/i;
const PURCHASE_PATTERNS =
  /\b(your order|order #|order no|order number|order confirm\w*|ordered|order (?:has been |was )?(?:received|placed|confirmed|processed)|has shipped|have shipped|shipped|shipment|out for delivery|delivered|receipt|purchase confirm\w*|thanks for your (?:order|purchase)|thank you for your (?:order|purchase))\b/i;
const BOOKING_PATTERNS =
  /\b(reservation (?:confirm\w*|is confirmed)|booking (?:confirm\w*|is confirmed)|your (?:reservation|booking|stay|trip|itinerary|ticket|tickets)|itinerary|you'?re booked|you are booked|e-?ticket|boarding pass|check-in (?:is )?open)\b/i;

/**
 * Classify an email (subject line, plus the snippet when available) as the operator's own
 * commerce action: `purchase` (order/shipping/receipt), `booking` (reservation/
 * itinerary), or null (everything else — newsletters, person mail, returns/refunds).
 * Precision-first: the subject line must carry the signal; the body never upgrades a
 * non-commerce subject.
 */
export function classifyCommerceEmail(subject: string): 'purchase' | 'booking' | null {
  const s = subject.trim();
  if (!s) return null;
  if (COMMERCE_EXCLUDE.test(s)) return null;
  if (BOOKING_PATTERNS.test(s)) return 'booking';
  if (PURCHASE_PATTERNS.test(s)) return 'purchase';
  return null;
}

/** The raw event-row shape `normalizeSignal` consumes (a subset of the `events` row). */
export interface EventRow {
  id: number;
  kind: string;
  ts: string;
  actor: string | null;
  /** The `events.payload` column — a JSON string, or already-parsed object. */
  payload: string | Record<string, unknown> | null;
  /** The joined `events_content.body` (only selected for mention kinds; else absent). */
  content?: string | null;
}

/** The actor we attribute behavioral signals to. Robin's own outputs are excluded (§11). */
const USER_ACTOR = 'user';

function parsePayload(payload: EventRow['payload']): Record<string, unknown> {
  if (payload == null) return {};
  if (typeof payload === 'object') return payload as Record<string, unknown>;
  try {
    const parsed = JSON.parse(payload);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Best-effort string lift of a likely "object" field (merchant/title/subject; `summary`
 * is Google Calendar's title field — string-only, so a session row's summary OBJECT
 * never matches).
 */
function pickObject(payload: Record<string, unknown>): string {
  for (const key of ['merchant', 'payee', 'title', 'name', 'subject', 'summary', 'object']) {
    const v = payload[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * Map an event row to a normalized BehavioralSignal, or `null` if it is not a
 * behavioral signal (kind not allowlisted and not a decision-bearing session). For a
 * `session.captured` row this returns the FIRST extracted decision as a signal; callers
 * that need every decision should expand `payload.summary.decisions[]` themselves —
 * `selectNewSignals` already does, emitting one signal per decision.
 */
export function normalizeSignal(row: EventRow): BehavioralSignal | null {
  const payload = parsePayload(row.payload);

  // Recommendation→Action Loop (Phase 1): the linker emits this with an explicit
  // {subject, domain, verdict, lagDays} payload, so its domain is carried per-event (not
  // a fixed per-kind domain like the integration streams). object = the recommendation's
  // subject; the habit engine treats this as the operator acting on a recommendation.
  if (row.kind === RECOMMENDATION_ACTED_KIND) {
    const domain = typeof payload.domain === 'string' ? payload.domain : undefined;
    return {
      actor: USER_ACTOR,
      action: 'act_on_recommendation',
      object: typeof payload.subject === 'string' ? payload.subject.trim() : '',
      domain: isPersonalDomain(domain) ? domain : 'preferences',
      ts: row.ts,
      context: payload,
      sourceEventId: row.id,
      sourceKind: row.kind,
    };
  }

  // Commerce emails: only order/shipping/booking confirmations are the operator acting.
  if (row.kind === GMAIL_MESSAGE_KIND) {
    const subject = typeof payload.subject === 'string' ? payload.subject.trim() : '';
    const kind = classifyCommerceEmail(subject);
    if (!kind) return null;
    return {
      actor: USER_ACTOR,
      action: kind === 'booking' ? 'book' : 'purchase',
      object: subject,
      domain: kind === 'booking' ? 'travel' : 'finance',
      ts: row.ts,
      context: { ...payload, text: `${subject}\n${row.content ?? ''}`.trim() },
      sourceEventId: row.id,
      sourceKind: row.kind,
    };
  }

  // Allowlisted integration stream (built-in or configured extension).
  const extra = readExtraSignalKinds();
  const meta = CORE_KIND_META[row.kind] ?? extra[row.kind];
  if (meta) {
    const rawObj = meta.objectKey ? payload[meta.objectKey] : undefined;
    const object = meta.objectKey
      ? typeof rawObj === 'string'
        ? rawObj.trim()
        : ''
      : pickObject(payload);
    if (meta.requireObject && !object) return null;
    const context =
      meta.mention && row.kind !== CALENDAR_EVENT_KIND
        ? { ...payload, text: `${object}\n${row.content ?? ''}`.trim() }
        : payload;
    return {
      actor: USER_ACTOR,
      action: meta.action,
      object,
      domain: meta.domain,
      ts: row.ts,
      context,
      sourceEventId: row.id,
      sourceKind: row.kind,
    };
  }

  // Biographer-extracted session decision (lives in the session payload).
  if (row.kind === DECISION_SOURCE_KIND) {
    const decisions = extractDecisions(payload);
    const first = decisions[0];
    if (!first) return null;
    return decisionToSignal(row, first);
  }

  return null;
}

interface SessionDecision {
  choice: string;
  reasoning: string;
}

/** Lift `payload.summary.decisions[]` (the biographer's session-summary output). */
function extractDecisions(payload: Record<string, unknown>): SessionDecision[] {
  const summary = payload.summary;
  if (!summary || typeof summary !== 'object') return [];
  const decisions = (summary as Record<string, unknown>).decisions;
  if (!Array.isArray(decisions)) return [];
  const out: SessionDecision[] = [];
  for (const d of decisions) {
    if (d && typeof d === 'object') {
      const choice = (d as Record<string, unknown>).choice;
      const reasoning = (d as Record<string, unknown>).reasoning;
      if (typeof choice === 'string' && choice.trim()) {
        out.push({
          choice: choice.trim(),
          reasoning: typeof reasoning === 'string' ? reasoning : '',
        });
      }
    }
  }
  return out;
}

function decisionToSignal(row: EventRow, decision: SessionDecision): BehavioralSignal {
  // Session decisions land in `preferences` — they describe how/what the operator chooses.
  const domain: PersonalDomain = isPersonalDomain('preferences') ? 'preferences' : 'directives';
  return {
    actor: USER_ACTOR,
    action: 'decide',
    object: decision.choice,
    domain,
    ts: row.ts,
    context: { reasoning: decision.reasoning },
    sourceEventId: row.id,
    sourceKind: row.kind,
  };
}

/**
 * Pull new behavioral signals after `cursor` (an event id; pass 0 for cold start),
 * up to `limit` signals. Mirrors the biographer's event-id cursor: rows are selected
 * `WHERE id > cursor` and returned oldest-first so the caller advances the cursor
 * monotonically to the highest event id seen.
 *
 * Returns the normalized signals AND the new cursor (the max event id scanned, so the
 * caller never re-scans). A `session.captured` row may yield MULTIPLE signals (one per
 * extracted decision); the `limit` bounds the number of returned *signals*, but the
 * cursor still advances past the fully-consumed source rows.
 */
export function selectNewSignals(
  db: RobinDb,
  cursor: number,
  limit: number,
): { signals: BehavioralSignal[]; cursor: number } {
  // Allowlisted stream kinds + decision-bearing summarized sessions. We over-select
  // source ROWS (limit*2, capped) because one session row can expand to several
  // decision signals, then bound the emitted signals to `limit`.
  const kinds = [...behavioralSignalKinds(), DECISION_SOURCE_KIND];
  const placeholders = kinds.map(() => '?').join(', ');
  // Mention kinds also carry their content body (an order email's snippet names the
  // item; the subject line often only names the category). Other kinds skip the join.
  const mentionKinds = [...mentionSignalKinds()];
  const mentionPlaceholders = mentionKinds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT e.id AS id, e.kind AS kind, e.ts AS ts, e.actor AS actor, e.payload AS payload,
              CASE WHEN e.kind IN (${mentionPlaceholders}) THEN c.body END AS content
         FROM events e
         LEFT JOIN events_content c ON c.id = e.content_ref
        WHERE e.id > ? AND e.kind IN (${placeholders})
        ORDER BY e.id ASC
        LIMIT ?`,
    )
    .all(...mentionKinds, cursor, ...kinds, Math.max(1, limit) * 2) as EventRow[];

  const signals: BehavioralSignal[] = [];
  let newCursor = cursor;
  for (const row of rows) {
    if (signals.length >= limit) break;
    newCursor = Math.max(newCursor, row.id);
    const payload = parsePayload(row.payload);
    if (row.kind === DECISION_SOURCE_KIND) {
      for (const decision of extractDecisions(payload)) {
        if (signals.length >= limit) break;
        signals.push(decisionToSignal(row, decision));
      }
    } else {
      const sig = normalizeSignal(row);
      if (sig) signals.push(sig);
    }
  }
  return { signals, cursor: newCursor };
}
