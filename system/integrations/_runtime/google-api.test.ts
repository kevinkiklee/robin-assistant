import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoogleResponseParseError, makeGoogleGet, makeGoogleSend } from './google-api.ts';
import type { IntegrationContext } from './types.ts';

function fakeCtx(fetchFn: typeof fetch): IntegrationContext {
  return { fetch: fetchFn } as unknown as IntegrationContext;
}

test('makeGoogleGet: prepends baseUrl, sends Bearer token, parses JSON', async () => {
  let seenUrl = '';
  let seenAuth = '';
  const ctx = fakeCtx(async (url, init) => {
    seenUrl = String(url);
    seenAuth = String((init?.headers as Record<string, string>).Authorization);
    return new Response(JSON.stringify({ ok: true, n: 42 }), { status: 200 });
  });
  const get = makeGoogleGet('gmail', 'https://gmail.googleapis.com/v1');
  const out = await get<{ ok: boolean; n: number }>(ctx, '/messages?q=x', 'tok-abc');
  assert.equal(seenUrl, 'https://gmail.googleapis.com/v1/messages?q=x');
  assert.equal(seenAuth, 'Bearer tok-abc');
  assert.deepEqual(out, { ok: true, n: 42 });
});

test('makeGoogleGet: throws with serviceName, path, status, and body on non-2xx', async () => {
  const ctx = fakeCtx(async () => new Response('rate limit exceeded', { status: 429 }));
  const get = makeGoogleGet('calendar', 'https://www.googleapis.com/calendar/v3');
  await assert.rejects(get(ctx, '/calendars/primary/events', 'tok'), (err: Error) => {
    assert.match(err.message, /^calendar /);
    assert.match(err.message, /\/calendars\/primary\/events/);
    assert.match(err.message, /429/);
    assert.match(err.message, /rate limit exceeded/);
    return true;
  });
});

test('makeGoogleGet: typed response — caller type parameter is preserved', async () => {
  const ctx = fakeCtx(
    async () =>
      new Response(JSON.stringify({ items: [{ id: 'a' }, { id: 'b' }] }), { status: 200 }),
  );
  const get = makeGoogleGet('drive', 'https://www.googleapis.com/drive/v3');
  const out = await get<{ items: Array<{ id: string }> }>(ctx, '/files', 'tok');
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].id, 'a');
});

test('makeGoogleSend: POST passes method, JSON body and both headers', async () => {
  let seenUrl = '';
  let seenInit: RequestInit | undefined;
  const ctx = fakeCtx(async (url, init) => {
    seenUrl = String(url);
    seenInit = init;
    return new Response(JSON.stringify({ id: 'd1' }), { status: 200 });
  });
  const send = makeGoogleSend('gmail', 'https://gmail.googleapis.com/v1');
  const out = await send<{ id: string }>(ctx, 'POST', '/users/me/drafts', 'tok', { a: 1 });
  assert.equal(seenUrl, 'https://gmail.googleapis.com/v1/users/me/drafts');
  assert.equal(seenInit?.method, 'POST');
  assert.equal(seenInit?.body, JSON.stringify({ a: 1 }));
  const h = seenInit?.headers as Record<string, string>;
  assert.equal(h.Authorization, 'Bearer tok');
  assert.equal(h['Content-Type'], 'application/json');
  assert.deepEqual(out, { id: 'd1' });
});

test('makeGoogleSend: DELETE with no body sends neither body nor content type', async () => {
  let seenInit: RequestInit | undefined;
  const ctx = fakeCtx(async (_url, init) => {
    seenInit = init;
    return new Response(null, { status: 204 });
  });
  const send = makeGoogleSend('calendar', 'https://www.googleapis.com/calendar/v3');
  await send(ctx, 'DELETE', '/calendars/primary/events/e1', 'tok');
  assert.equal(seenInit?.method, 'DELETE');
  assert.equal(seenInit?.body, undefined);
  const h = seenInit?.headers as Record<string, string>;
  assert.equal(h.Authorization, 'Bearer tok');
  assert.equal('Content-Type' in h, false);
});

test('makeGoogleSend: 403 throws status, not the request body', async () => {
  const ctx = fakeCtx(async () => new Response('forbidden by policy', { status: 403 }));
  const send = makeGoogleSend('gmail', 'https://gmail.googleapis.com/v1');
  await assert.rejects(
    send(ctx, 'POST', '/users/me/drafts', 'tok', { to: 'rider@example.com' }),
    (err: Error) => {
      assert.match(
        err.message,
        /^gmail POST \/users\/me\/drafts returned 403: forbidden by policy/,
      );
      assert.doesNotMatch(err.message, /rider@example\.com/);
      return true;
    },
  );
});

test('makeGoogleSend: error body is cut at 300 characters', async () => {
  const ctx = fakeCtx(async () => new Response('x'.repeat(1000), { status: 500 }));
  const send = makeGoogleSend('gmail', 'https://gmail.googleapis.com/v1');
  await assert.rejects(send(ctx, 'POST', '/p', 'tok', {}), (err: Error) => {
    assert.ok(err.message.endsWith(`: ${'x'.repeat(300)}`));
    return true;
  });
});

test('makeGoogleSend: 204 and empty 2xx body resolve to undefined', async () => {
  const send = makeGoogleSend('gmail', 'https://gmail.googleapis.com/v1');
  const a = await send(
    fakeCtx(async () => new Response(null, { status: 204 })),
    'DELETE',
    '/x',
    't',
  );
  const b = await send(
    fakeCtx(async () => new Response('', { status: 200 })),
    'POST',
    '/x',
    't',
    {},
  );
  assert.equal(a, undefined);
  assert.equal(b, undefined);
});

test('makeGoogleSend: a 2xx with a non-JSON body throws GoogleResponseParseError without the body', async () => {
  const ctx = fakeCtx(async () => new Response('<html>secret mail text</html>', { status: 200 }));
  const send = makeGoogleSend('gmail', 'https://gmail.googleapis.com/v1');
  await assert.rejects(send(ctx, 'POST', '/drafts', 'tok', { a: 1 }), (err: Error) => {
    assert.ok(err instanceof GoogleResponseParseError);
    assert.match(err.message, /gmail/);
    assert.match(err.message, /POST/);
    assert.match(err.message, /\/drafts/);
    assert.ok(!err.message.includes('secret mail text'));
    return true;
  });
});
