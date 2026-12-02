import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { z } from 'zod';
import { startMockServer } from './_test-server.ts';
import {
  DEFAULT_OLLAMA_EMBED_NUM_CTX,
  OllamaProvider,
  QWEN3_EMBED_QUERY_PREFIX,
} from './ollama.ts';
import { zodToCleanJsonSchema } from './schema-util.ts';

test('ollama: invoke returns text + usage from mock /api/chat', async () => {
  const { url, server } = await startMockServer([
    {
      method: 'POST',
      path: '/api/chat',
      body: { message: { content: 'hello world' }, prompt_eval_count: 7, eval_count: 3 },
    },
  ]);
  const p = new OllamaProvider({ baseUrl: url, chatModel: 'm' });
  const r = await p.invoke({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.text, 'hello world');
  assert.equal(r.usage.inputTokens, 7);
  assert.equal(r.usage.outputTokens, 3);
  assert.equal(r.provider, 'ollama');
  server.close();
});

test('ollama: embed posts to /api/embed with input array and dimensions', async () => {
  const { url, server, received } = await startMockServer([
    {
      method: 'POST',
      path: '/api/embed',
      body: {
        embeddings: [
          [1, 0],
          [0, 1],
        ],
      },
    },
  ]);
  const p = new OllamaProvider({ baseUrl: url, chatModel: 'm', embedModel: 'e', embedDims: 1024 });
  const r = await p.embed(['one', 'two']);
  assert.deepEqual(r, [
    [1, 0],
    [0, 1],
  ]);
  assert.equal(received.length, 1);
  assert.equal(received[0].path, '/api/embed');
  assert.deepEqual(received[0].body, {
    model: 'e',
    input: ['one', 'two'],
    dimensions: 1024,
    options: { num_ctx: 4096 },
  });
  server.close();
});

test('ollama: embed omits dimensions when embedDims is unset and defaults num_ctx to 4096', async () => {
  assert.equal(DEFAULT_OLLAMA_EMBED_NUM_CTX, 4096);
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
  ]);
  const p = new OllamaProvider({ baseUrl: url, chatModel: 'm', embedModel: 'e' });
  await p.embed('one');
  assert.deepEqual(received[0].body, {
    model: 'e',
    input: ['one'],
    options: { num_ctx: 4096 },
  });
  server.close();
});

test('ollama: embed respects explicit embedNumCtx and falls back to numCtx before default', async () => {
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
  ]);
  try {
    const withNumCtx = new OllamaProvider({
      baseUrl: url,
      chatModel: 'm',
      embedModel: 'e',
      numCtx: 8192,
    });
    await withNumCtx.embed('one');
    assert.deepEqual((received[0].body as { options?: unknown }).options, { num_ctx: 8192 });

    const withEmbedNumCtx = new OllamaProvider({
      baseUrl: url,
      chatModel: 'm',
      embedModel: 'e',
      numCtx: 8192,
      embedNumCtx: 2048,
    });
    await withEmbedNumCtx.embed('two');
    assert.deepEqual((received[1].body as { options?: unknown }).options, { num_ctx: 2048 });
  } finally {
    server.close();
  }
});

test('ollama: query kind prepends the qwen3 instruction, document kind does not', async () => {
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
  ]);
  const p = new OllamaProvider({
    baseUrl: url,
    chatModel: 'm',
    embedModel: 'qwen3-embedding:0.6b',
  });
  await p.embed('where is the kettle', { kind: 'query' });
  await p.embed('where is the kettle', { kind: 'document' });
  await p.embed('where is the kettle');
  const inputs = received.map((r) => (r.body as { input: string[] }).input[0]);
  assert.equal(inputs[0], `${QWEN3_EMBED_QUERY_PREFIX}where is the kettle`);
  assert.equal(inputs[1], 'where is the kettle');
  assert.equal(inputs[2], 'where is the kettle');
  server.close();
});

test('ollama: query prefix is skipped for non-qwen3 embed models', async () => {
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
  ]);
  const p = new OllamaProvider({ baseUrl: url, chatModel: 'm', embedModel: 'nomic-embed-text' });
  await p.embed('hello', { kind: 'query' });
  assert.deepEqual((received[0].body as { input: string[] }).input, ['hello']);
  server.close();
});

test('ollama: embed L2-normalizes the returned vectors', async () => {
  const { url, server } = await startMockServer([
    {
      method: 'POST',
      path: '/api/embed',
      body: {
        embeddings: [
          [3, 4],
          [0, 0],
        ],
      },
    },
  ]);
  const p = new OllamaProvider({ baseUrl: url, chatModel: 'm', embedModel: 'e' });
  const r = await p.embed(['a', 'b']);
  assert.deepEqual(r[0], [0.6, 0.8]);
  assert.deepEqual(r[1], [0, 0]); // zero vector stays zero, no NaN
  server.close();
});

test('ollama: a Buffer input is sent as utf8 text', async () => {
  // Defense-in-depth: a Buffer (read back from a BLOB-affinity body row) must not reach the
  // wire as JSON `{"type":"Buffer",…}` — Ollama rejects an object where it wants a string.
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
  ]);
  const p = new OllamaProvider({ baseUrl: url, chatModel: 'm', embedModel: 'e' });
  const buf = Buffer.from('━'.repeat(20), 'utf8');
  // Cast simulates a mistyped caller handing the provider a non-string.
  await p.embed([buf as unknown as string]);
  const sent = received[0].body as { input: unknown[] };
  assert.equal(typeof sent.input[0], 'string');
  assert.equal(sent.input[0], '━'.repeat(20));
  server.close();
});

test('ollama: invoke sends num_ctx + think when configured', async () => {
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/chat', body: { message: { content: 'x' }, eval_count: 1 } },
  ]);
  const p = new OllamaProvider({ baseUrl: url, chatModel: 'm', numCtx: 32768, think: false });
  await p.invoke({ messages: [{ role: 'user', content: 'hi' }] });
  const sent = received[0].body as { options: { num_ctx?: number }; think?: boolean };
  assert.equal(sent.options.num_ctx, 32768);
  assert.equal(sent.think, false);
  server.close();
});

test('ollama: omits num_ctx + think when not configured', async () => {
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/chat', body: { message: { content: 'x' }, eval_count: 1 } },
  ]);
  const p = new OllamaProvider({ baseUrl: url, chatModel: 'm' });
  await p.invoke({ messages: [{ role: 'user', content: 'hi' }] });
  const sent = received[0].body as { options: Record<string, unknown>; think?: boolean };
  assert.equal('num_ctx' in sent.options, false);
  assert.equal('think' in sent, false);
  server.close();
});

test('ollama: invoke throws on non-OK status', async () => {
  const { url, server } = await startMockServer([
    { method: 'POST', path: '/api/chat', status: 500, body: { error: 'broken' } },
  ]);
  try {
    const p = new OllamaProvider({ baseUrl: url, chatModel: 'm' });
    await assert.rejects(
      p.invoke({ messages: [{ role: 'user', content: 'hi' }] }),
      /ollama chat 500/,
    );
  } finally {
    server.close();
  }
});

test('ollama: declares local locality, local billing, reasoning and embed-local capabilities', () => {
  const p = new OllamaProvider({ chatModel: 'm' });
  assert.equal(p.locality, 'local');
  assert.equal(p.billing, 'local');
  assert.equal(p.capabilities.has('reasoning'), true);
  assert.equal(p.capabilities.has('embed-local'), true);
  assert.equal(p.capabilities.has('classify'), true);
  assert.equal(p.capabilities.has('summarize'), true);
  assert.equal(p.capabilities.has('embed'), true);
});

test('ollama: outputSchema sends format JSON schema to /api/chat and returns validated structured output', async () => {
  const schema = z.object({ label: z.string(), confidence: z.number() });
  const { url, server, received } = await startMockServer([
    {
      method: 'POST',
      path: '/api/chat',
      body: {
        message: { content: '{"label":"cooking","confidence":0.95}' },
        prompt_eval_count: 10,
        eval_count: 8,
      },
    },
  ]);
  try {
    const p = new OllamaProvider({ baseUrl: url, chatModel: 'm' });
    const r = await p.invoke({
      messages: [{ role: 'user', content: 'classify this' }],
      outputSchema: schema,
    });
    const sent = received[0].body as { format?: Record<string, unknown> };
    assert.deepEqual(sent.format, zodToCleanJsonSchema(schema));
    assert.equal('$schema' in (sent.format ?? {}), false);
    assert.deepEqual(r.structured, { label: 'cooking', confidence: 0.95 });
  } finally {
    server.close();
  }
});

test('ollama: omits format and structured when outputSchema is unset', async () => {
  const { url, server, received } = await startMockServer([
    {
      method: 'POST',
      path: '/api/chat',
      body: { message: { content: 'plain text' }, prompt_eval_count: 5, eval_count: 2 },
    },
  ]);
  try {
    const p = new OllamaProvider({ baseUrl: url, chatModel: 'm' });
    const r = await p.invoke({ messages: [{ role: 'user', content: 'hi' }] });
    const sent = received[0].body as Record<string, unknown>;
    assert.equal('format' in sent, false);
    assert.equal('structured' in r, false);
  } finally {
    server.close();
  }
});

test('ollama: outputSchema throws structured output validation failed on invalid output', async () => {
  const schema = z.object({ label: z.string() });
  const { url, server } = await startMockServer([
    {
      method: 'POST',
      path: '/api/chat',
      body: { message: { content: 'not json at all' }, prompt_eval_count: 5, eval_count: 3 },
    },
  ]);
  try {
    const p = new OllamaProvider({ baseUrl: url, chatModel: 'm' });
    await assert.rejects(
      p.invoke({ messages: [{ role: 'user', content: 'hi' }], outputSchema: schema }),
      /structured output validation failed/,
    );
  } finally {
    server.close();
  }
});

test('ollama: embed wires opts.timeoutMs to AbortSignal and aborts hanging requests', async () => {
  const realFetch = globalThis.fetch;
  let seenSignal: AbortSignal | undefined;
  try {
    globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('aborted')),
          { once: true },
        );
      });
    }) as typeof fetch;

    const p = new OllamaProvider({ chatModel: 'm', embedModel: 'e' });
    await assert.rejects(() => p.embed('sourdough starter', { timeoutMs: 25 }), /timed out/i);
    assert.ok(seenSignal, 'embed fetch should receive an AbortSignal');
    assert.equal(seenSignal.aborted, true);
  } finally {
    globalThis.fetch = realFetch;
  }

  // Verify against a real hanging HTTP socket that the client aborts the connection promptly.
  let serverSawClose = false;
  const openSockets = new Set<import('node:http').ServerResponse>();
  const server = createServer((req, res) => {
    req.resume();
    openSockets.add(res);
    req.on('close', () => {
      serverSawClose = true;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  try {
    const p = new OllamaProvider({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      chatModel: 'm',
      embedModel: 'e',
    });
    const t0 = performance.now();
    await assert.rejects(() => p.embed('sourdough starter', { timeoutMs: 40 }));
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 500, `expected abort well under 500ms, took ${elapsed.toFixed(1)}ms`);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(serverSawClose, true, 'hanging request should be aborted on timeout');
  } finally {
    for (const res of openSockets) res.destroy();
    server.closeAllConnections?.();
    server.close();
  }
});

test('ollama: outputSchema throws structured output validation failed on schema mismatch', async () => {
  const schema = z.object({ count: z.number() });
  const { url, server } = await startMockServer([
    {
      method: 'POST',
      path: '/api/chat',
      body: { message: { content: '{"count":"bad"}' }, prompt_eval_count: 5, eval_count: 3 },
    },
  ]);
  try {
    const p = new OllamaProvider({ baseUrl: url, chatModel: 'm' });
    await assert.rejects(
      p.invoke({ messages: [{ role: 'user', content: 'hi' }], outputSchema: schema }),
      /structured output validation failed/,
    );
  } finally {
    server.close();
  }
});
