import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { z } from 'zod';
import { startMockServer } from './_test-server.ts';
import { ProviderAuthError, ProviderLimitError } from './errors.ts';
import { isLoopbackBaseUrl, OpenAICompatProvider } from './openai-compat.ts';
import { zodToCleanJsonSchema } from './schema-util.ts';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

test('isLoopbackBaseUrl: detects 127.0.0.1, localhost, ::1, and [::1]', () => {
  assert.equal(isLoopbackBaseUrl('http://127.0.0.1:1234/v1'), true);
  assert.equal(isLoopbackBaseUrl('http://127.0.0.1:1234/v1/'), true);
  assert.equal(isLoopbackBaseUrl('http://localhost:8000/v1'), true);
  assert.equal(isLoopbackBaseUrl('https://LOCALHOST/v1'), true);
  assert.equal(isLoopbackBaseUrl('http://[::1]:1234/v1'), true);
  assert.equal(isLoopbackBaseUrl('http://[::1]/v1'), true);

  assert.equal(isLoopbackBaseUrl('https://api.example.com/v1'), false);
  assert.equal(isLoopbackBaseUrl('http://192.168.1.50:1234/v1'), false);
  assert.equal(isLoopbackBaseUrl('http://127.0.0.1.example.com/v1'), false);
  assert.equal(isLoopbackBaseUrl('not-a-valid-url'), false);
});

test('openai-compat: default loopback URL strips trailing slashes, sets local locality/billing, costUsd 0', async () => {
  const defaultProvider = new OpenAICompatProvider({
    baseUrl: 'http://127.0.0.1:1234/v1/',
    chatModel: 'local-model',
  });
  assert.equal(defaultProvider.name, 'openai-compat');
  assert.equal(defaultProvider.locality, 'local');
  assert.equal(defaultProvider.billing, 'local');
  assert.equal(defaultProvider.capabilities.has('embed-local'), true);

  const { url, server, received } = await startMockServer([
    {
      method: 'POST',
      path: '/v1/chat/completions',
      body: {
        choices: [{ message: { content: 'freshly baked bread' } }],
        usage: { prompt_tokens: 1_000, completion_tokens: 250 },
      },
    },
  ]);
  try {
    const p = new OpenAICompatProvider({
      baseUrl: `${url}/v1///`,
      chatModel: 'local-model',
      maxTokens: 1024,
      meta: { inputPricePerM: 5, outputPricePerM: 15 },
    });
    assert.equal(p.locality, 'local');
    assert.equal(p.billing, 'local');

    const res = await p.invoke({
      systemPrompt: 'Be brief.',
      messages: [{ role: 'user', content: 'Say hello' }],
      temperature: 0.2,
    });

    assert.equal(received.length, 1);
    assert.equal(received[0].path, '/v1/chat/completions');
    assert.deepEqual(received[0].body, {
      model: 'local-model',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say hello' },
      ],
      max_tokens: 1024,
      temperature: 0.2,
    });
    assert.equal(res.text, 'freshly baked bread');
    assert.equal('structured' in res, false);
    assert.deepEqual(res.usage, { inputTokens: 1_000, outputTokens: 250 });
    assert.equal(res.costUsd, 0);
    assert.equal(res.provider, 'openai-compat');
  } finally {
    server.close();
  }
});

test('openai-compat: remote URL sets cloud/metered, sends Authorization Bearer, computes costUsd from meta', async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        return {
          choices: [{ message: { content: 'remote reply' } }],
          usage: {
            prompt_tokens: 1_000_000,
            completion_tokens: 500_000,
            prompt_tokens_details: { cached_tokens: 200_000 },
          },
        };
      },
      async text() {
        return '';
      },
    } as Response;
  }) as typeof fetch;

  const p = new OpenAICompatProvider({
    baseUrl: 'https://api.example.com/v1/',
    chatModel: 'gpt-example',
    apiKey: 'test-token-123',
    meta: { inputPricePerM: 2.0, outputPricePerM: 6.0 },
  });

  assert.equal(p.locality, 'cloud');
  assert.equal(p.billing, 'metered');
  assert.equal(p.capabilities.has('embed-local'), false);

  const res = await p.invoke({
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 256,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.get('authorization'), 'Bearer test-token-123');
  assert.equal(headers.get('content-type'), 'application/json');

  assert.equal(res.text, 'remote reply');
  assert.deepEqual(res.usage, {
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    cachedInputTokens: 200_000,
  });
  // 1M * $2 + 0.5M * $6 = $5.00
  assert.ok(Math.abs(res.costUsd - 5.0) < 1e-9, `expected $5.00, got ${res.costUsd}`);
});

test('openai-compat: omits Authorization header when apiKey is not configured', async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        return { choices: [{ message: { content: 'ok' } }], usage: {} };
      },
      async text() {
        return '';
      },
    } as Response;
  }) as typeof fetch;

  const p = new OpenAICompatProvider({
    baseUrl: 'http://127.0.0.1:1234/v1',
    chatModel: 'local-model',
  });
  await p.invoke({ messages: [{ role: 'user', content: 'hi' }] });

  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.has('authorization'), false);
});

test('openai-compat: explicit locality override on LAN IP sets local billing and costUsd 0', async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        return {
          choices: [{ message: { content: 'lan reply' } }],
          usage: { prompt_tokens: 500_000, completion_tokens: 500_000 },
        };
      },
      async text() {
        return '';
      },
    } as Response;
  }) as typeof fetch;

  const p = new OpenAICompatProvider({
    baseUrl: 'http://192.168.1.42:1234/v1',
    chatModel: 'lan-model',
    locality: 'local',
    meta: { inputPricePerM: 3.0, outputPricePerM: 9.0 },
  });

  assert.equal(p.locality, 'local');
  assert.equal(p.billing, 'local');
  assert.equal(p.capabilities.has('embed-local'), true);

  const res = await p.invoke({ messages: [{ role: 'user', content: 'hello lan' }] });
  assert.equal(calls[0].url, 'http://192.168.1.42:1234/v1/chat/completions');
  assert.equal(res.costUsd, 0);
});

test('openai-compat: outputSchema sends strict: false without $schema and validates optional Zod fields', async () => {
  const schema = z.object({
    topic: z.string(),
    confidence: z.number(),
    notes: z.string().optional(),
  });
  const { url, server, received } = await startMockServer([
    {
      method: 'POST',
      path: '/v1/chat/completions',
      body: {
        choices: [{ message: { content: '{"topic":"gardening","confidence":0.9}' } }],
        usage: { prompt_tokens: 40, completion_tokens: 15 },
      },
    },
  ]);
  try {
    const p = new OpenAICompatProvider({ baseUrl: `${url}/v1`, chatModel: 'local-model' });
    const res = await p.invoke({
      messages: [{ role: 'user', content: 'classify' }],
      outputSchema: schema,
    });

    const sent = received[0].body as {
      response_format?: {
        type?: string;
        json_schema?: { name?: string; strict?: boolean; schema?: Record<string, unknown> };
      };
    };
    assert.equal(sent.response_format?.type, 'json_schema');
    assert.equal(sent.response_format?.json_schema?.name, 'response');
    assert.equal(sent.response_format?.json_schema?.strict, false);
    assert.deepEqual(sent.response_format?.json_schema?.schema, zodToCleanJsonSchema(schema));
    assert.equal('$schema' in (sent.response_format?.json_schema?.schema ?? {}), false);
    assert.deepEqual(res.structured, { topic: 'gardening', confidence: 0.9 });
  } finally {
    server.close();
  }
});

test('openai-compat: outputSchema rejects malformed JSON or schema mismatch', async () => {
  const schema = z.object({ count: z.number() });
  const { url, server } = await startMockServer([
    {
      method: 'POST',
      path: '/v1/chat/completions',
      body: {
        choices: [{ message: { content: '{"count":"not-a-number"}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    },
  ]);
  try {
    const p = new OpenAICompatProvider({ baseUrl: `${url}/v1`, chatModel: 'local-model' });
    await assert.rejects(
      p.invoke({ messages: [{ role: 'user', content: 'count' }], outputSchema: schema }),
      /structured output validation failed/,
    );
  } finally {
    server.close();
  }
});

test('openai-compat: embed posts to /embeddings with dimensions, L2-normalizes, sorts by index, exposes embedModelId', async () => {
  const { url, server, received } = await startMockServer([
    {
      method: 'POST',
      path: '/v1/embeddings',
      body: {
        data: [
          { index: 2, embedding: [0, 0] },
          { index: 0, embedding: [3, 4] },
          { index: 1, embedding: [0, 5] },
        ],
      },
    },
  ]);
  try {
    const p = new OpenAICompatProvider({
      baseUrl: `${url}/v1`,
      embedModel: 'nomic-embed',
      embedDims: 512,
    });
    assert.equal(p.embedModelId, 'nomic-embed');

    const vectors = await p.embed(['first', 'second', 'third']);
    assert.equal(received.length, 1);
    assert.equal(received[0].path, '/v1/embeddings');
    assert.deepEqual(received[0].body, {
      model: 'nomic-embed',
      input: ['first', 'second', 'third'],
      dimensions: 512,
    });
    assert.equal(vectors.length, 3);
    assert.ok(Math.abs(vectors[0][0] - 0.6) < 1e-12);
    assert.ok(Math.abs(vectors[0][1] - 0.8) < 1e-12);
    assert.deepEqual(vectors[1], [0, 1]);
    assert.deepEqual(vectors[2], [0, 0]);
  } finally {
    server.close();
  }
});

test('openai-compat: embed omits dimensions when embedDims is unset and wraps single string input', async () => {
  const { url, server, received } = await startMockServer([
    {
      method: 'POST',
      path: '/v1/embeddings',
      body: { data: [{ index: 0, embedding: [0, 2] }] },
    },
  ]);
  try {
    const p = new OpenAICompatProvider({ baseUrl: `${url}/v1`, embedModel: 'nomic-embed' });
    const vectors = await p.embed('single');
    assert.deepEqual(received[0].body, { model: 'nomic-embed', input: ['single'] });
    assert.deepEqual(vectors, [[0, 1]]);
  } finally {
    server.close();
  }
});

test('openai-compat: throws when chatModel or embedModel is unconfigured', async () => {
  const p = new OpenAICompatProvider();
  assert.equal(p.embedModelId, undefined);
  await assert.rejects(
    p.invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    /chatModel not configured/,
  );
  await assert.rejects(p.embed('hi'), /embedModel not configured/);
});

test('openai-compat: 429 throws ProviderLimitError on invoke and embed', async () => {
  const { url, server } = await startMockServer([
    { method: 'POST', path: '/v1/chat/completions', status: 429, body: { error: 'rate limited' } },
    { method: 'POST', path: '/v1/embeddings', status: 429, body: { error: 'rate limited' } },
  ]);
  try {
    const p = new OpenAICompatProvider({
      baseUrl: `${url}/v1`,
      chatModel: 'm',
      embedModel: 'e',
    });
    await assert.rejects(
      p.invoke({ messages: [{ role: 'user', content: 'hi' }] }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderLimitError);
        assert.equal(err.provider, 'openai-compat');
        return true;
      },
    );
    await assert.rejects(p.embed('hi'), (err: unknown) => {
      assert.ok(err instanceof ProviderLimitError);
      assert.equal(err.provider, 'openai-compat');
      return true;
    });
  } finally {
    server.close();
  }
});

test('openai-compat: 401 and 403 throw ProviderAuthError', async () => {
  for (const status of [401, 403]) {
    const { url, server } = await startMockServer([
      { method: 'POST', path: '/v1/chat/completions', status, body: { error: 'unauthorized' } },
      { method: 'POST', path: '/v1/embeddings', status, body: { error: 'unauthorized' } },
    ]);
    try {
      const p = new OpenAICompatProvider({
        baseUrl: `${url}/v1`,
        chatModel: 'm',
        embedModel: 'e',
      });
      await assert.rejects(
        p.invoke({ messages: [{ role: 'user', content: 'hi' }] }),
        (err: unknown) => {
          assert.ok(err instanceof ProviderAuthError);
          assert.equal(err.provider, 'openai-compat');
          return true;
        },
      );
      await assert.rejects(p.embed('hi'), (err: unknown) => {
        assert.ok(err instanceof ProviderAuthError);
        assert.equal(err.provider, 'openai-compat');
        return true;
      });
    } finally {
      server.close();
    }
  }
});

test('openai-compat: non-auth non-429 error throws plain Error with status', async () => {
  const { url, server } = await startMockServer([
    { method: 'POST', path: '/v1/chat/completions', status: 500, body: { error: 'boom' } },
  ]);
  try {
    const p = new OpenAICompatProvider({ baseUrl: `${url}/v1`, chatModel: 'm' });
    await assert.rejects(
      p.invoke({ messages: [{ role: 'user', content: 'hi' }] }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err instanceof ProviderLimitError, false);
        assert.equal(err instanceof ProviderAuthError, false);
        assert.match(err.message, /openai-compat chat 500/);
        return true;
      },
    );
  } finally {
    server.close();
  }
});
