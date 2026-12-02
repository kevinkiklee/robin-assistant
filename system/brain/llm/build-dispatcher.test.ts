import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { UsageLedger } from '../../agent/usage-ledger.ts';
import type { RobinDb } from '../memory/db.ts';
import { migration011 } from '../memory/migrations/011-agent-usage.ts';
import { migration025 } from '../memory/migrations/025-agent-outcomes.ts';
import { migration037 } from '../memory/migrations/037-agent-usage-compactions.ts';
import { migration042 } from '../memory/migrations/042-agent-usage-backend.ts';
import { startMockServer } from './_test-server.ts';
import { buildDispatcherFromConfig } from './build-dispatcher.ts';
import { SpendCapError } from './dispatcher.ts';
import { OfflineError } from './errors.ts';

test('buildDispatcher: builds providers from models config', () => {
  const d = buildDispatcherFromConfig(
    {
      roles: {
        classify: { provider: 'ollama', model: 'qwen3:8b', baseUrl: 'http://127.0.0.1:11434' },
      },
    },
    { env: {} },
  );
  const p = d.getProvider('classify');
  assert.equal(p.name, 'ollama');
});

test('buildDispatcher: throws on missing secret in strict mode', () => {
  assert.throws(
    () =>
      buildDispatcherFromConfig(
        { roles: { reasoning: { provider: 'anthropic', apiKeyEnv: 'NEVER_SET' } } },
        { env: {} },
      ),
    /NEVER_SET/,
  );
});

test('buildDispatcher: skips broken provider in lenient mode', () => {
  let warned = '';
  const d = buildDispatcherFromConfig(
    { roles: { reasoning: { provider: 'anthropic', apiKeyEnv: 'NEVER_SET' } } },
    {
      env: {},
      lenient: true,
      onWarn: (m) => {
        warned = m;
      },
    },
  );
  assert.match(warned, /NEVER_SET/);
  assert.throws(() => d.getProvider('reasoning'), /No provider assigned/);
});

test('buildDispatcher: wires a role fallback provider (usage-limit failover)', () => {
  const d = buildDispatcherFromConfig(
    {
      roles: {
        reasoning: {
          provider: 'ollama',
          model: 'qwen3:8b',
          fallback: { provider: 'ollama', model: 'qwen3:14b' },
        },
      },
    },
    { env: {} },
  );
  const primary = d.getProvider('reasoning');
  const fallback = d.getFallbackProvider('reasoning');
  assert.ok(fallback, 'a configured fallback is wired onto the role');
  assert.notStrictEqual(primary, fallback, 'the fallback is a distinct provider from the primary');
});

test('buildDispatcher: no fallback is wired when the role omits one', () => {
  const d = buildDispatcherFromConfig(
    { roles: { reasoning: { provider: 'ollama', model: 'qwen3:8b' } } },
    { env: {} },
  );
  assert.equal(d.getFallbackProvider('reasoning'), undefined);
});

test('buildDispatcher: a broken fallback is non-fatal in lenient mode (primary still works)', () => {
  let warned = '';
  const d = buildDispatcherFromConfig(
    {
      roles: {
        reasoning: {
          provider: 'ollama',
          model: 'qwen3:8b',
          fallback: { provider: 'anthropic', apiKeyEnv: 'NEVER_SET' },
        },
      },
    },
    {
      env: {},
      lenient: true,
      onWarn: (m) => {
        warned = m;
      },
    },
  );
  assert.match(warned, /fallback provider build failed/);
  assert.equal(d.getProvider('reasoning').name, 'ollama', 'the role still works on its primary');
  assert.equal(d.getFallbackProvider('reasoning'), undefined, 'the broken fallback is not wired');
});

test('buildDispatcher: reuses single provider instance across roles using same provider+model', () => {
  const d = buildDispatcherFromConfig(
    {
      roles: {
        classify: { provider: 'ollama', model: 'qwen3:8b' },
        summarize: { provider: 'ollama', model: 'qwen3:8b' },
      },
    },
    { env: {} },
  );
  assert.strictEqual(d.getProvider('classify'), d.getProvider('summarize'));
});

test('buildDispatcher: hands the usage ledger to claude-agent providers (primary + fallback)', () => {
  const ledger = new UsageLedger(new Database(':memory:') as unknown as RobinDb);
  const d = buildDispatcherFromConfig(
    {
      roles: {
        classify: {
          provider: 'claude-agent',
          model: 'claude-sonnet-4-6',
          fallback: { provider: 'claude-agent', model: 'claude-opus-4-8' },
        },
      },
    },
    { env: {}, ledger },
  );
  const held = (p: unknown) => (p as { ledger?: UsageLedger }).ledger;
  assert.strictEqual(held(d.getProvider('classify')), ledger);
  assert.strictEqual(held(d.getFallbackProvider('classify')), ledger);
});

test('buildDispatcher: claude-agent without a ledger records nothing (ledger optional)', () => {
  const d = buildDispatcherFromConfig(
    { roles: { classify: { provider: 'claude-agent', model: 'claude-sonnet-4-6' } } },
    { env: {} },
  );
  assert.equal((d.getProvider('classify') as unknown as { ledger?: unknown }).ledger, undefined);
});

test('buildDispatcher: a role effort gets its own provider instance; same-model roles without it share', () => {
  const d = buildDispatcherFromConfig(
    {
      roles: {
        reasoning: { provider: 'claude-agent', model: 'claude-sonnet-4-6' },
        summarize: { provider: 'claude-agent', model: 'claude-sonnet-4-6' },
        classify: { provider: 'claude-agent', model: 'claude-sonnet-4-6', effort: 'low' },
      },
    },
    { env: {} },
  );
  const effortOf = (p: unknown) => (p as { effort?: string }).effort;
  assert.strictEqual(d.getProvider('reasoning'), d.getProvider('summarize'));
  assert.notStrictEqual(d.getProvider('classify'), d.getProvider('reasoning'));
  assert.equal(effortOf(d.getProvider('classify')), 'low');
  assert.equal(effortOf(d.getProvider('reasoning')), undefined, 'default unchanged');
});

test('buildDispatcher: passes embedDims to OllamaProvider (embed-local role)', async () => {
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
  ]);
  const d = buildDispatcherFromConfig(
    {
      roles: {
        'embed-local': {
          provider: 'ollama',
          model: 'qwen3-embedding:0.6b',
          baseUrl: url,
          embedDims: 1024,
        },
      },
    },
    { env: {} },
  );
  await d.embed('embed-local', 'hello', { kind: 'document' });
  assert.equal((received[0].body as { dimensions?: number }).dimensions, 1024);
  server.close();
});

function makeUsageDb(): RobinDb {
  const db = new Database(':memory:') as unknown as RobinDb;
  migration011.up(db);
  migration025.up(db);
  migration037.up(db);
  migration042.up(db);
  return db;
}

test('buildDispatcher: builds agy and hands ledger to primary + fallback', () => {
  const ledger = new UsageLedger(makeUsageDb());
  const d = buildDispatcherFromConfig(
    {
      roles: {
        classify: {
          provider: 'agy',
          model: 'gemini-3.8-flash-low',
          effort: 'low',
          binaryPath: '/opt/bin/agy',
          fallback: { provider: 'agy', model: 'gemini-3.8-pro' },
        },
      },
    },
    { env: {}, ledger },
  );
  const primary = d.getProvider('classify');
  const fallback = d.getFallbackProvider('classify');
  assert.equal(primary.name, 'agy');
  assert.equal(primary.locality, 'cloud');
  assert.equal(primary.billing, 'subscription');
  assert.ok(fallback);
  assert.notStrictEqual(primary, fallback);
  const held = (p: unknown) => (p as { ledger?: UsageLedger }).ledger;
  assert.strictEqual(held(primary), ledger);
  assert.strictEqual(held(fallback), ledger);
});

test('buildDispatcher: dedupes google chat vs embed as distinct instances and wires ledger to dispatcher only', async () => {
  const db = makeUsageDb();
  const ledger = new UsageLedger(db);
  const { url, server, received } = await startMockServer([
    {
      method: 'POST',
      path: '/v1beta/models/gemini-2.5-flash:generateContent',
      body: {
        candidates: [{ content: { parts: [{ text: 'hello from gemini' }] } }],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 },
      },
    },
    {
      method: 'POST',
      path: '/v1beta/models/gemini-embedding-2:embedContent',
      body: { embedding: { values: [0.5, 0.5] } },
    },
  ]);

  try {
    const d = buildDispatcherFromConfig(
      {
        roles: {
          classify: { provider: 'google', model: 'gemini-2.5-flash', baseUrl: url },
          embed: { provider: 'google', model: 'gemini-embedding-2', embedDims: 2, baseUrl: url },
        },
      },
      { env: { GEMINI_API_KEY: 'test-key' }, ledger },
    );

    const chatP = d.getProvider('classify');
    const embedP = d.getProvider('embed');
    assert.notStrictEqual(chatP, embedP, 'google chat and embed must be distinct instances');
    assert.equal(
      (chatP as unknown as { ledger?: unknown }).ledger,
      undefined,
      'GoogleProvider itself must not hold ledger',
    );

    const res = await d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.text, 'hello from gemini');
    assert.ok(res.costUsd > 0);
    assert.ok(
      d.getDailySpendUsd() > 0,
      'LLMDispatcher records metered google chat spend to ledger',
    );

    const vecs = await d.embed('embed', 'hello');
    assert.deepEqual(vecs, [[0.5, 0.5]]);
    assert.equal(received.length, 2);
  } finally {
    server.close();
  }
});

test('buildDispatcher: builds openai-compat (local loopback vs remote) and respects locality/baseUrl in key', () => {
  const d = buildDispatcherFromConfig(
    {
      roles: {
        classify: {
          provider: 'openai-compat',
          model: 'qwen3-8b',
          baseUrl: 'http://127.0.0.1:1234/v1',
        },
        reasoning: {
          provider: 'openai-compat',
          model: 'qwen3-8b',
          baseUrl: 'https://api.example.com/v1',
          apiKeyEnv: 'REMOTE_OPENAI_KEY',
        },
        summarize: {
          provider: 'openai-compat',
          model: 'qwen3-8b',
          baseUrl: 'http://192.168.1.50:1234/v1',
          locality: 'local',
        },
      },
    },
    { env: { REMOTE_OPENAI_KEY: 'sk-test' } },
  );

  const c = d.getProvider('classify');
  const r = d.getProvider('reasoning');
  const s = d.getProvider('summarize');
  assert.equal(c.name, 'openai-compat');
  assert.equal(c.locality, 'local');
  assert.equal(c.billing, 'local');
  assert.equal(r.locality, 'cloud');
  assert.equal(r.billing, 'metered');
  assert.equal(s.locality, 'local');
  assert.equal(s.billing, 'local');
  assert.notStrictEqual(c, r);
  assert.notStrictEqual(c, s);
});

test('buildDispatcher: wires offline target and diverts when network policy is offline', async () => {
  const { url, server } = await startMockServer([
    {
      method: 'POST',
      path: '/v1/chat/completions',
      body: {
        choices: [{ message: { content: 'offline reply' } }],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      },
    },
  ]);

  try {
    const d = buildDispatcherFromConfig(
      {
        roles: {
          classify: {
            provider: 'agy',
            model: 'gemini-3.8-flash-low',
            offline: {
              provider: 'openai-compat',
              model: 'local-qwen',
              baseUrl: `${url}/v1`,
            },
          },
        },
      },
      { env: {}, getNetworkPolicy: () => ({ mode: 'offline' }) },
    );

    const offlineP = d.getOfflineProvider('classify');
    assert.ok(offlineP);
    assert.equal(offlineP.name, 'openai-compat');
    assert.equal(offlineP.locality, 'local');

    const res = await d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.text, 'offline reply');
  } finally {
    server.close();
  }
});

test('buildDispatcher: rejects cloud offline target and offline on embed (strict throws, lenient warns & keeps primary)', () => {
  // Cloud offline target — strict throws
  assert.throws(
    () =>
      buildDispatcherFromConfig(
        {
          roles: {
            classify: {
              provider: 'agy',
              offline: { provider: 'anthropic' },
            },
          },
        },
        { env: {} },
      ),
    /local/i,
  );

  // Cloud offline target — lenient warns and keeps primary
  const warnings1: string[] = [];
  const d1 = buildDispatcherFromConfig(
    {
      roles: {
        classify: {
          provider: 'agy',
          offline: { provider: 'openai-compat', baseUrl: 'https://api.example.com/v1', model: 'x' },
        },
      },
    },
    { env: {}, lenient: true, onWarn: (m) => warnings1.push(m) },
  );
  assert.equal(d1.getProvider('classify').name, 'agy');
  assert.equal(d1.getOfflineProvider('classify'), undefined);
  assert.ok(warnings1.some((w) => /local/i.test(w)));

  // Offline on embed — strict throws
  assert.throws(
    () =>
      buildDispatcherFromConfig(
        {
          roles: {
            embed: {
              provider: 'google',
              model: 'gemini-embedding-2',
              offline: { provider: 'ollama', model: 'qwen3-embedding:0.6b' },
            },
          },
        },
        { env: { GEMINI_API_KEY: 'test-key' } },
      ),
    /embed/i,
  );

  // Offline on embed — lenient warns and keeps primary
  const warnings2: string[] = [];
  const d2 = buildDispatcherFromConfig(
    {
      roles: {
        embed: {
          provider: 'google',
          model: 'gemini-embedding-2',
          offline: { provider: 'ollama', model: 'qwen3-embedding:0.6b' },
        },
      },
    },
    { env: { GEMINI_API_KEY: 'test-key' }, lenient: true, onWarn: (m) => warnings2.push(m) },
  );
  assert.equal(d2.getProvider('embed').name, 'google');
  assert.equal(d2.getOfflineProvider('embed'), undefined);
  assert.ok(warnings2.some((w) => /embed/i.test(w)));
});

test('buildDispatcher: embed-only google does NOT activate $10/day cap; google/anthropic chat DOES', async () => {
  const db = makeUsageDb();
  const ledger = new UsageLedger(db);
  // Pre-seed $10 on provider-metered so a $10/day cap trips immediately.
  ledger.record({
    surface: 'provider-metered',
    label: 'prior',
    subtype: 'google',
    costUsd: 10,
    inputTokens: 1,
    outputTokens: 1,
    turns: 1,
    status: 'success',
  });

  // Embed-only google + subscription chat -> cap stays 0 (not activated).
  const dEmbedOnly = buildDispatcherFromConfig(
    {
      roles: {
        classify: { provider: 'agy' },
        embed: { provider: 'google', model: 'gemini-embedding-2' },
      },
    },
    { env: { GEMINI_API_KEY: 'test-key' }, ledger },
  );
  assert.equal(dEmbedOnly.getDailyCostCapUsd(), 0);

  // Google chat -> default $10/day cap activates and immediately rejects invoke with SpendCapError.
  const dGoogleChat = buildDispatcherFromConfig(
    {
      roles: {
        classify: { provider: 'google', model: 'gemini-2.5-flash' },
      },
    },
    { env: { GEMINI_API_KEY: 'test-key' }, ledger },
  );
  assert.equal(dGoogleChat.getDailyCostCapUsd(), 10);
  await assert.rejects(
    () => dGoogleChat.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => err instanceof SpendCapError,
  );

  // Anthropic chat -> default $10/day cap activates and immediately rejects invoke with SpendCapError.
  const dAnthropic = buildDispatcherFromConfig(
    {
      roles: {
        reasoning: { provider: 'anthropic', model: 'claude-opus-5-5' },
      },
    },
    { env: { CLAUDE_API_KEY: 'test-key' }, ledger },
  );
  assert.equal(dAnthropic.getDailyCostCapUsd(), 10);
  await assert.rejects(
    () => dAnthropic.invoke('reasoning', { messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => err instanceof SpendCapError,
  );

  // Metered fallback under a subscription primary also activates the default $10/day cap.
  const dMeteredFallback = buildDispatcherFromConfig(
    {
      roles: {
        classify: {
          provider: 'agy',
          fallback: { provider: 'google', model: 'gemini-2.5-flash' },
        },
      },
    },
    { env: { GEMINI_API_KEY: 'test-key' }, ledger },
  );
  assert.equal(dMeteredFallback.getDailyCostCapUsd(), 10);

  // Explicit ROBIN_LLM_DAILY_USD_CAP overrides the default.
  const dOverride = buildDispatcherFromConfig(
    { roles: { classify: { provider: 'google', model: 'gemini-2.5-flash' } } },
    { env: { GEMINI_API_KEY: 'test-key', ROBIN_LLM_DAILY_USD_CAP: '25' }, ledger },
  );
  assert.equal(dOverride.getDailyCostCapUsd(), 25);
});

test('buildDispatcher: userData wires getNetworkPolicy from policies.yaml with fallback to null on invalid YAML', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-bd-net-'));
  try {
    mkdirSync(join(dir, 'config'), { recursive: true });
    writeFileSync(join(dir, 'config', 'policies.yaml'), 'network:\n  mode: offline\n', 'utf8');

    const d = buildDispatcherFromConfig(
      { roles: { classify: { provider: 'agy' } } },
      { env: {}, userData: dir },
    );
    await assert.rejects(
      () => d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] }),
      (err: unknown) => err instanceof OfflineError,
    );

    // Invalid policies.yaml falls back to null (online default) without throwing loadPolicies error.
    writeFileSync(join(dir, 'config', 'policies.yaml'), 'network:\n  mode: invalid_mode\n', 'utf8');
    const { url, server } = await startMockServer([
      {
        method: 'POST',
        path: '/api/chat',
        body: { message: { content: 'ok' }, prompt_eval_count: 1, eval_count: 1 },
      },
    ]);
    try {
      const d2 = buildDispatcherFromConfig(
        { roles: { classify: { provider: 'ollama', model: 'qwen3:8b', baseUrl: url } } },
        { env: {}, userData: dir },
      );
      const r = await d2.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(r.text, 'ok');
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildDispatcher: distinct embedModel tags do not collide in provider dedupe key', async () => {
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
    { method: 'POST', path: '/api/embed', body: { embeddings: [[0, 1]] } },
  ]);
  try {
    const d = buildDispatcherFromConfig(
      {
        roles: {
          embed: {
            provider: 'ollama',
            model: 'shared-model',
            embedModel: 'nomic-embed-text',
            baseUrl: url,
          },
          'embed-local': {
            provider: 'ollama',
            model: 'shared-model',
            embedModel: 'qwen3-embedding:0.6b',
            baseUrl: url,
          },
        },
      },
      { env: {} },
    );

    const p1 = d.getProvider('embed');
    const p2 = d.getProvider('embed-local');
    assert.notStrictEqual(p1, p2, 'distinct embedModel tags must not share one provider instance');

    await d.embed('embed', 'first');
    await d.embed('embed-local', 'second');
    assert.equal((received[0].body as { model?: string }).model, 'nomic-embed-text');
    assert.equal((received[1].body as { model?: string }).model, 'qwen3-embedding:0.6b');
  } finally {
    server.close();
  }
});

test('buildDispatcher: rejects invalid ROBIN_LLM_DAILY_USD_CAP in strict mode and warns with safe default in lenient mode', () => {
  for (const bad of ['', '   ', 'bad', 'NaN', 'Infinity', '-1']) {
    assert.throws(
      () =>
        buildDispatcherFromConfig(
          { roles: { classify: { provider: 'google', model: 'gemini-2.5-flash' } } },
          { env: { GEMINI_API_KEY: 'test-key', ROBIN_LLM_DAILY_USD_CAP: bad } },
        ),
      /ROBIN_LLM_DAILY_USD_CAP/,
      `expected strict mode to reject ROBIN_LLM_DAILY_USD_CAP=${JSON.stringify(bad)}`,
    );

    const warnings: string[] = [];
    const d = buildDispatcherFromConfig(
      { roles: { classify: { provider: 'google', model: 'gemini-2.5-flash' } } },
      {
        env: { GEMINI_API_KEY: 'test-key', ROBIN_LLM_DAILY_USD_CAP: bad },
        lenient: true,
        onWarn: (m) => warnings.push(m),
      },
    );
    assert.ok(
      warnings.some((w) => /ROBIN_LLM_DAILY_USD_CAP/.test(w)),
      `expected lenient warning for ROBIN_LLM_DAILY_USD_CAP=${JSON.stringify(bad)}`,
    );
    assert.equal(
      d.getDailyCostCapUsd(),
      10,
      'lenient fallback preserves metered default instead of silently disabling cap',
    );
  }

  // Valid explicit zero still disables the cap cleanly.
  const dZero = buildDispatcherFromConfig(
    { roles: { classify: { provider: 'google', model: 'gemini-2.5-flash' } } },
    { env: { GEMINI_API_KEY: 'test-key', ROBIN_LLM_DAILY_USD_CAP: ' 0 ' } },
  );
  assert.equal(dZero.getDailyCostCapUsd(), 0);
});

test('buildDispatcher: includes embedNumCtx in providerKey and passes it to OllamaProvider', async () => {
  const { url, server, received } = await startMockServer([
    { method: 'POST', path: '/api/embed', body: { embeddings: [[1, 0]] } },
    { method: 'POST', path: '/api/embed', body: { embeddings: [[0, 1]] } },
  ]);
  try {
    const d = buildDispatcherFromConfig(
      {
        roles: {
          embed: {
            provider: 'ollama',
            model: 'qwen3-embedding:0.6b',
            baseUrl: url,
          },
          'embed-local': {
            provider: 'ollama',
            model: 'qwen3-embedding:0.6b',
            baseUrl: url,
            embedNumCtx: 2048,
          },
        },
      },
      { env: {} },
    );

    const pDefault = d.getProvider('embed');
    const pCustom = d.getProvider('embed-local');
    assert.notStrictEqual(
      pDefault,
      pCustom,
      'different embedNumCtx values must produce distinct provider instances',
    );

    await d.embed('embed', 'first');
    await d.embed('embed-local', 'second');
    assert.deepEqual((received[0].body as { options?: unknown }).options, { num_ctx: 4096 });
    assert.deepEqual((received[1].body as { options?: unknown }).options, { num_ctx: 2048 });
  } finally {
    server.close();
  }
});
