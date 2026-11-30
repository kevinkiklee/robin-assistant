import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RobinDb } from '../../../brain/memory/db.ts';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import type { WriteOrigin } from '../../../brain/memory/origin.ts';
import { getAction, listActions, payloadHash } from '../../../lib/actions/ledger.ts';
import { buildExtensionServer } from '../../../surfaces/mcp/extension/server.ts';
import { buildContext } from '../../_runtime/context.ts';
import type { IntegrationContext } from '../../_runtime/types.ts';
import { actions } from './index.ts';
import { createEvent, setActionsPolicyForTests, undoCalendarAction } from './write.ts';

const ON = { enabled: true, approvalTtlHours: 24, notifyOnApproval: false };
const OFF = { enabled: false, approvalTtlHours: 24, notifyOnApproval: false };

let db: RobinDb;
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-cal-write-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  process.env.GOOGLE_CALENDAR_REFRESH_TOKEN = 'fake-refresh';
  process.env.GOOGLE_CALENDAR_CLIENT_ID = 'cid';
  process.env.GOOGLE_CALENDAR_CLIENT_SECRET = 'csec';
  setActionsPolicyForTests(ON);
});
afterEach(() => {
  setActionsPolicyForTests(null);
  closeDb(db);
});

interface Call {
  method: string;
  url: string;
  body: unknown;
}

const created = () =>
  new Response(JSON.stringify({ id: 'e1', htmlLink: 'https://calendar.example.com/e1' }), {
    status: 200,
  });

function makeCtx(origin: WriteOrigin | undefined, handler: (c: Call) => Response = created) {
  const ctx = buildContext('google_calendar', db, null, { origin }) as IntegrationContext;
  const calls: Call[] = [];
  ctx.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
        status: 200,
      });
    }
    const c: Call = {
      method: init?.method ?? 'GET',
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  return { ctx, calls };
}

function inDays(days: number, hour = 10): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(hour, 0, 0, 0);
  return d;
}
const iso = (d: Date) => d.toISOString();

const good = () => ({
  summary: 'Bread bake block',
  start: iso(inDays(3, 10)),
  end: iso(inDays(3, 11)),
});

test('attendees key is refused with zero fetch calls and no ledger row', async () => {
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(
    createEvent({ ...good(), attendees: [{ email: 'a@example.com' }] } as never, ctx),
    /attendees/,
  );
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('any unknown key is refused (recurrence, conferenceData, reminders)', async () => {
  const { ctx, calls } = makeCtx('local');
  for (const k of ['recurrence', 'conferenceData', 'reminders', 'visibility']) {
    await assert.rejects(createEvent({ ...good(), [k]: 'x' } as never, ctx), new RegExp(k));
  }
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('end before or equal to start is refused', async () => {
  const { ctx, calls } = makeCtx('local');
  const g = good();
  await assert.rejects(createEvent({ ...g, end: g.start }, ctx), /after/);
  await assert.rejects(createEvent({ ...g, start: g.end, end: g.start }, ctx), /after/);
  assert.equal(calls.length, 0);
});

test('agent origin and missing origin: refused, zero fetches, zero rows', async () => {
  for (const o of ['agent', undefined] as const) {
    const { ctx, calls } = makeCtx(o);
    await assert.rejects(createEvent(good(), ctx), /operator-only/);
    await assert.rejects(undoCalendarAction({ actionId: 1 }, ctx), /operator-only/);
    assert.equal(calls.length, 0);
  }
  assert.equal(listActions(db).length, 0);
});

test('actions.enabled false: refused, zero fetches, zero rows', async () => {
  setActionsPolicyForTests(OFF);
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(createEvent(good(), ctx), /disabled/);
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('creates an event: one POST, row done with undo data, ids/link/status only', async () => {
  const { ctx, calls } = makeCtx('local');
  const r = await createEvent(good(), ctx);
  assert.deepEqual(Object.keys(r).sort(), ['actionId', 'eventId', 'htmlLink', 'status']);
  assert.equal(r.eventId, 'e1');
  assert.equal(r.htmlLink, 'https://calendar.example.com/e1');
  assert.equal(r.status, 'done');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /\/calendars\/primary\/events\?sendUpdates=none$/);
  const row = getAction(db, r.actionId);
  assert.equal(row?.status, 'done');
  assert.equal(row?.kind, 'calendar.event');
  assert.equal(row?.class, 'reversible');
  assert.deepEqual(row?.undo, {
    calendarId: 'primary',
    eventId: 'e1',
    htmlLink: 'https://calendar.example.com/e1',
  });
  assert.equal(row?.externalRef, 'e1');
});

test('POST body has exactly the five allowed fields', async () => {
  const { ctx, calls } = makeCtx('local');
  const g = good();
  await createEvent({ ...g, description: 'Bring starter', location: 'Corner bakery' }, ctx);
  assert.deepEqual(calls[0].body, {
    summary: g.summary,
    description: 'Bring starter',
    location: 'Corner bakery',
    start: { dateTime: g.start },
    end: { dateTime: g.end },
  });
  const c2 = makeCtx('local');
  await createEvent({ ...g, summary: 'Other hold' }, c2.ctx);
  assert.deepEqual(Object.keys(c2.calls[0].body as object).sort(), ['end', 'start', 'summary']);
});

test('calendarId is encoded in the path; sendUpdates=none on create and delete', async () => {
  const { ctx, calls } = makeCtx('local');
  const r = await createEvent({ ...good(), calendarId: 'team.rides@group.example.com' }, ctx);
  await undoCalendarAction({ actionId: r.actionId }, ctx);
  assert.equal(
    calls[0].url,
    'https://www.googleapis.com/calendar/v3/calendars/team.rides%40group.example.com/events?sendUpdates=none',
  );
  assert.equal(calls[1].method, 'DELETE');
  assert.equal(
    calls[1].url,
    'https://www.googleapis.com/calendar/v3/calendars/team.rides%40group.example.com/events/e1?sendUpdates=none',
  );
});

test('invalid calendarId, summary, description, location are refused', async () => {
  const { ctx, calls } = makeCtx('local');
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ calendarId: 'a/b' }, /calendarId/],
    [{ calendarId: '' }, /calendarId/],
    [{ calendarId: 'x'.repeat(201) }, /calendarId/],
    [{ summary: '' }, /summary/],
    [{ summary: 'x'.repeat(201) }, /summary/],
    [{ summary: 'a\0b' }, /summary/],
    [{ description: 'x'.repeat(4001) }, /description/],
    [{ description: 'a\0b' }, /description/],
    [{ location: 'x'.repeat(301) }, /location/],
    [{ location: 'a\0b' }, /location/],
  ];
  for (const [patch, re] of bad) {
    await assert.rejects(createEvent({ ...good(), ...patch } as never, ctx), re);
  }
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('bare dates and offset-less date-times are refused', async () => {
  const { ctx, calls } = makeCtx('local');
  const g = good();
  for (const start of [
    g.start.slice(0, 10),
    g.start.slice(0, 19),
    'tomorrow',
    '2026-13-40T10:00:00Z',
  ]) {
    await assert.rejects(createEvent({ ...g, start }, ctx), /start/);
  }
  await assert.rejects(createEvent({ ...g, end: g.end.slice(0, 19) }, ctx), /end/);
  assert.equal(calls.length, 0);
});

test('an explicit non-UTC offset is accepted', async () => {
  const { ctx, calls } = makeCtx('local');
  const d = inDays(3, 15);
  const start = `${iso(d).slice(0, 19)}-05:00`;
  const end = `${iso(new Date(d.getTime() + 3600_000)).slice(0, 19)}-05:00`;
  await createEvent({ summary: 'Offset hold', start, end }, ctx);
  assert.equal(calls.length, 1);
});

test('span limit: 14 days accepted, 15 days refused', async () => {
  const { ctx, calls } = makeCtx('local');
  const s = inDays(2, 10);
  await createEvent(
    { summary: 'Long', start: iso(s), end: iso(new Date(s.getTime() + 14 * 86400_000)) },
    ctx,
  );
  assert.equal(calls.length, 1);
  await assert.rejects(
    createEvent(
      { summary: 'Too long', start: iso(s), end: iso(new Date(s.getTime() + 15 * 86400_000)) },
      ctx,
    ),
    /14 days/,
  );
  assert.equal(calls.length, 1);
});

test('start window: 2 days in the past refused; 401 days ahead refused', async () => {
  const { ctx, calls } = makeCtx('local');
  const past = inDays(-2, 10);
  await assert.rejects(
    createEvent(
      { summary: 'Old', start: iso(past), end: iso(new Date(past.getTime() + 3600_000)) },
      ctx,
    ),
    /past/,
  );
  const far = inDays(401, 10);
  await assert.rejects(
    createEvent(
      { summary: 'Far', start: iso(far), end: iso(new Date(far.getTime() + 3600_000)) },
      ctx,
    ),
    /future/,
  );
  assert.equal(calls.length, 0);
});

test('checkOutbound is run on summary, description and location separately', async () => {
  for (const field of ['summary', 'description', 'location'] as const) {
    const { ctx, calls } = makeCtx('local');
    ctx.checkOutbound = (i) =>
      i.text.includes('SECRETX') ? { ok: false, reason: 'secret:test' } : { ok: true };
    await assert.rejects(
      createEvent({ ...good(), description: 'd', location: 'l', [field]: 'SECRETX' }, ctx),
      new RegExp(`${field}.*secret:test`),
    );
    assert.equal(calls.length, 0);
    assert.equal(listActions(db).length, 0);
  }
});

test('repeat call makes one POST and returns the same event; done repeat makes zero fetches', async () => {
  const { ctx, calls } = makeCtx('local');
  const p = good();
  const a = await createEvent(p, ctx);
  calls.length = 0;
  const b = await createEvent(p, ctx);
  assert.equal(calls.length, 0);
  assert.equal(b.eventId, a.eventId);
  assert.equal(b.actionId, a.actionId);
  assert.equal(listActions(db).length, 1);
});

test('idempotency key is calendar.event: + payloadHash of the six fields', async () => {
  const { ctx } = makeCtx('local');
  const p = good();
  const r = await createEvent({ ...p, description: 'd' }, ctx);
  const expect = `calendar.event:${payloadHash({
    summary: p.summary,
    start: p.start,
    end: p.end,
    description: 'd',
    location: undefined,
    calendarId: 'primary',
  })}`;
  assert.equal(getAction(db, r.actionId)?.idempotencyKey, expect);
});

test('a failed POST leaves the row failed and rethrows; retry makes one POST under the retry key', async () => {
  let n = 0;
  const { ctx, calls } = makeCtx('local', () =>
    ++n === 1 ? new Response('boom', { status: 500 }) : created(),
  );
  const p = good();
  await assert.rejects(createEvent(p, ctx), /500/);
  const first = listActions(db)[0];
  assert.equal(first.status, 'failed');
  calls.length = 0;
  const r = await createEvent(p, ctx);
  assert.equal(calls.length, 1);
  const row = getAction(db, r.actionId);
  assert.equal(row?.idempotencyKey, `${first.idempotencyKey}:retry:${first.id}`);
  assert.equal(listActions(db).length, 2);
});

test('retry after undone creates a new event', async () => {
  const { ctx, calls } = makeCtx('local');
  const p = good();
  const a = await createEvent(p, ctx);
  await undoCalendarAction({ actionId: a.actionId }, ctx);
  const b = await createEvent(p, ctx);
  assert.notEqual(b.actionId, a.actionId);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 2);
});

test('an existing staged, executing or unknown row refuses', async () => {
  const { ctx, calls } = makeCtx('local');
  const p = good();
  const key = `calendar.event:${payloadHash({
    summary: p.summary,
    start: p.start,
    end: p.end,
    description: undefined,
    location: undefined,
    calendarId: 'primary',
  })}`;
  for (const status of ['staged', 'executing', 'unknown']) {
    db.prepare('DELETE FROM action_ledger').run();
    db.prepare(
      `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by, status)
       VALUES (?, 'calendar.event', 'reversible', '{}', 'h', 'operator', ?)`,
    ).run(key, status);
    await assert.rejects(createEvent(p, ctx), /already being created/);
  }
  assert.equal(calls.length, 0);
});

test('a DB error in completeAction after a 2xx leaves the row executing, not failed', async () => {
  db.exec(
    `CREATE TRIGGER block_done BEFORE UPDATE ON action_ledger WHEN NEW.status = 'done'
     BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
  );
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(createEvent(good(), ctx), /disk full/);
  assert.equal(calls.length, 1);
  const rows = listActions(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'executing');
});

test('a throwing failAction surfaces the original error', async () => {
  db.exec(
    `CREATE TRIGGER block_failed BEFORE UPDATE ON action_ledger WHEN NEW.status = 'failed'
     BEGIN SELECT RAISE(ABORT, 'ledger locked'); END`,
  );
  const { ctx } = makeCtx('local', () => new Response('upstream down', { status: 503 }));
  await assert.rejects(createEvent(good(), ctx), (e: Error) => {
    assert.match(e.message, /503/);
    assert.doesNotMatch(e.message, /ledger locked/);
    return true;
  });
});

test('a 2xx with no event id fails the row', async () => {
  const { ctx } = makeCtx('local', () => new Response(JSON.stringify({}), { status: 200 }));
  await assert.rejects(createEvent(good(), ctx), /no event id/);
  assert.equal(listActions(db)[0].status, 'failed');
});

test('undo deletes the event and marks the row undone', async () => {
  const { ctx, calls } = makeCtx('local');
  const a = await createEvent(good(), ctx);
  const u = await undoCalendarAction({ actionId: a.actionId }, ctx);
  assert.deepEqual(u, { actionId: a.actionId, status: 'undone' });
  assert.equal(calls[1].method, 'DELETE');
  assert.match(calls[1].url, /\/calendars\/primary\/events\/e1\?sendUpdates=none$/);
  assert.equal(getAction(db, a.actionId)?.status, 'undone');
});

test('undo: 404 and 410 mark undone and report alreadyGone', async () => {
  for (const status of [404, 410]) {
    db.prepare('DELETE FROM action_ledger').run();
    const { ctx } = makeCtx('local', (c) =>
      c.method === 'DELETE' ? new Response('{"error":"gone"}', { status }) : created(),
    );
    const a = await createEvent(good(), ctx);
    const u = await undoCalendarAction({ actionId: a.actionId }, ctx);
    assert.deepEqual(u, { actionId: a.actionId, status: 'undone', alreadyGone: true });
    assert.equal(getAction(db, a.actionId)?.status, 'undone');
  }
});

test('undo: a 500 leaves the row done', async () => {
  const { ctx } = makeCtx('local', (c) =>
    c.method === 'DELETE' ? new Response('x', { status: 500 }) : created(),
  );
  const a = await createEvent(good(), ctx);
  await assert.rejects(undoCalendarAction({ actionId: a.actionId }, ctx), /500/);
  assert.equal(getAction(db, a.actionId)?.status, 'done');
});

test('undo: refuses a row that is not a done calendar.event', async () => {
  const { ctx, calls } = makeCtx('local');
  const ins = (kind: string, status: string, key: string) =>
    Number(
      db
        .prepare(
          `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by, status)
           VALUES (?, ?, 'reversible', '{}', 'h', 'operator', ?)`,
        )
        .run(key, kind, status).lastInsertRowid,
    );
  await assert.rejects(
    undoCalendarAction({ actionId: ins('gmail.draft', 'done', 'k1') }, ctx),
    /not supported|calendar\.event/,
  );
  await assert.rejects(
    undoCalendarAction({ actionId: ins('calendar.event', 'failed', 'k2') }, ctx),
    /done/,
  );
  await assert.rejects(undoCalendarAction({ actionId: 9999 }, ctx), /not found/);
  await assert.rejects(undoCalendarAction({ actionId: 1.5 } as never, ctx), /integer/);
  assert.equal(calls.length, 0);
});

test('actions export exposes create_event and undo', () => {
  assert.equal(typeof actions.create_event, 'function');
  assert.equal(typeof actions.undo, 'function');
});

test('google_calendar create_event end to end: agent origin refused, local stops at the policy', async () => {
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('network is stubbed');
  }) as typeof fetch;
  setActionsPolicyForTests(null);
  const dir = mkdtempSync(join(tmpdir(), 'robin-mcp-cal-e2e-'));
  const prevDir = process.env.ROBIN_USER_DATA_DIR;
  process.env.ROBIN_USER_DATA_DIR = dir;
  try {
    const run = async (origin: WriteOrigin) => {
      const server = buildExtensionServer({
        db,
        llm: null,
        origin,
        env: { ROBIN_OPERATOR_SESSION: '1' },
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'robin-test', version: '0.0.0' });
      await Promise.all([server.connect(st), client.connect(ct)]);
      const res = (await client.callTool({
        name: 'google_calendar',
        arguments: { action: 'create_event', params: good() },
      })) as { content: Array<{ text: string }> };
      await client.close();
      return res.content[0].text;
    };
    assert.match(await run('agent'), /operator-only action/);
    const local = await run('local');
    assert.doesNotMatch(local, /operator-only action/);
    assert.match(local, /disabled/);
    assert.equal(listActions(db).length, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
    if (prevDir === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = prevDir;
  }
});

function atClock(iso: string) {
  const r = makeCtx('local');
  r.ctx.now = () => new Date(iso);
  return r;
}
const hourLater = (start: string) => {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(.*)$/.exec(start) as RegExpExecArray;
  return `${m[1]}T${String(Number(m[2]) + 1).padStart(2, '0')}:${m[3]}:${m[4]}${m[5]}`;
};

test('calendar-invalid dates and hour 24 are refused, not rolled over', async () => {
  const cases: Array<[string, string]> = [
    ['2026-02-30T10:00:00Z', '2026-02-20T00:00:00Z'],
    ['2026-02-29T10:00:00Z', '2026-02-20T00:00:00Z'],
    ['2026-12-01T24:00:00Z', '2026-11-29T00:00:00Z'],
    ['2026-04-31T09:00:00-04:00', '2026-04-20T00:00:00Z'],
    ['2026-12-01T10:60:00Z', '2026-11-29T00:00:00Z'],
    ['2026-12-01T10:00:60Z', '2026-11-29T00:00:00Z'],
    ['2026-12-01T10:00:00+15:00', '2026-11-29T00:00:00Z'],
    ['2026-12-01T10:00:00+05:60', '2026-11-29T00:00:00Z'],
    ['2026-00-10T10:00:00Z', '2026-11-29T00:00:00Z'],
    ['2026-12-00T10:00:00Z', '2026-11-29T00:00:00Z'],
  ];
  for (const [start, clock] of cases) {
    const { ctx, calls } = atClock(clock);
    await assert.rejects(
      createEvent({ summary: 'Bad date', start, end: '2026-12-05T10:00:00Z' }, ctx),
      /start/,
      start,
    );
    assert.equal(calls.length, 0, start);
  }
});

test('leap day and a +14:00 offset are accepted', async () => {
  for (const [start, clock] of [
    ['2028-02-29T10:00:00Z', '2028-02-20T00:00:00Z'],
    ['2026-12-01T10:00:00+14:00', '2026-11-29T00:00:00Z'],
  ]) {
    const { ctx, calls } = atClock(clock);
    await createEvent({ summary: 'Good date', start, end: hourLater(start) }, ctx);
    assert.equal(calls.length, 1, start);
    assert.deepEqual((calls[0].body as { start: unknown }).start, { dateTime: start });
  }
});

test('htmlLink is stored with the undo data and returned on a done repeat', async () => {
  const { ctx, calls } = makeCtx('local');
  const p = good();
  const a = await createEvent(p, ctx);
  assert.deepEqual(getAction(db, a.actionId)?.undo, {
    calendarId: 'primary',
    eventId: 'e1',
    htmlLink: 'https://calendar.example.com/e1',
  });
  calls.length = 0;
  const b = await createEvent(p, ctx);
  assert.deepEqual(b, a);
  assert.equal(calls.length, 0);
});

test('undo still works for a row written without htmlLink', async () => {
  const { ctx, calls } = makeCtx('local');
  const id = Number(
    db
      .prepare(
        `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by, status, external_ref, undo)
         VALUES ('k-old', 'calendar.event', 'reversible', '{}', 'h', 'operator', 'done', 'e9', ?)`,
      )
      .run(JSON.stringify({ calendarId: 'primary', eventId: 'e9' })).lastInsertRowid,
  );
  assert.equal((await undoCalendarAction({ actionId: id }, ctx)).status, 'undone');
  assert.match(calls[0].url, /events\/e9\?/);
});

test('undo with actions.enabled false: refused, zero fetch calls, row unchanged', async () => {
  const { ctx } = makeCtx('local');
  const a = await createEvent(good(), ctx);
  setActionsPolicyForTests(OFF);
  const { ctx: ctx2, calls } = makeCtx('local');
  await assert.rejects(undoCalendarAction({ actionId: a.actionId }, ctx2), /disabled/);
  assert.equal(calls.length, 0);
  assert.equal(getAction(db, a.actionId)?.status, 'done');
});
