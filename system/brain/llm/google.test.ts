import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { z } from 'zod';
import { estimateCostUsd, priceFor } from '../../agent/pricing.ts';
import { ProviderAuthError, ProviderLimitError } from './errors.ts';
import { GoogleProvider } from './google.ts';
import { zodToCleanJsonSchema } from './schema-util.ts';

type FetchCall = { url: string; init: RequestInit | undefined };

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * Install a fetch mock that returns queued responses in order. Each entry is
 * a `{ status?, headers?, body }` object. Captured calls are pushed onto `calls`.
 */
function mockFetch(
  responses: Array<{ status?: number; headers?: Record<string, string>; body: unknown }>,
  calls: FetchCall[],
): void {
  let i = 0;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const r = responses[Math.min(i, responses.length - 1)];
    i += 1;
    const status = r.status ?? 200;
    const headers = new Headers(r.headers);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers,
      async json() {
        return r.body;
      },
      async text() {
        return JSON.stringify(r.body);
      },
    } as Response;
  }) as typeof fetch;
}

function bodyOf(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init?.body)) as Record<string, unknown>;
}

const zeroSleep = async () => {};

test('google: invoke sends systemInstruction, maps assistant to model, returns text + usage + costUsd', async () => {
  const calls: FetchCall[] = [];
  mockFetch(
    [
      {
        body: {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Hello ' }, { text: 'world!' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 2_000,
            candidatesTokenCount: 500,
          },
        },
      },
    ],
    calls,
  );

  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  const result = await p.invoke({
    systemPrompt: 'Be concise.',
    messages: [
      { role: 'system', content: 'Follow house style.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'user', content: 'How are you?' },
    ],
    temperature: 0.3,
  });

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
  );
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], 'test-key');

  const body = bodyOf(calls[0]);
  assert.deepEqual(body.systemInstruction, {
    parts: [{ text: 'Be concise.\n\nFollow house style.' }],
  });
  assert.deepEqual(body.contents, [
    { role: 'user', parts: [{ text: 'Hi' }] },
    { role: 'model', parts: [{ text: 'Hello' }] },
    { role: 'user', parts: [{ text: 'How are you?' }] },
  ]);
  assert.deepEqual(body.generationConfig, {
    maxOutputTokens: 8192,
    temperature: 0.3,
  });

  assert.equal(result.text, 'Hello world!');
  assert.equal(result.provider, 'google');
  assert.equal('structured' in result, false);
  assert.deepEqual(result.usage, { inputTokens: 2_000, outputTokens: 500 });
  const expectedCost = estimateCostUsd('gemini-3.8-flash', {
    inputTokens: 2_000,
    outputTokens: 500,
  });
  assert.ok(result.costUsd > 0);
  assert.ok(Math.abs(result.costUsd - expectedCost) < 1e-12);
});

test('google: invoke honors custom chatModel, maxTokens, and cfg.meta pricing overrides', async () => {
  const calls: FetchCall[] = [];
  mockFetch(
    [
      {
        body: {
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1_000_000, candidatesTokenCount: 1_000_000 },
        },
      },
    ],
    calls,
  );

  const p = new GoogleProvider({
    apiKey: 'test-key',
    chatModel: 'gemini-2.5-pro',
    maxTokens: 2048,
    meta: { inputPricePerM: 2.0, outputPricePerM: 12.0 },
    sleep: zeroSleep,
  });
  const result = await p.invoke({ messages: [{ role: 'user', content: 'ping' }], maxTokens: 512 });

  assert.ok(calls[0].url.endsWith('/v1beta/models/gemini-2.5-pro:generateContent'));
  const body = bodyOf(calls[0]);
  assert.deepEqual(body.generationConfig, { maxOutputTokens: 512 });
  assert.equal('systemInstruction' in body, false);
  // 1M * $2 + 1M * $12 = $14
  assert.ok(Math.abs(result.costUsd - 14) < 1e-9, `expected $14, got ${result.costUsd}`);
});

test('google: outputSchema sends responseMimeType + responseJsonSchema without $schema and validates output', async () => {
  const schema = z.object({ answer: z.string(), count: z.number() });
  const calls: FetchCall[] = [];
  mockFetch(
    [
      {
        body: {
          candidates: [
            {
              content: { parts: [{ text: '{"answer":"yes","count":3}' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
        },
      },
    ],
    calls,
  );

  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  const result = await p.invoke({
    messages: [{ role: 'user', content: 'extract' }],
    outputSchema: schema,
  });

  const body = bodyOf(calls[0]);
  const genCfg = body.generationConfig as Record<string, unknown>;
  assert.equal(genCfg.responseMimeType, 'application/json');
  assert.deepEqual(genCfg.responseJsonSchema, zodToCleanJsonSchema(schema));
  assert.equal('$schema' in (genCfg.responseJsonSchema as Record<string, unknown>), false);
  assert.deepEqual(result.structured, { answer: 'yes', count: 3 });
});

test('google: outputSchema rejects invalid JSON or schema mismatch', async () => {
  const schema = z.object({ ok: z.boolean() });
  const calls: FetchCall[] = [];
  mockFetch(
    [
      {
        body: {
          candidates: [{ content: { parts: [{ text: '{"ok":"nope"}' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        },
      },
    ],
    calls,
  );

  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  await assert.rejects(
    p.invoke({ messages: [{ role: 'user', content: 'check' }], outputSchema: schema }),
    /structured output validation failed/,
  );
});

test('google: skips thought parts, counts thoughtsTokenCount in outputTokens and costUsd, maps cachedContentTokenCount', async () => {
  const schema = z.object({ ok: z.boolean() });
  const calls: FetchCall[] = [];
  mockFetch(
    [
      {
        body: {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ thought: true, text: 'scratchpad' }, { text: '{"ok":true}' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 1_000,
            candidatesTokenCount: 200,
            thoughtsTokenCount: 300,
            cachedContentTokenCount: 400,
          },
        },
      },
    ],
    calls,
  );

  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  const result = await p.invoke({
    messages: [{ role: 'user', content: 'think and answer' }],
    outputSchema: schema,
  });

  assert.equal(result.text, '{"ok":true}');
  assert.deepEqual(result.structured, { ok: true });
  assert.equal(result.usage.inputTokens, 1_000);
  assert.equal(result.usage.outputTokens, 500);
  assert.equal(result.usage.cachedInputTokens, 400);

  // Uncached prompt = 1000 - 400 = 600, cached read = 400, total output (candidates + thoughts) = 500.
  const expectedCost = estimateCostUsd('gemini-3.8-flash', {
    inputTokens: 600,
    outputTokens: 500,
    cacheReadTokens: 400,
  });
  assert.ok(
    Math.abs(result.costUsd - expectedCost) < 1e-12,
    `expected ${expectedCost}, got ${result.costUsd}`,
  );
});

test('google: throws descriptive error when promptFeedback.blockReason is set', async () => {
  const calls: FetchCall[] = [];
  mockFetch([{ body: { promptFeedback: { blockReason: 'SAFETY' } } }], calls);
  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  await assert.rejects(p.invoke({ messages: [{ role: 'user', content: 'blocked' }] }), /SAFETY/);
});

test('google: throws descriptive error when candidates is empty', async () => {
  const calls: FetchCall[] = [];
  mockFetch([{ body: { candidates: [] } }], calls);
  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  await assert.rejects(
    p.invoke({ messages: [{ role: 'user', content: 'empty' }] }),
    /no candidates/i,
  );
});

test('google: throws descriptive error when candidate is blocked with no content parts', async () => {
  const calls: FetchCall[] = [];
  mockFetch([{ body: { candidates: [{ finishReason: 'SAFETY' }] } }], calls);
  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  await assert.rejects(p.invoke({ messages: [{ role: 'user', content: 'blocked' }] }), /SAFETY/);
});

test('google: throws descriptive error when candidate contains only thought parts (e.g. MAX_TOKENS)', async () => {
  const calls: FetchCall[] = [];
  mockFetch(
    [
      {
        body: {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ thought: true, text: 'still thinking about the problem...' }],
              },
              finishReason: 'MAX_TOKENS',
            },
          ],
          usageMetadata: { promptTokenCount: 100, thoughtsTokenCount: 512 },
        },
      },
    ],
    calls,
  );
  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  await assert.rejects(
    p.invoke({ messages: [{ role: 'user', content: 'solve this' }] }),
    /MAX_TOKENS/,
  );
});

test('google: throws descriptive error when non-schema candidate text is whitespace-only', async () => {
  const calls: FetchCall[] = [];
  mockFetch(
    [
      {
        body: {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: '   \n\t  ' }] },
              finishReason: 'STOP',
            },
          ],
        },
      },
    ],
    calls,
  );
  const p = new GoogleProvider({ apiKey: 'test-key', sleep: zeroSleep });
  await assert.rejects(p.invoke({ messages: [{ role: 'user', content: 'hi' }] }), /empty.*STOP/i);
});

test('google: exhausted 429 throws ProviderLimitError and respects numeric Retry-After up to 10s cap', async () => {
  const calls: FetchCall[] = [];
  const sleeps: number[] = [];
  mockFetch(
    [
      { status: 429, headers: { 'retry-after': '3' }, body: { error: 'rate limit' } },
      { status: 429, headers: { 'retry-after': '60' }, body: { error: 'rate limit' } },
      { status: 429, headers: { 'retry-after': '5' }, body: { error: 'rate limit' } },
      { status: 429, headers: { 'retry-after': '25' }, body: { error: 'rate limit' } },
    ],
    calls,
  );

  const p = new GoogleProvider({
    apiKey: 'test-key',
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  await assert.rejects(
    p.invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderLimitError);
      assert.equal(err.provider, 'google');
      assert.equal(err.retryAfterMs, 10_000);
      return true;
    },
  );
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, [3_000, 10_000, 5_000]);
});

test('google: whitespace-only Retry-After does not parse as 0', async () => {
  const calls: FetchCall[] = [];
  const sleeps: number[] = [];
  mockFetch(
    [{ status: 429, headers: { 'retry-after': '   ' }, body: { error: 'rate limit' } }],
    calls,
  );

  const p = new GoogleProvider({
    apiKey: 'test-key',
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  await assert.rejects(
    p.invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderLimitError);
      assert.equal(err.provider, 'google');
      assert.equal(err.retryAfterMs, undefined);
      return true;
    },
  );
  assert.equal(calls.length, 4);
  assert.equal(sleeps.length, 3);
});

test('google: 401 and 403 throw ProviderAuthError in 1 attempt without retrying', async () => {
  for (const status of [401, 403]) {
    const calls: FetchCall[] = [];
    mockFetch([{ status, body: { error: 'unauthorized' } }], calls);
    const p = new GoogleProvider({ apiKey: 'bad-key', sleep: zeroSleep });
    await assert.rejects(
      p.invoke({ messages: [{ role: 'user', content: 'hi' }] }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderAuthError);
        assert.equal(err.provider, 'google');
        return true;
      },
    );
    assert.equal(calls.length, 1);
  }
});

test('google: embed(single string) returns one vector', async () => {
  const calls: FetchCall[] = [];
  const vec = [0.1, 0.2, 0.3];
  mockFetch([{ body: { embedding: { values: vec } } }], calls);
  const p = new GoogleProvider({ apiKey: 'k', embedDims: 3, sleep: zeroSleep });
  const out = await p.embed('hello');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0], vec);

  const call = calls[0];
  assert.ok(call.url.includes(':embedContent'));
  const headers = call.init?.headers as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], 'k');
  const body = bodyOf(call);
  assert.deepEqual(body.content, { parts: [{ text: 'hello' }] });
  assert.equal(body.outputDimensionality, 3);
});

test('google: embed(array) returns one vector per input', async () => {
  const calls: FetchCall[] = [];
  const a = [1, 2, 3];
  const b = [4, 5, 6];
  mockFetch([{ body: { embeddings: [{ values: a }, { values: b }] } }], calls);
  const p = new GoogleProvider({ apiKey: 'k', embedDims: 3, sleep: zeroSleep });
  const out = await p.embed(['one', 'two']);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], a);
  assert.deepEqual(out[1], b);

  const call = calls[0];
  assert.ok(call.url.includes(':batchEmbedContents'));
  const body = bodyOf(call) as { requests: Array<{ content: unknown }> };
  assert.equal(body.requests.length, 2);
  assert.deepEqual(body.requests[0].content, { parts: [{ text: 'one' }] });
});

test('google: retries on 429 then succeeds', async () => {
  const calls: FetchCall[] = [];
  const vec = [0.5];
  mockFetch(
    [{ status: 429, body: { error: 'rate' } }, { body: { embedding: { values: vec } } }],
    calls,
  );
  const p = new GoogleProvider({ apiKey: 'k', embedDims: 1, sleep: zeroSleep });
  const out = await p.embed('hi');
  assert.deepEqual(out, [vec]);
  assert.equal(calls.length, 2);
});

test('google: throws with status after persistent 500', async () => {
  const calls: FetchCall[] = [];
  mockFetch([{ status: 500, body: { error: 'boom' } }], calls);
  const p = new GoogleProvider({ apiKey: 'k', sleep: zeroSleep });
  await assert.rejects(p.embed('hi'), /google 500/);
  assert.ok(calls.length >= 4, `expected >=4 attempts, got ${calls.length}`);
});

test('google: does not retry on 400', async () => {
  const calls: FetchCall[] = [];
  mockFetch([{ status: 400, body: { error: 'bad' } }], calls);
  const p = new GoogleProvider({ apiKey: 'k', sleep: zeroSleep });
  await assert.rejects(p.embed('hi'), /google 400/);
  assert.equal(calls.length, 1);
});

test('google: defaults match spec', async () => {
  const p = new GoogleProvider({ apiKey: 'k' });
  assert.equal(p.name, 'google');
  assert.equal(p.locality, 'cloud');
  assert.equal(p.billing, 'metered');
  assert.deepEqual([...p.capabilities], ['reasoning', 'summarize', 'classify', 'embed']);
  const expectedPrice = priceFor('gemini-3.8-flash');
  assert.equal(p.meta.inputPricePerM, expectedPrice.input);
  assert.equal(p.meta.outputPricePerM, expectedPrice.output);
});

test('google: invoke wires req.timeoutMs to AbortSignal and aborts retry sleep cleanly', async () => {
  let seenSignal: AbortSignal | undefined;
  let attempts = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    attempts += 1;
    seenSignal = init?.signal ?? undefined;
    return {
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '5' }),
      async text() {
        return 'rate limited';
      },
      async json() {
        return {};
      },
    } as Response;
  }) as typeof fetch;

  const p = new GoogleProvider({ apiKey: 'test-key' });
  await assert.rejects(
    () => p.invoke({ messages: [{ role: 'user', content: 'hi' }], timeoutMs: 30 }),
    /timed out/i,
  );
  assert.ok(seenSignal, 'fetch should receive an AbortSignal');
  assert.equal(seenSignal.aborted, true);
  assert.equal(attempts, 1, 'must not retry after timeout aborts backoff sleep');
});

test('google: embed wires opts.timeoutMs to AbortSignal and aborts retry sleep cleanly', async () => {
  for (const input of ['single', ['batch-1', 'batch-2']] as const) {
    let seenSignal: AbortSignal | undefined;
    let attempts = 0;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      attempts += 1;
      seenSignal = init?.signal ?? undefined;
      return {
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '5' }),
        async text() {
          return 'rate limited';
        },
        async json() {
          return {};
        },
      } as Response;
    }) as typeof fetch;

    const p = new GoogleProvider({ apiKey: 'test-key' });
    await assert.rejects(
      () => p.embed(input as string | string[], { timeoutMs: 30 }),
      /timed out/i,
    );
    assert.ok(seenSignal, 'embed fetch should receive an AbortSignal');
    assert.equal(seenSignal.aborted, true);
    assert.equal(attempts, 1, 'must not retry embed after timeout aborts backoff sleep');
  }
});

test('google: keep-alive transport reuses socket across embed calls, recovers stale sockets, and aborts on timeout', async () => {
  const remotePorts: number[] = [];
  let reqCount = 0;
  let hangMode = false;
  let dropNextOnce = false;
  const server = http.createServer((req, res) => {
    reqCount += 1;
    if (dropNextOnce) {
      dropNextOnce = false;
      req.socket.destroy();
      return;
    }
    if (hangMode) return;
    remotePorts.push(req.socket.remotePort ?? -1);
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
      res.end(JSON.stringify({ embedding: { values: [0.25, 0.5] } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const p = new GoogleProvider({
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}`,
      embedModel: 'gemini-embedding-2',
      sleep: zeroSleep,
    });
    assert.equal(p.embedModelId, 'gemini-embedding-2');

    const [v1] = await p.embed('sourdough hydration');
    const [v2] = await p.embed('gravel chain wax');
    assert.deepEqual(v1, [0.25, 0.5]);
    assert.deepEqual(v2, [0.25, 0.5]);
    assert.equal(remotePorts.length, 2);
    assert.equal(
      remotePorts[0],
      remotePorts[1],
      'second embed must reuse the pooled keep-alive socket',
    );

    // Simulate a peer closing an idle pooled socket right when a new request writes to it.
    dropNextOnce = true;
    const [v3] = await p.embed('knitting gauge');
    assert.deepEqual(v3, [0.25, 0.5]);
    assert.equal(reqCount, 4, 'stale pooled socket triggers one transparent fresh-socket retry');

    // Timeout aborts a hanging request cleanly.
    hangMode = true;
    await assert.rejects(() => p.embed('hang query', { timeoutMs: 40 }), /timed out|abort/i);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
