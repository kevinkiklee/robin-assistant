import { type ActionsPolicy, actionsPolicy, requireOperator } from '../../../lib/actions/guard.ts';
import {
  type ActionRow,
  beginAction,
  completeAction,
  failAction,
  getAction,
  getActionByKey,
  markUndone,
  payloadHash,
  stageAction,
} from '../../../lib/actions/ledger.ts';
import { getGoogleAccessToken } from '../../_auth/oauth-google.ts';
import { googleErrorStatus, makeGoogleSend } from '../../_runtime/google-api.ts';
import type { IntegrationContext } from '../../_runtime/types.ts';

const API_BASE = 'https://www.googleapis.com/calendar/v3';
const calSend = makeGoogleSend('calendar', API_BASE);

const MAX_SUMMARY = 200;
const MAX_DESCRIPTION = 4_000;
const MAX_LOCATION = 300;
const MAX_SPAN_MS = 14 * 86_400_000;
const MAX_FUTURE_MS = 400 * 86_400_000;
const MAX_PAST_MS = 86_400_000;
const CALENDAR_ID = /^[A-Za-z0-9._@-]{1,200}$/;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const ISO_PARTS =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):(\d{2}))$/;
// Anything outside this list is refused, which is what keeps attendees,
// conferenceData, reminders and recurrence out of a hold.
const KNOWN_KEYS = new Set(['summary', 'start', 'end', 'description', 'location', 'calendarId']);
const NO_NOTIFY = 'sendUpdates=none';

// Test-only seam: the MCP layer passes only `params`, so a caller can never reach this.
let policyOverride: ActionsPolicy | undefined;
export function setActionsPolicyForTests(p: ActionsPolicy | null): void {
  policyOverride = p ?? undefined;
}

export interface CreateEventParams {
  summary: string;
  start: string;
  end: string;
  description?: string;
  location?: string;
  calendarId?: string;
}

interface EventResult {
  actionId: number;
  eventId: string;
  htmlLink: string | null;
  status: 'done';
}

function text(name: string, v: unknown, min: number, max: number): string {
  if (typeof v !== 'string' || v.length < min || v.length > max) {
    throw new Error(
      `${name} must be a string of ${min === 0 ? 'at most' : `${min}-`}${max} characters`,
    );
  }
  if (v.includes('\0')) throw new Error(`${name} must not contain NUL`);
  return v;
}

function instant(name: string, v: unknown): number {
  if (typeof v !== 'string' || !ISO_WITH_OFFSET.test(v)) {
    throw new Error(`${name} must be an ISO-8601 date-time with an explicit offset or Z`);
  }
  // Date.parse rolls 02-30 and hour 24 over silently while Google would get the original string.
  const m = ISO_PARTS.exec(v) as RegExpExecArray;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  const offsetOk = m[7] === 'Z' || (Number(m[8]) <= 14 && Number(m[9]) <= 59);
  if (
    year < 1970 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > dim ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    !offsetOk
  ) {
    throw new Error(`${name} is not a valid date-time`);
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`${name} is not a valid date-time`);
  return t;
}

function validate(raw: unknown, now: Date) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('params must be an object');
  }
  const p = raw as Record<string, unknown>;
  for (const k of Object.keys(p)) {
    if (!KNOWN_KEYS.has(k)) throw new Error(`unsupported field: ${k} (holds take no ${k})`);
  }
  const summary = text('summary', p.summary, 1, MAX_SUMMARY);
  const description =
    p.description === undefined
      ? undefined
      : text('description', p.description, 0, MAX_DESCRIPTION);
  const location =
    p.location === undefined ? undefined : text('location', p.location, 0, MAX_LOCATION);
  let calendarId = 'primary';
  if (p.calendarId !== undefined) {
    if (typeof p.calendarId !== 'string' || !CALENDAR_ID.test(p.calendarId)) {
      throw new Error('calendarId must match [A-Za-z0-9._@-], 1-200 characters');
    }
    calendarId = p.calendarId;
  }
  const startMs = instant('start', p.start);
  const endMs = instant('end', p.end);
  if (endMs <= startMs) throw new Error('end must be after start');
  if (endMs - startMs > MAX_SPAN_MS) throw new Error('an event may span at most 14 days');
  if (startMs < now.getTime() - MAX_PAST_MS)
    throw new Error('start is more than 1 day in the past');
  if (startMs > now.getTime() + MAX_FUTURE_MS) {
    throw new Error('start is more than 400 days in the future');
  }
  return {
    summary,
    start: p.start as string,
    end: p.end as string,
    description,
    location,
    calendarId,
  };
}

const IN_PROGRESS = 'an event with these exact contents is already being created';

function done(row: ActionRow): EventResult {
  const link = (row.undo as { htmlLink?: unknown } | null)?.htmlLink;
  return {
    actionId: row.id,
    eventId: row.externalRef as string,
    htmlLink: typeof link === 'string' ? link : null,
    status: 'done',
  };
}

export async function createEvent(
  params: CreateEventParams,
  ctx: IntegrationContext,
): Promise<EventResult> {
  requireOperator(ctx);
  if (!actionsPolicy(policyOverride).enabled) {
    throw new Error('write actions are disabled (actions.enabled is false)');
  }
  const v = validate(params, ctx.now());
  for (const [field, value] of [
    ['summary', v.summary],
    ['description', v.description],
    ['location', v.location],
  ] as const) {
    if (value === undefined) continue;
    const d = ctx.checkOutbound({ text: value, destination: 'calendar.event' });
    if (!d.ok) throw new Error(`outbound check refused the ${field}: ${d.reason}`);
  }
  const baseKey = `calendar.event:${payloadHash(v)}`;

  let key = baseKey;
  for (;;) {
    const existing = getActionByKey(ctx.db, key);
    if (!existing) break;
    if (existing.status === 'done') return done(existing);
    if (existing.status === 'failed' || existing.status === 'undone') {
      key = `${key}:retry:${existing.id}`;
      continue;
    }
    throw new Error(IN_PROGRESS); // staged, executing, unknown, or anything else
  }

  const token = await getGoogleAccessToken(ctx, 'GOOGLE_CALENDAR');
  const { row, created } = stageAction(ctx.db, {
    idempotencyKey: key,
    kind: 'calendar.event',
    class: 'reversible',
    payload: v,
    requestedBy: 'operator',
  });
  if (!created) throw new Error(IN_PROGRESS);
  beginAction(ctx.db, row.id);

  // Built field by field: never spread params into the request.
  const body: Record<string, unknown> = { summary: v.summary };
  if (v.description !== undefined) body.description = v.description;
  if (v.location !== undefined) body.location = v.location;
  body.start = { dateTime: v.start };
  body.end = { dateTime: v.end };

  let res: { id?: string; htmlLink?: string } | undefined;
  let eventId: unknown;
  try {
    res = await calSend<{ id?: string; htmlLink?: string }>(
      ctx,
      'POST',
      `/calendars/${encodeURIComponent(v.calendarId)}/events?${NO_NOTIFY}`,
      token,
      body,
    );
    eventId = res?.id;
    if (typeof eventId !== 'string' || eventId === '')
      throw new Error('calendar returned no event id');
  } catch (err) {
    try {
      failAction(ctx.db, row.id, err instanceof Error ? err.message : String(err));
    } catch {
      // The original error is the one worth surfacing; the row stays executing.
    }
    throw err;
  }
  // Outside the try above: a database error here must not mark a real event failed.
  const htmlLink = typeof res?.htmlLink === 'string' ? res.htmlLink : null;
  completeAction(ctx.db, row.id, {
    externalRef: eventId as string,
    undo: htmlLink
      ? { calendarId: v.calendarId, eventId, htmlLink }
      : { calendarId: v.calendarId, eventId },
  });
  return { actionId: row.id, eventId: eventId as string, htmlLink, status: 'done' };
}

export async function undoCalendarAction(
  params: { actionId: number },
  ctx: IntegrationContext,
): Promise<{ actionId: number; status: 'undone'; alreadyGone?: true }> {
  requireOperator(ctx);
  if (!actionsPolicy(policyOverride).enabled) {
    throw new Error('write actions are disabled (actions.enabled is false)');
  }
  const id = params?.actionId;
  if (!Number.isInteger(id)) throw new Error('actionId must be an integer');
  const row = getAction(ctx.db, id);
  if (!row) throw new Error(`action ${id} not found`);
  if (row.kind !== 'calendar.event') {
    throw new Error(
      `undo of ${row.kind} is not supported by google_calendar (only calendar.event)`,
    );
  }
  if (row.status !== 'done')
    throw new Error(`action ${id} is ${row.status}, not done; nothing to undo`);
  const u = row.undo as { calendarId?: unknown; eventId?: unknown } | null;
  if (typeof u?.eventId !== 'string' || u.eventId === '') {
    throw new Error(`action ${id} has no event id to delete`);
  }
  if (typeof u.calendarId !== 'string' || !CALENDAR_ID.test(u.calendarId)) {
    throw new Error(`action ${id} has no valid calendar id`);
  }
  const token = await getGoogleAccessToken(ctx, 'GOOGLE_CALENDAR');
  let alreadyGone = false;
  try {
    await calSend(
      ctx,
      'DELETE',
      `/calendars/${encodeURIComponent(u.calendarId)}/events/${encodeURIComponent(u.eventId)}?${NO_NOTIFY}`,
      token,
    );
  } catch (err) {
    // 404/410: already deleted, which is the state we want.
    const status = googleErrorStatus(err);
    if (status !== 404 && status !== 410) throw err;
    alreadyGone = true;
  }
  markUndone(ctx.db, id);
  return alreadyGone
    ? { actionId: id, status: 'undone', alreadyGone: true }
    : { actionId: id, status: 'undone' };
}
