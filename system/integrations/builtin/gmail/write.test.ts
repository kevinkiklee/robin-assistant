import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { RobinDb } from '../../../brain/memory/db.ts';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import type { WriteOrigin } from '../../../brain/memory/origin.ts';
import {
  getAction,
  getActionByKey,
  listActions,
  payloadHash,
} from '../../../lib/actions/ledger.ts';
import { buildContext } from '../../_runtime/context.ts';
import type { IntegrationContext } from '../../_runtime/types.ts';
import { actions } from './index.ts';
import {
  buildRawMessage,
  createDraft,
  setActionsPolicyForTests,
  undoGmailAction,
} from './write.ts';

const ON = { enabled: true, approvalTtlHours: 24, notifyOnApproval: false };
const OFF = { enabled: false, approvalTtlHours: 24, notifyOnApproval: false };

let db: RobinDb;
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-gmail-write-'));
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

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function makeCtx(
  origin: WriteOrigin | undefined,
  handler: (c: Call) => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ id: 'd1' }), { status: 200 }),
) {
  const ctx = buildContext('gmail', db, null, { origin }) as IntegrationContext;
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

const good = {
  to: ['rider@example.com'],
  subject: 'Saturday ride',
  body: 'Meet at the bakery at 8.',
};

test('agent-origin context: refused, no ledger row, no fetch', async () => {
  const { ctx, calls } = makeCtx('agent');
  await assert.rejects(createDraft(good, ctx), /operator-only/);
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('missing origin: refused', async () => {
  const { ctx, calls } = makeCtx(undefined);
  await assert.rejects(createDraft(good, ctx), /operator-only/);
  assert.equal(calls.length, 0);
});

test('actions.enabled false: refused, no ledger row, no fetch', async () => {
  setActionsPolicyForTests(OFF);
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(createDraft(good, ctx), /disabled/);
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('creates a draft: one POST /drafts, row done with undo data, result has ids only', async () => {
  const { ctx, calls } = makeCtx('local');
  const r = await createDraft(good, ctx);
  assert.equal(r.status, 'done');
  assert.equal(r.draftId, 'd1');
  assert.deepEqual(Object.keys(r).sort(), ['actionId', 'draftId', 'status']);
  assert.ok(!JSON.stringify(r).includes('bakery'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /\/drafts$/);
  const row = getAction(db, r.actionId);
  assert.equal(row?.status, 'done');
  assert.equal(row?.kind, 'gmail.draft');
  assert.deepEqual(row?.undo, { draftId: 'd1' });
  assert.equal(row?.externalRef, 'd1');
});

test('threadId is passed in the message object', async () => {
  const { ctx, calls } = makeCtx('local');
  await createDraft({ ...good, threadId: 'abc123' }, ctx);
  const msg = (calls[0].body as { message: { raw: string; threadId?: string } }).message;
  assert.equal(msg.threadId, 'abc123');
  assert.ok(msg.raw.length > 0);
});

test('two identical calls make one POST and return the same draft', async () => {
  const { ctx, calls } = makeCtx('local');
  const a = await createDraft(good, ctx);
  const b = await createDraft(good, ctx);
  assert.equal(calls.length, 1);
  assert.equal(b.draftId, a.draftId);
  assert.equal(b.actionId, a.actionId);
  assert.equal(listActions(db).length, 1);
});

test('a subject containing CRLF Bcc is refused, nothing sent or recorded', async () => {
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(
    createDraft({ ...good, subject: 'hi\r\nBcc: other@example.com' }, ctx),
    /header|line break|control/i,
  );
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('a failed POST leaves the row failed and rethrows', async () => {
  const { ctx } = makeCtx('local', () => new Response('nope', { status: 500 }));
  await assert.rejects(createDraft(good, ctx), /500/);
  const rows = listActions(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'failed');
});

test('a display-name address is refused', async () => {
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(
    createDraft({ ...good, to: ['Sam Rivera <sam@example.com>'] }, ctx),
    /recipient|address/i,
  );
  assert.equal(calls.length, 0);
});

test('11 recipients are refused; 10 are accepted', async () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i) => `r${i}@example.com`);
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(createDraft({ ...good, to: mk(8), cc: mk(11).slice(8) }, ctx), /recipient/i);
  assert.equal(calls.length, 0);
  await createDraft(
    {
      ...good,
      to: mk(6),
      cc: ['c1@example.com', 'c2@example.com', 'c3@example.com', 'c4@example.com'],
    },
    ctx,
  );
  assert.equal(calls.length, 1);
});

test('zero recipients refused', async () => {
  const { ctx } = makeCtx('local');
  await assert.rejects(createDraft({ ...good, to: [] }, ctx), /recipient/i);
});

test('a duplicate recipient (case-insensitive, across to and cc) is refused', async () => {
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(
    createDraft({ ...good, to: ['a@example.com'], cc: ['A@Example.com'] }, ctx),
    /duplicate/i,
  );
  assert.equal(calls.length, 0);
});

test('length limits: subject 301, body 20001 refused', async () => {
  const { ctx } = makeCtx('local');
  await assert.rejects(createDraft({ ...good, subject: 'x'.repeat(301) }, ctx), /subject/i);
  await assert.rejects(createDraft({ ...good, body: 'x'.repeat(20001) }, ctx), /body/i);
});

test('checkOutbound refusing the body: no ledger row, no fetch', async () => {
  const { ctx, calls } = makeCtx('local');
  ctx.checkOutbound = (i) =>
    i.text.includes('SECRETBODY') ? { ok: false, reason: 'secret:test' } : { ok: true };
  await assert.rejects(createDraft({ ...good, body: 'SECRETBODY here' }, ctx), /secret:test/);
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('checkOutbound refusing the subject: no ledger row, no fetch', async () => {
  const { ctx, calls } = makeCtx('local');
  ctx.checkOutbound = (i) =>
    i.text.includes('SECRETSUBJ') ? { ok: false, reason: 'pii:test' } : { ok: true };
  await assert.rejects(createDraft({ ...good, subject: 'SECRETSUBJ' }, ctx), /pii:test/);
  assert.equal(calls.length, 0);
  assert.equal(listActions(db).length, 0);
});

test('a done repeat returns the stored draft id with zero further fetch calls', async () => {
  const { ctx, calls } = makeCtx('local');
  const a = await createDraft(good, ctx);
  calls.length = 0;
  const b = await createDraft(good, ctx);
  assert.equal(b.draftId, a.draftId);
  assert.equal(calls.length, 0);
});

test('retry after failed stages a new row with the retry key and makes one POST', async () => {
  let n = 0;
  const { ctx, calls } = makeCtx('local', () =>
    ++n === 1
      ? new Response('boom', { status: 500 })
      : new Response(JSON.stringify({ id: 'd2' }), { status: 200 }),
  );
  await assert.rejects(createDraft(good, ctx), /500/);
  const first = listActions(db)[0];
  calls.length = 0;
  const r = await createDraft(good, ctx);
  assert.equal(r.draftId, 'd2');
  assert.equal(calls.length, 1);
  const row = getAction(db, r.actionId);
  assert.equal(row?.idempotencyKey, `${first.idempotencyKey}:retry:${first.id}`);
  assert.notEqual(row?.id, first.id);
  assert.equal(listActions(db).length, 2);
});

test('retry after undone stages a new draft', async () => {
  const { ctx, calls } = makeCtx('local');
  const a = await createDraft(good, ctx);
  await undoGmailAction({ actionId: a.actionId }, ctx);
  const b = await createDraft(good, ctx);
  assert.notEqual(b.actionId, a.actionId);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 2);
});

test('an existing staged or executing row refuses', async () => {
  const { ctx, calls } = makeCtx('local');
  const key = `gmail.draft:${payloadHash({ to: good.to, cc: [], subject: good.subject, body: good.body })}`;
  for (const status of ['staged', 'executing']) {
    db.prepare('DELETE FROM action_ledger').run();
    db.prepare(
      `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by, status)
       VALUES (?, 'gmail.draft', 'reversible', '{}', 'h', 'operator', ?)`,
    ).run(key, status);
    await assert.rejects(createDraft(good, ctx), /already being created/);
  }
  assert.equal(calls.length, 0);
});

test('undo deletes the draft and marks the row undone', async () => {
  const { ctx, calls } = makeCtx('local');
  const a = await createDraft(good, ctx);
  const u = await undoGmailAction({ actionId: a.actionId }, ctx);
  assert.deepEqual(u, { actionId: a.actionId, status: 'undone' });
  assert.equal(calls[1].method, 'DELETE');
  assert.match(calls[1].url, /\/drafts\/d1$/);
  assert.equal(getAction(db, a.actionId)?.status, 'undone');
});

test('undo: a 404 from Google still marks undone', async () => {
  const { ctx } = makeCtx('local', (c) =>
    c.method === 'DELETE'
      ? new Response('{"error":"gone"}', { status: 404 })
      : new Response(JSON.stringify({ id: 'd1' }), { status: 200 }),
  );
  const a = await createDraft(good, ctx);
  const u = await undoGmailAction({ actionId: a.actionId }, ctx);
  assert.deepEqual(u, { actionId: a.actionId, status: 'undone', alreadyGone: true });
  assert.equal(getAction(db, a.actionId)?.status, 'undone');
});

test('undo: a non-404 delete failure leaves the row done', async () => {
  const { ctx } = makeCtx('local', (c) =>
    c.method === 'DELETE'
      ? new Response('x', { status: 500 })
      : new Response(JSON.stringify({ id: 'd1' }), { status: 200 }),
  );
  const a = await createDraft(good, ctx);
  await assert.rejects(undoGmailAction({ actionId: a.actionId }, ctx), /500/);
  assert.equal(getAction(db, a.actionId)?.status, 'done');
});

test('undo: refuses a row that is not a done gmail.draft', async () => {
  const { ctx, calls } = makeCtx('local');
  const ins = (kind: string, cls: string, status: string, key: string) =>
    Number(
      db
        .prepare(
          `INSERT INTO action_ledger (idempotency_key, kind, class, payload, payload_hash, requested_by, status)
           VALUES (?, ?, ?, '{}', 'h', 'operator', ?)`,
        )
        .run(key, kind, cls, status).lastInsertRowid,
    );
  await assert.rejects(
    undoGmailAction({ actionId: ins('calendar.event', 'reversible', 'done', 'k1') }, ctx),
    /not supported|gmail\.draft/,
  );
  await assert.rejects(
    undoGmailAction({ actionId: ins('gmail.draft', 'reversible', 'failed', 'k2') }, ctx),
    /done/,
  );
  await assert.rejects(undoGmailAction({ actionId: 9999 }, ctx), /not found/);
  assert.equal(calls.length, 0);
});

test('undo: agent origin refused', async () => {
  const { ctx, calls } = makeCtx('agent');
  await assert.rejects(undoGmailAction({ actionId: 1 }, ctx), /operator-only/);
  assert.equal(calls.length, 0);
});

test('actions export exposes create_draft, request_send and undo; no executor', () => {
  assert.equal(typeof actions.create_draft, 'function');
  assert.equal(typeof actions.undo, 'function');
  assert.equal(typeof actions.request_send, 'function');
  assert.ok(!('sendApprovedDraft' in actions));
});

test('buildRawMessage round-trips headers and body, including a non-ASCII subject', () => {
  const raw = buildRawMessage({
    to: ['a@example.com', 'b@example.test'],
    cc: ['c@example.com'],
    subject: 'Café ride — sourdough ☕',
    body: 'Line one\nLigne deux: déjà vu\n'.repeat(20),
  });
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  assert.ok(!text.includes('\n') || text.includes('\r\n'));
  assert.ok(!/[^\r]\n/.test(text), 'CRLF only');
  const [head, ...rest] = text.split('\r\n\r\n');
  const unfolded = head.replace(/\r\n[ \t]/g, ' ');
  const h = Object.fromEntries(
    unfolded.split('\r\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]),
  );
  assert.equal(h.To, 'a@example.com, b@example.test');
  assert.equal(h.Cc, 'c@example.com');
  assert.equal(h['MIME-Version'], '1.0');
  assert.equal(h['Content-Type'], 'text/plain; charset="UTF-8"');
  assert.equal(h['Content-Transfer-Encoding'], 'base64');
  const words = [...h.Subject.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map((m) =>
    Buffer.from(m[1], 'base64').toString('utf8'),
  );
  assert.equal(words.join(''), 'Café ride — sourdough ☕');
  const bodyLines = rest.join('\r\n\r\n').split('\r\n');
  assert.ok(bodyLines.every((l) => l.length <= 76));
  assert.equal(
    Buffer.from(bodyLines.join(''), 'base64').toString('utf8'),
    'Line one\nLigne deux: déjà vu\n'.repeat(20),
  );
});

test('buildRawMessage: ASCII subject stays plain; Cc omitted when empty', () => {
  const text = Buffer.from(
    buildRawMessage({ to: ['a@example.com'], cc: [], subject: 'Plain', body: 'x' }),
    'base64url',
  ).toString('utf8');
  assert.match(text, /^To: a@example\.com\r\nSubject: Plain\r\n/);
  assert.ok(!text.includes('Cc:'));
});

test('buildRawMessage refuses CR, LF or NUL in any header value', () => {
  const base = { to: ['a@example.com'], cc: [] as string[], subject: 's', body: 'b' };
  for (const bad of ['x\r\ny', 'x\ny', 'x\ry', 'x\0y']) {
    assert.throws(() => buildRawMessage({ ...base, subject: bad }), /header/i);
    assert.throws(() => buildRawMessage({ ...base, to: [`a${bad}@example.com`] }), /header/i);
    assert.throws(() => buildRawMessage({ ...base, cc: [`a${bad}@example.com`] }), /header/i);
  }
});

test('ledger lookup by key finds the draft row', async () => {
  const { ctx } = makeCtx('local');
  const a = await createDraft(good, ctx);
  const key = getAction(db, a.actionId)?.idempotencyKey as string;
  assert.ok(key.startsWith('gmail.draft:'));
  assert.equal(getActionByKey(db, key)?.id, a.actionId);
});

test('buildRawMessage adds In-Reply-To and References only when given, and refuses line breaks', () => {
  const base = { to: ['a@example.com'], cc: [], subject: 'Re: ride', body: 'ok' };
  const plain = Buffer.from(buildRawMessage(base), 'base64url').toString('utf8');
  assert.ok(!/In-Reply-To|References/i.test(plain));
  const withIds = Buffer.from(
    buildRawMessage({
      ...base,
      inReplyTo: '<a1@mail.example>',
      references: '<a0@mail.example> <a1@mail.example>',
    }),
    'base64url',
  ).toString('utf8');
  assert.match(withIds, /\r\nIn-Reply-To: <a1@mail\.example>\r\n/);
  assert.match(withIds, /\r\nReferences: <a0@mail\.example> <a1@mail\.example>\r\n/);
  const nulls = Buffer.from(
    buildRawMessage({ ...base, inReplyTo: null, references: null }),
    'base64url',
  ).toString('utf8');
  assert.equal(nulls, plain);
  assert.throws(
    () => buildRawMessage({ ...base, inReplyTo: '<a@b.c>\r\nBcc: x@y.z' }),
    /line breaks/,
  );
  assert.throws(() => buildRawMessage({ ...base, references: '<a@b.c>\0' }), /line breaks/);
});

test('create_draft refuses addresses with a colon or non-ASCII characters', async () => {
  const { ctx, calls } = makeCtx('local');
  for (const a of ['a:b@example.com', 'jörg@example.com']) {
    await assert.rejects(createDraft({ ...good, to: [a] }, ctx), /invalid recipient/);
  }
  assert.equal(calls.length, 0);
});

test('undo with actions.enabled false: refused, zero fetch calls, row unchanged', async () => {
  const { ctx } = makeCtx('local');
  const a = await createDraft(good, ctx);
  setActionsPolicyForTests(OFF);
  const { ctx: ctx2, calls } = makeCtx('local');
  await assert.rejects(undoGmailAction({ actionId: a.actionId }, ctx2), /disabled/);
  assert.equal(calls.length, 0);
  assert.equal(getAction(db, a.actionId)?.status, 'done');
});

test('a subject that looks like an encoded word is B-encoded, so it decodes back to the literal text', () => {
  const literal = '=?UTF-8?B?SGk=?=';
  const text = Buffer.from(
    buildRawMessage({ to: ['a@example.com'], cc: [], subject: literal, body: 'x' }),
    'base64url',
  ).toString('utf8');
  const head = text.split('\r\n\r\n')[0].replace(/\r\n[ \t]/g, ' ');
  const subject = head.split('\r\n').find((l) => l.startsWith('Subject: ')) as string;
  const words = [...subject.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map((m) =>
    Buffer.from(m[1], 'base64').toString('utf8'),
  );
  assert.equal(words.join(''), literal);
  assert.notEqual(subject, `Subject: ${literal}`);
});

test('buildRawMessage: a cc-only message omits the To header', () => {
  const text = Buffer.from(
    buildRawMessage({ to: [], cc: ['c@example.com'], subject: 'Plain', body: 'x' }),
    'base64url',
  ).toString('utf8');
  assert.ok(!/^To:/m.test(text));
  assert.match(text, /^Cc: c@example\.com\r\nSubject: Plain\r\n/);
  const none = Buffer.from(
    buildRawMessage({ to: ['a@example.com'], cc: [], subject: 'Plain', body: 'x' }),
    'base64url',
  ).toString('utf8');
  assert.match(none, /^To: a@example\.com\r\n/);
});

test('create_draft still requires a recipient overall; cc-only is accepted', async () => {
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(createDraft({ ...good, to: [], cc: [] }, ctx), /recipients/);
  assert.equal(calls.length, 0);
  const r = await createDraft({ ...good, to: [], cc: ['c@example.com'] }, ctx);
  assert.equal(r.status, 'done');
});

test('a DB error in completeAction after a 2xx leaves the draft row executing, not failed', async () => {
  db.exec(
    `CREATE TRIGGER block_done BEFORE UPDATE ON action_ledger WHEN NEW.status = 'done'
     BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
  );
  const { ctx, calls } = makeCtx('local');
  await assert.rejects(createDraft(good, ctx), /disk full/);
  assert.equal(calls.length, 1);
  const rows = listActions(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'executing');
});

test('a throwing failAction surfaces the original draft error', async () => {
  db.exec(
    `CREATE TRIGGER block_failed BEFORE UPDATE ON action_ledger WHEN NEW.status = 'failed'
     BEGIN SELECT RAISE(ABORT, 'ledger locked'); END`,
  );
  const { ctx } = makeCtx('local', () => new Response('upstream down', { status: 503 }));
  await assert.rejects(createDraft(good, ctx), (e: Error) => {
    assert.match(e.message, /503/);
    assert.doesNotMatch(e.message, /ledger locked/);
    return true;
  });
});
