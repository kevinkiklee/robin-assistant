import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { UsageLedger } from '../../agent/usage-ledger.ts';
import type { NetworkPolicy } from '../../lib/network-state.ts';
import { TimeoutError } from '../../lib/with-timeout.ts';
import type { RobinDb } from '../memory/db.ts';
import { migration011 } from '../memory/migrations/011-agent-usage.ts';
import { migration025 } from '../memory/migrations/025-agent-outcomes.ts';
import { migration037 } from '../memory/migrations/037-agent-usage-compactions.ts';
import { migration042 } from '../memory/migrations/042-agent-usage-backend.ts';
import { LLMDispatcher, SpendCapError } from './dispatcher.ts';
import { OfflineError, ProviderAuthError, ProviderLimitError } from './errors.ts';
import type { InvokeRequest, LLMProvider, ProviderBilling, ProviderLocality } from './types.ts';

function mockProvider(name: string, text: string, costUsd = 0): LLMProvider {
  return {
    name,
    capabilities: new Set(['classify']),
    meta: { contextWindow: 4096, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => ({
      text,
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd,
      latencyMs: 0,
      provider: name,
    }),
  };
}

test('dispatcher: routes role to assigned provider', async () => {
  const d = new LLMDispatcher();
  d.register('p1', mockProvider('p1', 'from p1'));
  d.register('p2', mockProvider('p2', 'from p2'));
  d.assign('classify', 'p1');
  const r = await d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.text, 'from p1');
});

test('dispatcher: throws on unassigned role', async () => {
  const d = new LLMDispatcher();
  d.register('p1', mockProvider('p1', 'x'));
  await assert.rejects(async () => d.invoke('classify', { messages: [] }), /No provider assigned/);
});

test('dispatcher: throws when assigning unknown provider', () => {
  const d = new LLMDispatcher();
  assert.throws(() => d.assign('classify', 'nope'), /not registered/);
});

function throwingProvider(name: string, err: Error): LLMProvider {
  return {
    name,
    capabilities: new Set(['classify']),
    meta: { contextWindow: 4096, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw err;
    },
  };
}

/** A mock that records whether it was invoked — to assert the fallback is/isn't hit. */
function spyProvider(name: string): { provider: LLMProvider; calls: () => number } {
  let n = 0;
  return {
    calls: () => n,
    provider: {
      name,
      capabilities: new Set(['classify']),
      meta: { contextWindow: 4096, inputPricePerM: 0, outputPricePerM: 0 },
      invoke: async () => {
        n++;
        return {
          text: `from ${name}`,
          usage: { inputTokens: 0, outputTokens: 0 },
          costUsd: 0,
          latencyMs: 0,
          provider: name,
        };
      },
    },
  };
}

test('dispatcher: falls back to the fallback provider on a usage-limit outage', async () => {
  const d = new LLMDispatcher();
  d.register(
    'sonnet',
    throwingProvider(
      'sonnet',
      new Error('subscription limit: empty completion (throttled account returned no text)'),
    ),
  );
  d.register('opus', mockProvider('opus', 'from opus'));
  d.assign('reasoning', 'sonnet');
  d.assignFallback('reasoning', 'opus');

  const r = await d.invoke('reasoning', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.text, 'from opus', 'a usage-limited primary is retried on the fallback');
});

test('dispatcher: does NOT fall back on non-usage-limit errors (bad output / generic)', async () => {
  const d = new LLMDispatcher();
  const opus = spyProvider('opus');
  d.register('sonnet', throwingProvider('sonnet', new Error('json parse: bad output')));
  d.register('opus', opus.provider);
  d.assign('reasoning', 'sonnet');
  d.assignFallback('reasoning', 'opus');

  await assert.rejects(() => d.invoke('reasoning', { messages: [] }), /bad output/);
  assert.equal(opus.calls(), 0, 'a non-usage-limit error must propagate, never touch the fallback');
});

test('dispatcher: a healthy primary never touches the fallback', async () => {
  const d = new LLMDispatcher();
  const opus = spyProvider('opus');
  d.register('sonnet', mockProvider('sonnet', 'from sonnet'));
  d.register('opus', opus.provider);
  d.assign('reasoning', 'sonnet');
  d.assignFallback('reasoning', 'opus');

  const r = await d.invoke('reasoning', { messages: [] });
  assert.equal(r.text, 'from sonnet');
  assert.equal(opus.calls(), 0, 'the fallback is dormant while the primary is healthy');
});

test('dispatcher: a fallback that also fails surfaces ITS error', async () => {
  const d = new LLMDispatcher();
  d.register('sonnet', throwingProvider('sonnet', new Error('subscription limit: sonnet down')));
  d.register('opus', throwingProvider('opus', new Error('subscription limit: opus down too')));
  d.assign('reasoning', 'sonnet');
  d.assignFallback('reasoning', 'opus');

  await assert.rejects(() => d.invoke('reasoning', { messages: [] }), /opus down too/);
});

test('dispatcher: assignFallback rejects an unregistered provider', () => {
  const d = new LLMDispatcher();
  assert.throws(() => d.assignFallback('reasoning', 'ghost'), /not registered/);
});

// Bug F regression — any provider call must be bounded by the dispatcher's
// default ceiling so a hung provider can't wedge the caller's awaited promise.
test('dispatcher: invoke wraps provider call with default timeout', async () => {
  const hang: LLMProvider = {
    name: 'hang',
    capabilities: new Set(['classify']),
    meta: { contextWindow: 4096, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: () => new Promise(() => {}),
  };
  const d = new LLMDispatcher({ defaultInvokeTimeoutMs: 30 });
  d.register('hang', hang);
  d.assign('classify', 'hang');
  await assert.rejects(
    () => d.invoke('classify', { messages: [{ role: 'user', content: 'x' }] }),
    (err: unknown) => err instanceof TimeoutError,
  );
});

test('dispatcher: invoke honors per-request timeoutMs override', async () => {
  const hang: LLMProvider = {
    name: 'hang',
    capabilities: new Set(['classify']),
    meta: { contextWindow: 4096, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: () => new Promise(() => {}),
  };
  // Default is very generous; per-request override is what bounds the call.
  const d = new LLMDispatcher({ defaultInvokeTimeoutMs: 60_000 });
  d.register('hang', hang);
  d.assign('classify', 'hang');
  const started = Date.now();
  await assert.rejects(
    () =>
      d.invoke('classify', {
        messages: [{ role: 'user', content: 'x' }],
        timeoutMs: 30,
      }),
    (err: unknown) => err instanceof TimeoutError,
  );
  // Sanity: rejected against the override, not the default.
  assert.ok(Date.now() - started < 500, 'timeout fired against override, not default');
});

// Cloud-spend safety — once the rolling daily total reaches the cap, further
// invokes throw SpendCapError (message contains "spend cap exceeded" so the
// biographer circuit breaker reads it as an outage and won't lose data).
test('dispatcher: trips SpendCapError after the daily cap is reached', async () => {
  const d = new LLMDispatcher({ dailyCostCapUsd: 1 });
  d.register('p', mockProvider('p', 'ok', 0.6)); // $0.60 per call
  d.assign('classify', 'p');

  // First two calls succeed (0 → 0.60 → 1.20); the cap is checked BEFORE each
  // call, so the third — when the prior total (1.20) ≥ 1 — is rejected.
  await d.invoke('classify', { messages: [{ role: 'user', content: 'a' }] });
  await d.invoke('classify', { messages: [{ role: 'user', content: 'b' }] });
  assert.ok(d.getDailySpendUsd() >= 1);
  await assert.rejects(
    () => d.invoke('classify', { messages: [{ role: 'user', content: 'c' }] }),
    (err: unknown) => err instanceof SpendCapError && /spend cap exceeded/i.test(err.message),
  );
});

test('dispatcher: no cap (0) never blocks and does not track spend', async () => {
  const d = new LLMDispatcher(); // cap defaults to 0 = disabled
  d.register('p', mockProvider('p', 'ok', 5));
  d.assign('classify', 'p');
  for (let i = 0; i < 5; i++) {
    await d.invoke('classify', { messages: [{ role: 'user', content: 'x' }] });
  }
  assert.equal(d.getDailySpendUsd(), 0);
});

test('dispatcher: embed wraps provider call with default timeout', async () => {
  const hang: LLMProvider = {
    name: 'embed-hang',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 4096, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('not used');
    },
    embed: () => new Promise(() => {}),
  };
  const d = new LLMDispatcher({ defaultEmbedTimeoutMs: 30 });
  d.register('embed-hang', hang);
  d.assign('embed', 'embed-hang');
  await assert.rejects(
    () => d.embed('embed', 'hi'),
    (err: unknown) => err instanceof TimeoutError,
  );
});

function makeUsageDb(): RobinDb {
  const db = new Database(':memory:') as unknown as RobinDb;
  migration011.up(db);
  migration025.up(db);
  migration037.up(db);
  migration042.up(db);
  return db;
}

function typedSpyProvider(
  name: string,
  opts: {
    locality: ProviderLocality;
    billing: ProviderBilling;
    costUsd?: number;
    inputTokens?: number;
    outputTokens?: number;
    error?: Error;
    embedVec?: number[];
  },
): { provider: LLMProvider; calls: () => number; lastReq: () => InvokeRequest | undefined } {
  let n = 0;
  let captured: InvokeRequest | undefined;
  return {
    calls: () => n,
    lastReq: () => captured,
    provider: {
      name,
      locality: opts.locality,
      billing: opts.billing,
      capabilities: new Set(['classify', 'reasoning', 'embed']),
      meta: { contextWindow: 8192, inputPricePerM: 0, outputPricePerM: 0 },
      invoke: async (req) => {
        n++;
        captured = req;
        if (opts.error) throw opts.error;
        return {
          text: `from ${name}`,
          usage: {
            inputTokens: opts.inputTokens ?? 100,
            outputTokens: opts.outputTokens ?? 50,
          },
          costUsd: opts.costUsd ?? 0,
          latencyMs: 1,
          provider: name,
        };
      },
      ...(opts.embedVec
        ? {
            embed: async () => {
              n++;
              return [opts.embedVec!];
            },
          }
        : {}),
    },
  };
}

test('dispatcher: mode=offline diverts cloud primary to local role.offline', async () => {
  const net: NetworkPolicy = { mode: 'offline' };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const cloud = typedSpyProvider('cloud', { locality: 'cloud', billing: 'subscription' });
  const local = typedSpyProvider('local', { locality: 'local', billing: 'local' });
  d.register('cloud', cloud.provider);
  d.register('local', local.provider);
  d.assign('classify', 'cloud');
  d.assignOffline('classify', 'local');

  assert.strictEqual(d.getOfflineProvider('classify'), local.provider);
  const res = await d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.text, 'from local');
  assert.equal(cloud.calls(), 0);
  assert.equal(local.calls(), 1);
});

test('dispatcher: mode=online stays on cloud primary and does not touch role.offline', async () => {
  const net: NetworkPolicy = { mode: 'online' };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const cloud = typedSpyProvider('cloud', { locality: 'cloud', billing: 'subscription' });
  const local = typedSpyProvider('local', { locality: 'local', billing: 'local' });
  d.register('cloud', cloud.provider);
  d.register('local', local.provider);
  d.assign('classify', 'cloud');
  d.assignOffline('classify', 'local');

  const res = await d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.text, 'from cloud');
  assert.equal(cloud.calls(), 1);
  assert.equal(local.calls(), 0);
});

test('dispatcher: reason=unreachable diverts cloud primary to role.offline', async () => {
  const net: NetworkPolicy = {
    mode: 'local-only',
    set_by: 'auto',
    reason: 'quiet_hours+unreachable',
  };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const cloud = typedSpyProvider('cloud', { locality: 'cloud', billing: 'subscription' });
  const local = typedSpyProvider('local', { locality: 'local', billing: 'local' });
  d.register('cloud', cloud.provider);
  d.register('local', local.provider);
  d.assign('classify', 'cloud');
  d.assignOffline('classify', 'local');

  const res = await d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.text, 'from local');
  assert.equal(cloud.calls(), 0);
  assert.equal(local.calls(), 1);
});

test('dispatcher: offline without role.offline throws OfflineError without touching primary or cloud fallback', async () => {
  const net: NetworkPolicy = { mode: 'offline' };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const cloud = typedSpyProvider('cloud', { locality: 'cloud', billing: 'subscription' });
  const cloudFb = typedSpyProvider('cloud-fb', { locality: 'cloud', billing: 'metered' });
  d.register('cloud', cloud.provider);
  d.register('cloud-fb', cloudFb.provider);
  d.assign('reasoning', 'cloud');
  d.assignFallback('reasoning', 'cloud-fb');

  await assert.rejects(
    () => d.invoke('reasoning', { messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) =>
      err instanceof OfflineError &&
      err.role === 'reasoning' &&
      /offline \(network unavailable\)/i.test(err.message),
  );
  assert.equal(cloud.calls(), 0);
  assert.equal(cloudFb.calls(), 0);
});

test('dispatcher: local-only without unreachable uses role.offline when set, else proceeds on cloud primary', async () => {
  const net: NetworkPolicy = { mode: 'local-only', set_by: 'auto', reason: 'quiet_hours' };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const cloud1 = typedSpyProvider('cloud1', { locality: 'cloud', billing: 'subscription' });
  const cloud2 = typedSpyProvider('cloud2', { locality: 'cloud', billing: 'subscription' });
  const local = typedSpyProvider('local', { locality: 'local', billing: 'local' });
  d.register('cloud1', cloud1.provider);
  d.register('cloud2', cloud2.provider);
  d.register('local', local.provider);
  d.assign('classify', 'cloud1');
  d.assignOffline('classify', 'local');
  d.assign('reasoning', 'cloud2');

  const r1 = await d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r1.text, 'from local');
  assert.equal(cloud1.calls(), 0);
  assert.equal(local.calls(), 1);

  const r2 = await d.invoke('reasoning', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r2.text, 'from cloud2');
  assert.equal(cloud2.calls(), 1);
});

test('dispatcher: assignOffline rejects cloud providers, unregistered providers, and embed roles', () => {
  const d = new LLMDispatcher();
  const cloud = typedSpyProvider('cloud', { locality: 'cloud', billing: 'subscription' });
  const local = typedSpyProvider('local', { locality: 'local', billing: 'local' });
  d.register('cloud', cloud.provider);
  d.register('local', local.provider);

  assert.throws(() => d.assignOffline('classify', 'missing'), /not registered/i);
  assert.throws(() => d.assignOffline('classify', 'cloud'), /local/i);
  assert.throws(() => d.assignOffline('embed', 'local'), /embed/i);
  assert.throws(() => d.assignOffline('embed-local', 'local'), /embed/i);
  assert.equal(d.getOfflineProvider('classify'), undefined);
});

test('dispatcher: embed() NEVER diverts even when offline', async () => {
  const net: NetworkPolicy = { mode: 'offline' };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const cloudEmbed = typedSpyProvider('cloud-embed', {
    locality: 'cloud',
    billing: 'metered',
    embedVec: [0.1, 0.2],
  });
  d.register('cloud-embed', cloudEmbed.provider);
  d.assign('embed', 'cloud-embed');

  const vecs = await d.embed('embed', 'hello');
  assert.deepEqual(vecs, [[0.1, 0.2]]);
  assert.equal(cloudEmbed.calls(), 1);
});

test('dispatcher: invoke stamps effective timeoutMs (default and override) and role onto req', async () => {
  const d = new LLMDispatcher({ defaultInvokeTimeoutMs: 12_345 });
  const p = typedSpyProvider('p', { locality: 'local', billing: 'local' });
  d.register('p', p.provider);
  d.assign('summarize', 'p');

  await d.invoke('summarize', { messages: [{ role: 'user', content: 'a' }] });
  assert.equal(p.lastReq()?.timeoutMs, 12_345);
  assert.equal(p.lastReq()?.role, 'summarize');

  await d.invoke('summarize', { messages: [{ role: 'user', content: 'b' }], timeoutMs: 4_321 });
  assert.equal(p.lastReq()?.timeoutMs, 4_321);
});

test('dispatcher: embed stamps effective timeoutMs (default and override) onto opts', async () => {
  const seenOpts: Array<{ kind?: string; timeoutMs?: number } | undefined> = [];
  const d = new LLMDispatcher({ defaultEmbedTimeoutMs: 54_321 });
  d.register('emb', {
    name: 'emb',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    async invoke() {
      throw new Error('no invoke');
    },
    async embed(_text, opts) {
      seenOpts.push(opts);
      return [[1, 0]];
    },
  });
  d.assign('embed', 'emb');

  await d.embed('embed', 'a');
  await d.embed('embed', 'b', { kind: 'query', timeoutMs: 3_210 });
  assert.deepEqual(seenOpts, [{ timeoutMs: 54_321 }, { kind: 'query', timeoutMs: 3_210 }]);
});

test('dispatcher: ProviderLimitError triggers fallback; ProviderAuthError does not; offline skips cloud fallback', async () => {
  let net: NetworkPolicy = { mode: 'online' };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const limitPrimary = typedSpyProvider('limit-p', {
    locality: 'cloud',
    billing: 'subscription',
    error: new ProviderLimitError('agy', '429 quota'),
  });
  const authPrimary = typedSpyProvider('auth-p', {
    locality: 'cloud',
    billing: 'subscription',
    error: new ProviderAuthError('agy', 'not logged in'),
  });
  const localLimit = typedSpyProvider('local-limit', {
    locality: 'local',
    billing: 'local',
    error: new ProviderLimitError('openai-compat', '429 busy'),
  });
  const cloudFb = typedSpyProvider('cloud-fb', { locality: 'cloud', billing: 'subscription' });

  d.register('limit-p', limitPrimary.provider);
  d.register('auth-p', authPrimary.provider);
  d.register('local-limit', localLimit.provider);
  d.register('cloud-fb', cloudFb.provider);

  d.assign('classify', 'limit-p');
  d.assignFallback('classify', 'cloud-fb');
  const r = await d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.text, 'from cloud-fb');
  assert.equal(cloudFb.calls(), 1);

  d.assign('summarize', 'auth-p');
  d.assignFallback('summarize', 'cloud-fb');
  await assert.rejects(
    () => d.invoke('summarize', { messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => err instanceof ProviderAuthError,
  );
  assert.equal(cloudFb.calls(), 1);

  // Offline skips cloud fallback even when the local target throws ProviderLimitError
  net = { mode: 'offline' };
  d.assign('reasoning', 'local-limit');
  d.assignFallback('reasoning', 'cloud-fb');
  await assert.rejects(
    () => d.invoke('reasoning', { messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => err instanceof ProviderLimitError,
  );
  assert.equal(cloudFb.calls(), 1);
});

test('dispatcher: restart-safe provider-metered cap across instances via UsageLedger', async () => {
  const db = makeUsageDb();
  const ledger = new UsageLedger(db);

  // Subscription 'provider' rows must NEVER count toward metered cap.
  ledger.record({
    surface: 'provider',
    label: 'reasoning',
    subtype: 'claude-agent',
    costUsd: 50,
    inputTokens: 1000,
    outputTokens: 500,
    turns: 1,
    status: 'success',
  });

  const metered = typedSpyProvider('google', {
    locality: 'cloud',
    billing: 'metered',
    costUsd: 0.6,
    inputTokens: 120,
    outputTokens: 80,
  });
  const local = typedSpyProvider('ollama', { locality: 'local', billing: 'local', costUsd: 0 });
  const sub = typedSpyProvider('agy', { locality: 'cloud', billing: 'subscription', costUsd: 0 });

  const d1 = new LLMDispatcher({ dailyCostCapUsd: 1.0, ledger });
  d1.register('google', metered.provider);
  d1.assign('classify', 'google');

  assert.equal(d1.getDailySpendUsd(), 0, 'subscription surface rows do not count as metered spend');
  await d1.invoke('classify', { messages: [{ role: 'user', content: '1' }] });
  await d1.invoke('classify', { messages: [{ role: 'user', content: '2' }] });
  assert.ok(Math.abs(d1.getDailySpendUsd() - 1.2) < 1e-9);

  // Simulate daemon restart: brand-new dispatcher sharing the same SQLite ledger.
  const d2 = new LLMDispatcher({ dailyCostCapUsd: 1.0, ledger });
  d2.register('google', metered.provider);
  d2.register('ollama', local.provider);
  d2.register('agy', sub.provider);
  d2.assign('classify', 'google');
  d2.assign('summarize', 'ollama');
  d2.assign('reasoning', 'agy');

  assert.ok(Math.abs(d2.getDailySpendUsd() - 1.2) < 1e-9);
  await assert.rejects(
    () => d2.invoke('classify', { messages: [{ role: 'user', content: '3' }] }),
    (err: unknown) => err instanceof SpendCapError,
  );
  assert.equal(metered.calls(), 2, 'metered provider not called once cap is reached');

  // Local and subscription roles are NOT blocked by the tripped metered cap.
  assert.equal(
    (await d2.invoke('summarize', { messages: [{ role: 'user', content: 'x' }] })).text,
    'from ollama',
  );
  assert.equal(
    (await d2.invoke('reasoning', { messages: [{ role: 'user', content: 'y' }] })).text,
    'from agy',
  );

  // Subscription primary falling back to a metered fallback IS blocked by SpendCapError.
  const limitSub = typedSpyProvider('agy-limited', {
    locality: 'cloud',
    billing: 'subscription',
    error: new ProviderLimitError('agy', 'quota exceeded'),
  });
  d2.register('agy-limited', limitSub.provider);
  d2.assign('agentic', 'agy-limited');
  d2.assignFallback('agentic', 'google');
  await assert.rejects(
    () => d2.invoke('agentic', { messages: [{ role: 'user', content: 'z' }] }),
    (err: unknown) => err instanceof SpendCapError,
  );
  assert.equal(metered.calls(), 2, 'metered fallback not invoked when cap is already tripped');
});

test('dispatcher: records provider-metered ledger rows even when dailyCostCapUsd === 0', async () => {
  const db = makeUsageDb();
  const ledger = new UsageLedger(db);
  const metered = typedSpyProvider('anthropic', {
    locality: 'cloud',
    billing: 'metered',
    costUsd: 0.42,
    inputTokens: 200,
    outputTokens: 75,
  });

  const d = new LLMDispatcher({ dailyCostCapUsd: 0, ledger });
  d.register('anthropic', metered.provider);
  d.assign('reasoning', 'anthropic');

  await d.invoke('reasoning', { messages: [{ role: 'user', content: 'hi' }] });
  assert.ok(Math.abs(d.getDailySpendUsd() - 0.42) < 1e-9);

  const row = db
    .prepare(
      `SELECT surface, label, subtype, cost_usd, input_tokens, output_tokens, turns, status
         FROM agent_usage`,
    )
    .get() as Record<string, unknown>;
  assert.equal(row.surface, 'provider-metered');
  assert.equal(row.label, 'reasoning');
  assert.equal(row.subtype, 'anthropic');
  assert.equal(row.cost_usd, 0.42);
  assert.equal(row.input_tokens, 200);
  assert.equal(row.output_tokens, 75);
  assert.equal(row.turns, 1);
  assert.equal(row.status, 'success');
});

test('dispatcher: local-only mode does not fall back to a cloud provider when local offline target hits limit', async () => {
  const net: NetworkPolicy = { mode: 'local-only', set_by: 'auto', reason: 'quiet_hours' };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const cloud = typedSpyProvider('cloud', { locality: 'cloud', billing: 'subscription' });
  const cloudFb = typedSpyProvider('cloud-fb', { locality: 'cloud', billing: 'subscription' });
  const localLimit: LLMProvider = {
    name: 'local-limited',
    locality: 'local',
    billing: 'local',
    capabilities: new Set(['classify']),
    meta: { contextWindow: 8192, inputPricePerM: 0, outputPricePerM: 0 },
    async invoke() {
      throw new ProviderLimitError('local-limited', '429 busy');
    },
  };
  d.register('cloud', cloud.provider);
  d.register('cloud-fb', cloudFb.provider);
  d.register('local-limited', localLimit);
  d.assign('classify', 'cloud');
  d.assignFallback('classify', 'cloud-fb');
  d.assignOffline('classify', 'local-limited');

  await assert.rejects(
    () => d.invoke('classify', { messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => err instanceof ProviderLimitError,
  );
  assert.equal(cloud.calls(), 0);
  assert.equal(cloudFb.calls(), 0);
});

test('dispatcher: local-only without offlineProvider still allows cloud primary -> cloud fallback', async () => {
  const net: NetworkPolicy = { mode: 'local-only', set_by: 'auto', reason: 'quiet_hours' };
  const d = new LLMDispatcher({ getNetworkPolicy: () => net });
  const cloudPrimary: LLMProvider = {
    name: 'cloud-primary',
    locality: 'cloud',
    billing: 'subscription',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8192, inputPricePerM: 0, outputPricePerM: 0 },
    async invoke() {
      throw new ProviderLimitError('cloud-primary', 'weekly cap');
    },
  };
  const cloudFb = typedSpyProvider('cloud-fb', { locality: 'cloud', billing: 'subscription' });
  d.register('cloud-primary', cloudPrimary);
  d.register('cloud-fb', cloudFb.provider);
  d.assign('reasoning', 'cloud-primary');
  d.assignFallback('reasoning', 'cloud-fb');

  const res = await d.invoke('reasoning', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.text, 'from cloud-fb');
  assert.equal(cloudFb.calls(), 1);
});
