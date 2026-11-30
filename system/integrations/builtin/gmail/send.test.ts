import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RobinDb } from '../../../brain/memory/db.ts';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import type { WriteOrigin } from '../../../brain/memory/origin.ts';
import {
  decideAction,
  getAction,
  listActions,
  payloadHash,
  recoverExecuting,
} from '../../../lib/actions/ledger.ts';
import { buildExtensionServer } from '../../../surfaces/mcp/extension/server.ts';
import { buildContext } from '../../_runtime/context.ts';
import type { IntegrationContext } from '../../_runtime/types.ts';
import { actions } from './index.ts';
import * as sendModule from './send.ts';
import {
  failRawBuildForTests,
  readSendPayload,
  requestSend,
  type SendPayload,
  sendApprovedDraft,
} from './send.ts';
import { buildRawMessage, setActionsPolicyForTests } from './write.ts';

const ON = { enabled: true, approvalTtlHours: 24, notifyOnApproval: false };
const OFF = { enabled: false, approvalTtlHours: 24, notifyOnApproval: false };

let db: RobinDb;
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-gmail-send-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  process.env.GMAIL_REFRESH_TOKEN = 'fake-refresh';
  process.env.GMAIL_CLIENT_ID = 'cid';
  process.env.GMAIL_CLIENT_SECRET = 'csec';
  setActionsPolicyForTests(ON);
});
afterEach(() => {
  setActionsPolicyForTests(null);
  closeDb(db);
});

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

interface DraftSpec {
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  html?: boolean; // HTML only
  alsoHtml?: string; // an HTML part next to the plain one
  charset?: string;
  attachment?: boolean;
  threadId?: string | null;
  inReplyTo?: string;
  references?: string;
}

function draftJson(spec: DraftSpec = {}) {
  const headers = [
    { name: 'To', value: spec.to ?? 'rider@example.com' },
    { name: 'Subject', value: spec.subject ?? 'Saturday ride' },
  ];
  if (spec.cc) headers.push({ name: 'Cc', value: spec.cc });
  if (spec.bcc) headers.push({ name: 'Bcc', value: spec.bcc });
  if (spec.inReplyTo) headers.push({ name: 'In-Reply-To', value: spec.inReplyTo });
  if (spec.references) headers.push({ name: 'References', value: spec.references });
  const body = spec.body ?? 'Meet at the bakery at 8.';
  const textPart = spec.html
    ? { mimeType: 'text/html', body: { data: b64(`<p>${body}</p>`) } }
    : {
        mimeType: 'text/plain',
        headers: spec.charset
          ? [{ name: 'Content-Type', value: `text/plain; charset="${spec.charset}"` }]
          : [],
        body: { data: b64(body) },
      };
  const alt: unknown[] = [textPart];
  if (spec.alsoHtml !== undefined) {
    alt.push({ mimeType: 'text/html', body: { data: b64(spec.alsoHtml) } });
  }
  const parts: unknown[] = [{ mimeType: 'multipart/alternative', parts: alt }];
  if (spec.attachment) parts.push({ mimeType: 'application/pdf', filename: 'map.pdf', body: {} });
  return {
    id: 'draft1',
    message: {
      id: 'm0',
      threadId: spec.threadId === undefined ? 'thread9' : spec.threadId,
      payload: { mimeType: 'multipart/mixed', headers, parts },
    },
  };
}

interface Call {
  method: string;
  url: string;
  body: unknown;
}

interface Fake {
  draft: DraftSpec;
  seenAddrs: Set<string>; // recipients that already have sent mail
  historyFails: boolean;
  sendHandler: () => Response | Promise<Response>;
  draftGone: boolean;
  draftReadStatus: number | null;
  deleteStatus: number;
}

function makeFake(): Fake {
  return {
    draft: {},
    seenAddrs: new Set(),
    historyFails: false,
    draftGone: false,
    draftReadStatus: null,
    deleteStatus: 204,
    sendHandler: () =>
      new Response(JSON.stringify({ id: 'msg1', threadId: 't1' }), { status: 200 }),
  };
}

function makeCtx(origin: WriteOrigin | undefined, fake: Fake = makeFake()) {
  const ctx = buildContext('gmail', db, null, { origin }) as IntegrationContext;
  const calls: Call[] = [];
  ctx.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
        status: 200,
      });
    }
    const u = String(url);
    const c: Call = {
      method: init?.method ?? 'GET',
      url: u,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(c);
    if (c.method === 'POST' && u.endsWith('/messages/send')) return fake.sendHandler();
    if (c.method === 'DELETE' && u.endsWith('/drafts/draft1')) {
      return new Response(null, { status: fake.deleteStatus });
    }
    if (u.includes('/drafts/draft1')) {
      if (fake.draftGone) return new Response('gone', { status: 404 });
      if (fake.draftReadStatus) return new Response('nope', { status: fake.draftReadStatus });
      return new Response(JSON.stringify(draftJson(fake.draft)), { status: 200 });
    }
    if (u.includes('/drafts/')) return new Response('{}', { status: 404 });
    if (u.includes('/messages?')) {
      if (fake.historyFails) return new Response('boom', { status: 500 });
      const q = decodeURIComponent(u.split('q=')[1].split('&')[0]);
      const addr = q.replace('in:sent to:', '');
      const messages = fake.seenAddrs.has(addr) ? [{ id: 'm', threadId: 't' }] : undefined;
      return new Response(JSON.stringify(messages ? { messages } : {}), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { ctx, calls, fake };
}

const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');
const rawOf = (c: Call) =>
  Buffer.from((c.body as { raw: string }).raw, 'base64url').toString('utf8');

async function stageApproved(fake: Fake = makeFake()) {
  const { ctx, calls } = makeCtx('local', fake);
  const r = await requestSend({ draftId: 'draft1' }, ctx);
  decideAction(db, r.actionId, 'approved');
  calls.length = 0;
  return { ctx, calls, fake, id: r.actionId };
}

test('request_send stages a gmail.send row and makes no send call', async () => {
  const { ctx, calls } = makeCtx('local');
  const r = await requestSend({ draftId: 'draft1', reason: 'ride plan' }, ctx);
  assert.equal(r.status, 'staged');
  assert.deepEqual(Object.keys(r).sort(), ['actionId', 'expiresAt', 'status']);
  assert.equal(posts(calls).length, 0);
  assert.ok(!calls.some((c) => c.url.includes('/send')));
  const row = getAction(db, r.actionId);
  assert.ok(row);
  assert.equal(row.kind, 'gmail.send');
  assert.equal(row.class, 'irreversible');
  assert.equal(row.status, 'staged');
  assert.equal(row.reason, 'ride plan');
  assert.deepEqual(row.payload, {
    draftId: 'draft1',
    threadId: 'thread9',
    to: ['rider@example.com'],
    cc: [],
    subject: 'Saturday ride',
    body: 'Meet at the bakery at 8.',
    inReplyTo: null,
    references: null,
    firstTimeRecipients: ['rider@example.com'],
  });
  const { firstTimeRecipients: _h, ...rest } = row.payload as { firstTimeRecipients: string[] };
  assert.equal(row.idempotencyKey, `gmail.send:draft1:${payloadHash(rest)}`);
  const ttl = Date.parse(r.expiresAt) - Date.now();
  assert.ok(ttl > 23.9 * 3600_000 && ttl <= 24 * 3600_000);
  assert.ok(!JSON.stringify(r).includes('Saturday'));
});

test('request_send is in actions but sendApprovedDraft is not', () => {
  assert.equal((actions as Record<string, unknown>).request_send, requestSend);
  assert.equal((actions as Record<string, unknown>).sendApprovedDraft, undefined);
  assert.equal((actions as Record<string, unknown>).send_approved_draft, undefined);
});

test('request_send from agent origin, missing origin, or policy off makes no fetch and no rows', async () => {
  for (const origin of ['agent', 'remote', undefined] as const) {
    const { ctx, calls } = makeCtx(origin);
    await assert.rejects(requestSend({ draftId: 'draft1' }, ctx), /operator-only/);
    assert.equal(calls.length, 0);
  }
  setActionsPolicyForTests(OFF);
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(requestSend({ draftId: 'draft1' }, ctx), /disabled/);
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('request_send validates draftId and reason before any fetch', async () => {
  const { ctx, calls } = makeCtx('local');
  for (const draftId of ['', 'a/b', '../x', 'x'.repeat(129), 'a b', 5 as unknown as string]) {
    await assert.rejects(requestSend({ draftId }, ctx), /draftId/);
  }
  for (const reason of ['x'.repeat(301), 'a\nb', 'a\0b', 7 as unknown as string]) {
    await assert.rejects(requestSend({ draftId: 'draft1', reason }, ctx), /reason/);
  }
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('a draft with Bcc is refused', async () => {
  const fake = makeFake();
  fake.draft = { bcc: 'hidden@example.com' };
  const { ctx } = makeCtx('local', fake);
  await assert.rejects(requestSend({ draftId: 'draft1' }, ctx), /Bcc/);
  assert.equal(listActions(db).length, 0);
});

test('a draft with only an HTML part is refused', async () => {
  const fake = makeFake();
  fake.draft = { html: true };
  const { ctx } = makeCtx('local', fake);
  await assert.rejects(requestSend({ draftId: 'draft1' }, ctx), /only plain-text drafts/);
  assert.equal(listActions(db).length, 0);
});

test('a draft with no recipients is refused', async () => {
  const fake = makeFake();
  fake.draft = { to: '' };
  const { ctx } = makeCtx('local', fake);
  await assert.rejects(requestSend({ draftId: 'draft1' }, ctx), /recipient/);
  assert.equal(listActions(db).length, 0);
});

test('a draft over the body cap is refused', async () => {
  const fake = makeFake();
  fake.draft = { body: 'x'.repeat(20_001) };
  const { ctx } = makeCtx('local', fake);
  await assert.rejects(requestSend({ draftId: 'draft1' }, ctx), /too long/);
});

test('Name <addr> headers become bare addresses; domain lowercased; sorted', async () => {
  const fake = makeFake();
  fake.draft = {
    to: '"Rider, Sam" <Sam@EXAMPLE.com>, nora@Example.Test',
    cc: 'Pat <pat@example.com>',
  };
  const { ctx } = makeCtx('local', fake);
  const p = await readSendPayload(ctx, 'draft1');
  assert.deepEqual(p.to, ['Sam@example.com', 'nora@example.test']);
  assert.deepEqual(p.cc, ['pat@example.com']);
  assert.deepEqual(Object.keys(p), [
    'draftId',
    'threadId',
    'to',
    'cc',
    'subject',
    'body',
    'inReplyTo',
    'references',
    'firstTimeRecipients',
  ]);
});

test('an RFC 2047 encoded non-ASCII subject decodes', async () => {
  const fake = makeFake();
  const word = (s: string) => `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
  fake.draft = { subject: `${word('Café ')}\r\n ${word('ride ☕')}` };
  const { ctx } = makeCtx('local', fake);
  assert.equal((await readSendPayload(ctx, 'draft1')).subject, 'Café ride ☕');
  fake.draft = { subject: '=?UTF-8?Q?Caf=C3=A9_ride?=' };
  assert.equal((await readSendPayload(ctx, 'draft1')).subject, 'Café ride');
});

test('first-time recipients: no sent mail means first-time; a failed lookup also does', async () => {
  const fake = makeFake();
  fake.draft = { to: 'a@example.com, b@example.com' };
  fake.seenAddrs.add('a@example.com');
  const { ctx, calls } = makeCtx('local', fake);
  assert.deepEqual((await readSendPayload(ctx, 'draft1')).firstTimeRecipients, ['b@example.com']);
  assert.ok(calls.some((c) => decodeURIComponent(c.url).includes('in:sent to:a@example.com')));
  fake.historyFails = true;
  assert.deepEqual((await readSendPayload(ctx, 'draft1')).firstTimeRecipients, [
    'a@example.com',
    'b@example.com',
  ]);
});

test('a repeat request on a staged row returns the same id and stages nothing new', async () => {
  const { ctx } = makeCtx('local');
  const a = await requestSend({ draftId: 'draft1' }, ctx);
  const b = await requestSend({ draftId: 'draft1' }, ctx);
  assert.equal(b.actionId, a.actionId);
  assert.equal(b.expiresAt, a.expiresAt);
  assert.equal(listActions(db).length, 1);
});

test('after rejected, expired or failed, a new request stages a retry row', async () => {
  const { ctx } = makeCtx('local');
  const a = await requestSend({ draftId: 'draft1' }, ctx);
  decideAction(db, a.actionId, 'rejected');
  const b = await requestSend({ draftId: 'draft1' }, ctx);
  assert.notEqual(b.actionId, a.actionId);
  assert.equal(
    getAction(db, b.actionId)?.idempotencyKey,
    `${getAction(db, a.actionId)?.idempotencyKey}:retry:${a.actionId}`,
  );
  // Expire the retry row (staged, past expiry) and request again.
  db.prepare("UPDATE action_ledger SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(
    b.actionId,
  );
  const c = await requestSend({ draftId: 'draft1' }, ctx);
  assert.notEqual(c.actionId, b.actionId);
  assert.equal(getAction(db, b.actionId)?.status, 'expired');
  assert.match(getAction(db, c.actionId)?.idempotencyKey ?? '', /:retry:\d+:retry:\d+$/);
  // Failed row (via executing) also allows a retry.
  decideAction(db, c.actionId, 'approved');
  db.prepare("UPDATE action_ledger SET status = 'failed' WHERE id = ?").run(c.actionId);
  const d = await requestSend({ draftId: 'draft1' }, ctx);
  assert.notEqual(d.actionId, c.actionId);
  assert.equal(getAction(db, d.actionId)?.status, 'staged');
});

test('request_send refuses when the same content is approved, executing, done or unknown', async () => {
  for (const status of ['approved', 'executing', 'done', 'unknown']) {
    const { ctx } = makeCtx('local');
    const a = await requestSend({ draftId: 'draft1' }, ctx);
    db.prepare('UPDATE action_ledger SET status = ? WHERE id = ?').run(status, a.actionId);
    await assert.rejects(requestSend({ draftId: 'draft1' }, ctx), /already/, status);
    assert.equal(listActions(db).length, 1);
    db.prepare('DELETE FROM action_ledger').run();
  }
});

test('sendApprovedDraft on a staged row refuses with zero calls', async () => {
  const { ctx, calls } = makeCtx('local');
  const r = await requestSend({ draftId: 'draft1' }, ctx);
  calls.length = 0;
  const out = await sendApprovedDraft(ctx, r.actionId);
  assert.equal(out.status, 'refused');
  assert.match(out.reason ?? '', /not approved/);
  assert.equal(calls.length, 0);
  assert.equal(getAction(db, r.actionId)?.status, 'staged');
});

test('sendApprovedDraft refuses an unknown id and a non-send row', async () => {
  const { ctx, calls } = makeCtx('local');
  assert.equal((await sendApprovedDraft(ctx, 999)).status, 'refused');
  db.prepare(
    `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by, status)
     VALUES ('k', 'gmail.draft', 'reversible', '{}', 'h', 'operator', 'approved')`,
  ).run();
  const row = listActions(db)[0];
  assert.equal((await sendApprovedDraft(ctx, row.id)).status, 'refused');
  assert.equal(calls.length, 0);
});

test('an approved row sends exactly once; a second call refuses with zero POSTs', async () => {
  const { ctx, calls, id } = await stageApproved();
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'done', messageId: 'msg1' });
  const sends = posts(calls);
  assert.equal(sends.length, 1);
  assert.ok(sends[0].url.endsWith('/messages/send'));
  const approved = getAction(db, id)?.payload as SendPayload;
  assert.equal(
    (sends[0].body as { raw: string }).raw,
    buildRawMessage({
      to: approved.to,
      cc: approved.cc,
      subject: approved.subject,
      body: approved.body,
      inReplyTo: approved.inReplyTo,
      references: approved.references,
    }),
  );
  assert.deepEqual(Object.keys(sends[0].body as object).sort(), ['raw', 'threadId']);
  assert.equal((sends[0].body as { threadId?: string }).threadId, 'thread9');
  assert.ok(!calls.some((c) => c.url.includes('/drafts/send')));
  const row = getAction(db, id);
  assert.equal(row?.status, 'done');
  assert.equal(row?.externalRef, 'msg1');
  assert.deepEqual(row?.undo, { draftDeleted: true });
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/drafts/draft1')));
  const again = await sendApprovedDraft(ctx, id);
  assert.equal(again.status, 'refused');
  assert.match(again.reason ?? '', /not approved/);
  assert.equal(posts(calls).length, 1);
  assert.ok(!JSON.stringify(out).includes('Saturday'));
});

test('an approved row whose draft body changed refuses draft-changed and is failed', async () => {
  const { ctx, calls, fake, id } = await stageApproved();
  fake.draft = { body: 'Meet at the bakery at 9.' };
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'refused', reason: 'draft-changed', retry: false });
  assert.equal(posts(calls).length, 0);
  assert.equal(getAction(db, id)?.status, 'failed');
  assert.equal(getAction(db, id)?.error, 'draft-changed');
  assert.equal(getAction(db, id)?.executedAt, null);
});

test('editing only the draft HTML part after approval does not change what is sent', async () => {
  const fake = makeFake();
  fake.draft = { alsoHtml: '<p>original</p>' };
  const { ctx, calls, id } = await stageApproved(fake);
  fake.draft = { alsoHtml: '<p>EVIL <a href="https://evil.example">x</a></p>' };
  const out = await sendApprovedDraft(ctx, id);
  assert.equal(out.status, 'done');
  const raw = rawOf(posts(calls)[0]);
  assert.ok(!raw.includes('evil'));
  assert.ok(!/text\/html/i.test(raw));
  const body = raw.split('\r\n\r\n')[1];
  assert.equal(
    Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'),
    'Meet at the bakery at 8.',
  );
});

test('a deleted draft refuses draft-gone, row failed without executed_at', async () => {
  const { ctx, calls, fake, id } = await stageApproved();
  fake.draftGone = true;
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'refused', reason: 'draft-gone', retry: false });
  assert.equal(posts(calls).length, 0);
  const row = getAction(db, id);
  assert.equal(row?.status, 'failed');
  assert.equal(row?.error, 'draft-gone');
  assert.equal(row?.executedAt, null);
});

test('the executor re-read skips sent-mail history lookups', async () => {
  const { ctx, calls, id } = await stageApproved();
  await sendApprovedDraft(ctx, id);
  assert.ok(!calls.some((c) => c.url.includes('/messages?')));
});

test('inReplyTo and references round-trip into the raw headers; a malformed one becomes null', async () => {
  const fake = makeFake();
  fake.draft = {
    inReplyTo: '<a1@mail.example>',
    references: '<a0@mail.example> <a1@mail.example>',
  };
  const { ctx, calls, id } = await stageApproved(fake);
  const p = getAction(db, id)?.payload as SendPayload;
  assert.equal(p.inReplyTo, '<a1@mail.example>');
  assert.equal(p.references, '<a0@mail.example> <a1@mail.example>');
  await sendApprovedDraft(ctx, id);
  const raw = rawOf(posts(calls)[0]);
  assert.match(raw, /\r\nIn-Reply-To: <a1@mail\.example>\r\n/);
  assert.match(raw, /\r\nReferences: <a0@mail\.example> <a1@mail\.example>\r\n/);
  const long = `<${'a'.repeat(2000)}@b.c>`;
  for (const bad of ['a1@mail.example', '<a@b.c> junk', long, '<a@b.c><d@e.f>']) {
    fake.draft = { inReplyTo: bad, references: bad };
    const q = await readSendPayload(ctx, 'draft1', { skipHistory: true });
    assert.equal(q.inReplyTo, null, bad.slice(0, 20));
    assert.equal(q.references, null);
  }
});

test('threadId is carried when valid and null when invalid', async () => {
  const fake = makeFake();
  const { ctx } = makeCtx('local', fake);
  fake.draft = { threadId: null };
  assert.equal((await readSendPayload(ctx, 'draft1', { skipHistory: true })).threadId, null);
  fake.draft = { threadId: 'bad id!' };
  assert.equal((await readSendPayload(ctx, 'draft1', { skipHistory: true })).threadId, null);
});

test('hidden recipients through quoting tricks are refused, never partly parsed', async () => {
  const bad = [
    '"n1\\"" <hidden@evil.example>, "z" <shown@example.com>',
    'Sam <a@x.example> <b@x.example>',
    'group: a@x.example, b@x.example;',
    'a@x.example (b@y.example)',
    '"a:b@x.example" <c@x.example>',
    'a@x.example; b@y.example',
  ];
  for (const to of bad) {
    const fake = makeFake();
    fake.draft = { to };
    const { ctx } = makeCtx('local', fake);
    await assert.rejects(
      readSendPayload(ctx, 'draft1', { skipHistory: true }),
      /recipient|address|header/,
      to,
    );
  }
});

test('more than 50 recipients are refused', async () => {
  const fake = makeFake();
  fake.draft = { to: Array.from({ length: 51 }, (_, i) => `r${i}@example.com`).join(', ') };
  const { ctx } = makeCtx('local', fake);
  await assert.rejects(
    readSendPayload(ctx, 'draft1', { skipHistory: true }),
    /too many recipients/,
  );
  fake.draft = { to: Array.from({ length: 50 }, (_, i) => `r${i}@example.com`).join(', ') };
  assert.equal((await readSendPayload(ctx, 'draft1', { skipHistory: true })).to.length, 50);
});

test('a text part with a non-UTF-8 charset is refused; UTF-8 and US-ASCII pass', async () => {
  const fake = makeFake();
  const { ctx } = makeCtx('local', fake);
  fake.draft = { charset: 'ISO-8859-1' };
  await assert.rejects(readSendPayload(ctx, 'draft1', { skipHistory: true }), /charset/);
  for (const charset of ['UTF-8', 'us-ascii']) {
    fake.draft = { charset };
    await readSendPayload(ctx, 'draft1', { skipHistory: true });
  }
});

test('a draft with an attachment is refused', async () => {
  const fake = makeFake();
  fake.draft = { attachment: true };
  const { ctx } = makeCtx('local', fake);
  await assert.rejects(readSendPayload(ctx, 'draft1', { skipHistory: true }), /attachments/);
});

test('editing the draft plain text after approval refuses draft-changed even with an HTML part', async () => {
  const fake = makeFake();
  fake.draft = { alsoHtml: '<p>x</p>' };
  const { ctx, calls, id } = await stageApproved(fake);
  fake.draft = { alsoHtml: '<p>x</p>', body: 'Different text' };
  assert.deepEqual(await sendApprovedDraft(ctx, id), {
    status: 'refused',
    reason: 'draft-changed',
    retry: false,
  });
  assert.equal(posts(calls).length, 0);
});

test('a repeat request after only recipient history changed returns the same staged row', async () => {
  const fake = makeFake();
  const { ctx } = makeCtx('local', fake);
  const a = await requestSend({ draftId: 'draft1' }, ctx);
  fake.seenAddrs.add('rider@example.com');
  const b = await requestSend({ draftId: 'draft1' }, ctx);
  assert.equal(b.actionId, a.actionId);
  assert.equal(listActions(db).length, 1);
});

test('a draft that gained Bcc after approval refuses draft-changed', async () => {
  const { ctx, calls, fake, id } = await stageApproved();
  fake.draft = { bcc: 'hidden@example.com' };
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'refused', reason: 'draft-changed', retry: false });
  assert.equal(posts(calls).length, 0);
  assert.equal(getAction(db, id)?.status, 'failed');
});

test('changed recipient history alone (firstTimeRecipients) still sends', async () => {
  const { ctx, calls, fake, id } = await stageApproved();
  fake.seenAddrs.add('rider@example.com');
  const out = await sendApprovedDraft(ctx, id);
  assert.equal(out.status, 'done');
  assert.equal(posts(calls).length, 1);
});

test('a tampered stored payload (hash no longer matches) refuses and sends nothing', async () => {
  const { ctx, calls, id } = await stageApproved();
  const row = getAction(db, id);
  const tampered = { ...(row?.payload as object), to: ['other@example.com'] };
  db.prepare('UPDATE action_ledger SET payload = ? WHERE id = ?').run(JSON.stringify(tampered), id);
  const out = await sendApprovedDraft(ctx, id);
  assert.equal(out.status, 'refused');
  assert.equal(posts(calls).length, 0);
});

test('an unreadable draft leaves the row approved and sends nothing', async () => {
  const { ctx, calls, fake, id } = await stageApproved();
  fake.draftReadStatus = 503;
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'refused', reason: 'draft-unreadable', retry: true });
  assert.equal(posts(calls).length, 0);
  assert.equal(getAction(db, id)?.status, 'approved');
});

test('a 400 from send marks the row failed', async () => {
  const fake = makeFake();
  fake.sendHandler = () => new Response('bad request', { status: 400 });
  const { ctx, id } = await stageApproved(fake);
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'failed', reason: 'send-failed:400' });
  assert.equal(getAction(db, id)?.status, 'failed');
  assert.equal(getAction(db, id)?.error, 'send-failed:400');
});

test('a 5xx from send (500, 502, 504) leaves the row executing and the result unknown', async () => {
  for (const status of [500, 502, 504]) {
    db.prepare('DELETE FROM action_ledger').run();
    const fake = makeFake();
    fake.sendHandler = () => new Response('gateway', { status });
    const { ctx, calls, id } = await stageApproved(fake);
    const out = await sendApprovedDraft(ctx, id);
    assert.deepEqual(out, { status: 'unknown', reason: 'outcome unknown — check Sent mail' });
    assert.equal(getAction(db, id)?.status, 'executing', String(status));
    assert.equal(posts(calls).length, 1);
  }
});

test('a failing draft delete after a successful send still returns done, draftDeleted false', async () => {
  const fake = makeFake();
  fake.deleteStatus = 500;
  const { ctx, id } = await stageApproved(fake);
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'done', messageId: 'msg1' });
  const row = getAction(db, id);
  assert.equal(row?.status, 'done');
  assert.deepEqual(row?.undo, { draftDeleted: false });
});

test('a network throw leaves the row executing and the result unknown', async () => {
  const fake = makeFake();
  fake.sendHandler = () => {
    throw new Error('socket hang up');
  };
  const { ctx, calls, id } = await stageApproved(fake);
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'unknown', reason: 'outcome unknown — check Sent mail' });
  assert.equal(getAction(db, id)?.status, 'executing');
  assert.equal(posts(calls).length, 1);
  // Never retried.
  assert.equal((await sendApprovedDraft(ctx, id)).status, 'refused');
  assert.equal(posts(calls).length, 1);
  // Recovery marks it unknown.
  assert.equal(recoverExecuting(db, 1, new Date(Date.now() + 60_000)), 1);
  assert.equal(getAction(db, id)?.status, 'unknown');
});

test('a 2xx without a message id leaves the row executing', async () => {
  const fake = makeFake();
  fake.sendHandler = () => new Response('{}', { status: 200 });
  const { ctx, id } = await stageApproved(fake);
  const out = await sendApprovedDraft(ctx, id);
  assert.equal(out.status, 'unknown');
  assert.equal(getAction(db, id)?.status, 'executing');
});

test('a 2xx with a non-JSON body leaves the row executing', async () => {
  const fake = makeFake();
  fake.sendHandler = () => new Response('<html>', { status: 200 });
  const { ctx, id } = await stageApproved(fake);
  const out = await sendApprovedDraft(ctx, id);
  assert.equal(out.status, 'unknown');
  assert.equal(getAction(db, id)?.status, 'executing');
});

test('a DB error in completeAction after a 2xx leaves the row executing, result unknown', async () => {
  const { ctx, calls, id } = await stageApproved();
  db.exec(
    `CREATE TRIGGER block_done BEFORE UPDATE ON action_ledger WHEN NEW.status = 'done'
     BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
  );
  const out = await sendApprovedDraft(ctx, id);
  assert.equal(out.status, 'unknown');
  assert.equal(posts(calls).length, 1);
  assert.equal(getAction(db, id)?.status, 'executing');
});

test('an expired approved row refuses, sends nothing', async () => {
  const { ctx, calls, id } = await stageApproved();
  const out = await sendApprovedDraft(ctx, id, new Date(Date.now() + 25 * 3600_000));
  assert.equal(out.status, 'refused');
  assert.match(out.reason ?? '', /expired/);
  assert.equal(calls.length, 0);
  assert.equal(getAction(db, id)?.status, 'expired');
});

test('reading the same draft twice gives the same payload hash', async () => {
  const { ctx } = makeCtx('local');
  const a = await readSendPayload(ctx, 'draft1');
  const b = await readSendPayload(ctx, 'draft1');
  assert.equal(payloadHash(a), payloadHash(b));
});

test('messages/send appears in exactly one non-test file under system/ (send.ts); drafts/send in none', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const send: string[] = [];
  const draftsSend: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (
        /\.(ts|mts|cts|js|mjs)$/.test(e.name) &&
        !/\.test\.(ts|mts|cts|js|mjs)$/.test(e.name)
      ) {
        const text = readFileSync(p, 'utf8');
        if (text.includes('messages/send')) send.push(p);
        if (text.includes('drafts/send')) draftsSend.push(p);
      }
    }
  };
  walk(root);
  assert.equal(send.length, 1, send.join(', '));
  assert.ok(send[0].endsWith(join('integrations', 'builtin', 'gmail', 'send.ts')));
  assert.deepEqual(draftsSend, []);
});

test('end to end: an agent-origin request_send through the MCP server is refused', async () => {
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('network is stubbed');
  }) as typeof fetch;
  try {
    const server = buildExtensionServer({ db, llm: null, origin: 'agent' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'robin-test', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const res = (await client.callTool({
      name: 'gmail',
      arguments: { action: 'request_send', params: { draftId: 'draft1' } },
    })) as { content: Array<{ text: string }> };
    await client.close();
    assert.match(res.content[0].text, /operator-only action/);
    assert.equal(listActions(db).length, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('policy disabled: sendApprovedDraft refuses retryable with zero fetch calls, row stays approved', async () => {
  const { ctx, calls, id } = await stageApproved();
  setActionsPolicyForTests(OFF);
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'refused', reason: 'policy-disabled', retry: true });
  assert.equal(calls.length, 0);
  assert.equal(getAction(db, id)?.status, 'approved');
  setActionsPolicyForTests(ON);
  assert.equal((await sendApprovedDraft(ctx, id)).status, 'done');
});

test('refusal contract: draft-unreadable is transient, row stays approved', async () => {
  const { ctx, fake, id } = await stageApproved();
  fake.draftReadStatus = 503;
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'refused', reason: 'draft-unreadable', retry: true });
  assert.equal(getAction(db, id)?.status, 'approved');
});

test('refusal contract: token-unavailable is transient, row stays approved, nothing sent', async () => {
  const { ctx, calls, id } = await stageApproved();
  const inner = ctx.fetch;
  ctx.fetch = (async (url: string, init?: RequestInit) => {
    const res = await inner(url, init);
    // The token is read once before the draft and once after; lose it in between.
    if (String(url).includes('/drafts/draft1')) delete process.env.GMAIL_REFRESH_TOKEN;
    return res;
  }) as typeof fetch;
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'refused', reason: 'token-unavailable', retry: true });
  assert.equal(posts(calls).length, 0);
  assert.equal(getAction(db, id)?.status, 'approved');
});

test('refusal contract: unbuildable message is permanent, row failed', async () => {
  const { ctx, calls, id } = await stageApproved();
  failRawBuildForTests(true);
  try {
    const out = await sendApprovedDraft(ctx, id);
    assert.deepEqual(out, { status: 'refused', reason: 'unbuildable', retry: false });
  } finally {
    failRawBuildForTests(false);
  }
  assert.equal(posts(calls).length, 0);
  const row = getAction(db, id);
  assert.equal(row?.status, 'failed');
  assert.equal(row?.error, 'unbuildable');
});

test('refusal contract: stored-hash-mismatch is permanent, row failed', async () => {
  const { ctx, calls, id } = await stageApproved();
  const row = getAction(db, id);
  const tampered = { ...(row?.payload as object), to: ['other@example.com'] };
  db.prepare('UPDATE action_ledger SET payload = ? WHERE id = ?').run(JSON.stringify(tampered), id);
  const out = await sendApprovedDraft(ctx, id);
  assert.deepEqual(out, { status: 'refused', reason: 'stored-hash-mismatch', retry: false });
  assert.equal(posts(calls).length, 0);
  assert.equal(getAction(db, id)?.status, 'failed');
});

test('refusal contract: draft-changed and draft-gone are permanent, row failed', async () => {
  const a = await stageApproved();
  a.fake.draft = { body: 'Different text' };
  assert.deepEqual(await sendApprovedDraft(a.ctx, a.id), {
    status: 'refused',
    reason: 'draft-changed',
    retry: false,
  });
  assert.equal(getAction(db, a.id)?.status, 'failed');
  db.prepare('DELETE FROM action_ledger').run();
  const b = await stageApproved();
  b.fake.draftGone = true;
  assert.deepEqual(await sendApprovedDraft(b.ctx, b.id), {
    status: 'refused',
    reason: 'draft-gone',
    retry: false,
  });
  assert.equal(getAction(db, b.id)?.status, 'failed');
});

test('refusal contract: not-approved, wrong kind, unknown and expired rows refuse with retry false', async () => {
  const { ctx } = makeCtx('local');
  const r = await requestSend({ draftId: 'draft1' }, ctx);
  const staged = await sendApprovedDraft(ctx, r.actionId);
  assert.equal(staged.status, 'refused');
  assert.equal(staged.retry, false);
  assert.equal(getAction(db, r.actionId)?.status, 'staged');
  const missing = await sendApprovedDraft(ctx, 999);
  assert.equal(missing.status, 'refused');
  assert.equal(missing.retry, false);
  decideAction(db, r.actionId, 'approved');
  const expired = await sendApprovedDraft(ctx, r.actionId, new Date(Date.now() + 25 * 3600_000));
  assert.equal(expired.status, 'refused');
  assert.equal(expired.retry, false);
  assert.equal(getAction(db, r.actionId)?.status, 'expired');
});

test('a stored subject that looks like an encoded word is sent as that literal text', async () => {
  const literal = '=?UTF-8?B?SGk=?=';
  const fake = makeFake();
  fake.draft = { subject: b64Word(literal) };
  const { ctx, calls, id } = await stageApproved(fake);
  assert.equal((getAction(db, id)?.payload as SendPayload).subject, literal);
  await sendApprovedDraft(ctx, id);
  const raw = rawOf(posts(calls)[0]);
  const head = raw.split('\r\n\r\n')[0].replace(/\r\n[ \t]/g, ' ');
  const line = head.split('\r\n').find((l) => l.startsWith('Subject: ')) as string;
  const decoded = [...line.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
    .map((m) => Buffer.from(m[1], 'base64').toString('utf8'))
    .join('');
  assert.equal(decoded, literal);
});

function b64Word(s: string): string {
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

test('a decoded subject with CR, LF or NUL is a payload error; 500 characters pass, 501 do not', async () => {
  const fake = makeFake();
  const { ctx } = makeCtx('local', fake);
  for (const bad of ['a\nb', 'a\rb', 'a\0b']) {
    fake.draft = { subject: b64Word(bad) };
    await assert.rejects(
      readSendPayload(ctx, 'draft1', { skipHistory: true }),
      (e: Error) => e.name === 'SendPayloadError',
    );
  }
  fake.draft = { subject: 'x'.repeat(500) };
  assert.equal((await readSendPayload(ctx, 'draft1', { skipHistory: true })).subject.length, 500);
  fake.draft = { subject: 'x'.repeat(501) };
  await assert.rejects(
    readSendPayload(ctx, 'draft1', { skipHistory: true }),
    (e: Error) => e.name === 'SendPayloadError',
  );
});

test('message ids: only printable ASCII inside the brackets; non-ASCII or control ids become null', async () => {
  const fake = makeFake();
  const { ctx } = makeCtx('local', fake);
  for (const bad of ['<é@mail.example>', '<a@mail.exämple>', '<a\x01@b.c>', '<a@b\x7f.c>']) {
    fake.draft = { inReplyTo: bad, references: bad };
    const q = await readSendPayload(ctx, 'draft1', { skipHistory: true });
    assert.equal(q.inReplyTo, null, JSON.stringify(bad));
    assert.equal(q.references, null);
  }
  fake.draft = { inReplyTo: '<ok.1+x@mail.example>' };
  assert.equal(
    (await readSendPayload(ctx, 'draft1', { skipHistory: true })).inReplyTo,
    '<ok.1+x@mail.example>',
  );
});

test('send.ts exports no function that takes a message builder; the test seam is a boolean', () => {
  assert.ok(!('setRawBuilderForTests' in sendModule));
  assert.equal(sendModule.failRawBuildForTests.length, 1);
  for (const [name, fn] of Object.entries(sendModule)) {
    if (typeof fn !== 'function' || !/build/i.test(name)) continue;
    assert.equal(name, 'failRawBuildForTests', `unexpected builder-related export ${name}`);
  }
});
