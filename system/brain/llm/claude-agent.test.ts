import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { fingerprint } from '../../agent/credentials/config.ts';
import { statePath } from '../../agent/credentials/state.ts';
import type { RunSdkInput, SdkResult } from '../../agent/sdk.ts';
import { UsageLedger } from '../../agent/usage-ledger.ts';
import type { RobinDb } from '../memory/db.ts';
import { migration011 } from '../memory/migrations/011-agent-usage.ts';
import { migration037 } from '../memory/migrations/037-agent-usage-compactions.ts';
import { migration042 } from '../memory/migrations/042-agent-usage-backend.ts';
import { ClaudeAgentProvider, SubscriptionLimitError } from './claude-agent.ts';
import { LLMDispatcher } from './dispatcher.ts';
import {
  ProviderLimitError,
  SubscriptionLimitError as SharedSubscriptionLimitError,
} from './errors.ts';

function ledgerDb(): RobinDb {
  const d = new Database(':memory:') as unknown as RobinDb;
  migration011.up(d);
  migration037.up(d);
  migration042.up(d);
  return d;
}

const okResult: SdkResult = {
  status: 'success',
  text: 'summary',
  turns: 1,
  costUsd: 0.02,
  usage: { inputTokens: 100, outputTokens: 20 },
  raw: null,
  limitHit: false,
  toolUsed: false,
};

test('ClaudeAgentProvider: maps a success SdkResult to an InvokeResult', async () => {
  let seen: RunSdkInput | undefined;
  const provider = new ClaudeAgentProvider({
    model: 'claude-haiku-4-5',
    runSdk: async (input) => {
      seen = input;
      return okResult;
    },
  });

  const res = await provider.invoke({
    systemPrompt: 'be brief',
    messages: [{ role: 'user', content: 'summarize this' }],
  });

  assert.equal(res.text, 'summary');
  assert.equal(res.provider, 'claude-agent');
  assert.equal(res.usage.inputTokens, 100);
  assert.equal(res.usage.outputTokens, 20);
  // Dispatcher sums InvokeResult.costUsd into its metered cap; prepaid pool dollars
  // must NOT inflate it, so the result reports zero cost.
  assert.equal(res.costUsd, 0);

  // The provider pins the cheap model and forces subscription/pool billing with a
  // single non-agentic turn and no tools.
  assert.equal(seen?.model, 'claude-haiku-4-5');
  assert.equal(seen?.maxTurns, 1);
  assert.deepEqual(seen?.allowedTools, []);
  assert.equal(seen?.permissionMode, 'default');
  assert.equal(seen?.billToPool, true);
});

test('ClaudeAgentProvider: name + meta + contract report cloud subscription (pool-billed)', () => {
  const provider = new ClaudeAgentProvider({ runSdk: async () => okResult });
  assert.equal(provider.name, 'claude-agent');
  assert.equal(provider.locality, 'cloud');
  assert.equal(provider.billing, 'subscription');
  assert.equal(provider.meta.inputPricePerM, 0);
  assert.equal(provider.meta.outputPricePerM, 0);
  assert.equal(SubscriptionLimitError, SharedSubscriptionLimitError);
});

test('ClaudeAgentProvider: builds the prompt from systemPrompt + messages', async () => {
  let seen: RunSdkInput | undefined;
  const provider = new ClaudeAgentProvider({
    runSdk: async (input) => {
      seen = input;
      return okResult;
    },
  });

  await provider.invoke({
    systemPrompt: 'system rules',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ack' },
      { role: 'user', content: 'second' },
    ],
  });

  assert.equal(seen?.systemPrompt, 'system rules');
  // user/assistant turns are flattened into the single-turn prompt.
  assert.match(seen?.prompt ?? '', /first/);
  assert.match(seen?.prompt ?? '', /ack/);
  assert.match(seen?.prompt ?? '', /second/);
});

test('ClaudeAgentProvider: records real cost to the ledger under surface "provider"', async () => {
  const db = ledgerDb();
  const ledger = new UsageLedger(db);
  const provider = new ClaudeAgentProvider({ ledger, runSdk: async () => okResult });

  await provider.invoke({ messages: [{ role: 'user', content: 'x' }] });

  // Real (non-zero) cost lands in the ledger even though the InvokeResult reports 0.
  assert.equal(ledger.dailyTotalUsd('provider'), 0.02);
});

test('ClaudeAgentProvider: labels ledger rows with the dispatched role (model when undispatched)', async () => {
  const db = ledgerDb();
  const ledger = new UsageLedger(db);
  const provider = new ClaudeAgentProvider({
    model: 'claude-sonnet-4-6',
    ledger,
    runSdk: async () => okResult,
  });
  const d = new LLMDispatcher();
  d.register('claude-agent:sonnet', provider);
  d.assign('classify', 'claude-agent:sonnet');

  await d.invoke('classify', { messages: [{ role: 'user', content: 'x' }] });
  await provider.invoke({ messages: [{ role: 'user', content: 'y' }] });

  const labels = (
    db
      .prepare(`SELECT label FROM agent_usage WHERE surface='provider' ORDER BY id`)
      .all() as Array<{
      label: string;
    }>
  ).map((r) => r.label);
  assert.deepEqual(labels, ['classify', 'claude-sonnet-4-6']);
});

test('ClaudeAgentProvider: converts a zod outputSchema to a JSON-schema outputFormat', async () => {
  let seen: RunSdkInput | undefined;
  const provider = new ClaudeAgentProvider({
    runSdk: async (input) => {
      seen = input;
      return okResult;
    },
  });

  await provider.invoke({
    messages: [{ role: 'user', content: 'x' }],
    outputSchema: z.object({ answer: z.string() }),
  });

  // biome-ignore lint/suspicious/noExplicitAny: probing the loosely-typed SDK passthrough
  const outputFormat = (seen as any)?.outputFormat;
  assert.ok(outputFormat, 'outputFormat should be set when outputSchema is present');
  // SDK contract: { type: 'json_schema', schema } — a bare schema is silently ignored.
  assert.equal(outputFormat.type, 'json_schema');
  assert.equal(outputFormat.schema?.type, 'object');
  assert.ok(outputFormat.schema?.properties?.answer);
  // zod's "$schema" marker also silently disables structured output — must be stripped.
  assert.equal('$schema' in outputFormat.schema, false);
  // Structured output needs turn headroom; maxTurns:1 (and even 2) cuts it off.
  // biome-ignore lint/suspicious/noExplicitAny: probing the loosely-typed SDK passthrough
  assert.ok(((seen as any)?.maxTurns ?? 0) >= 4);
});

test('ClaudeAgentProvider: threads SdkResult.structured through to InvokeResult', async () => {
  const structured = { verdicts: [{ id: 'bc1', verdict: 'reject' }] };
  const provider = new ClaudeAgentProvider({
    runSdk: async () => ({ ...okResult, text: '', structured }),
  });
  const res = await provider.invoke({ messages: [{ role: 'user', content: 'adjudicate' }] });
  assert.deepEqual(res.structured, structured);

  // No structured output requested → field stays absent, not undefined-valued.
  const plain = new ClaudeAgentProvider({ runSdk: async () => okResult });
  const res2 = await plain.invoke({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal('structured' in res2, false);
});

// ─── Subscription usage-limit detection ──────────────────────────────────────
// When the subscription account is rate/usage-limited, the SDK does NOT error —
// it returns status:'success' whose text is the limit banner (observed live
// 2026-06-12: "You've hit your Sonnet limit · resets Jun 15 at 7am
// (America/Chicago)"). Passing that banner through as model output poisons
// every downstream JSON parse and reads as bad output instead of an outage.

test('ClaudeAgentProvider: throws SubscriptionLimitError when the SDK returns a usage-limit banner', async () => {
  const provider = new ClaudeAgentProvider({
    runSdk: async () => ({
      ...okResult,
      text: "You've hit your Sonnet limit · resets Jun 15 at 7am (America/Chicago)",
    }),
  });

  await assert.rejects(
    provider.invoke({ messages: [{ role: 'user', content: 'extract' }] }),
    (err: unknown) => {
      assert.ok(err instanceof SubscriptionLimitError, 'throws the typed limit error');
      assert.ok(err instanceof ProviderLimitError, 'is also a ProviderLimitError');
      // Message must read as an outage to downstream classifiers AND preserve
      // the banner (it carries the reset time, useful in logs/alerts).
      assert.match((err as Error).message, /subscription limit/i);
      assert.match((err as Error).message, /Sonnet limit/);
      return true;
    },
  );
});

test('ClaudeAgentProvider: limit banner with curly apostrophe and different model name is detected', async () => {
  const provider = new ClaudeAgentProvider({
    runSdk: async () => ({
      ...okResult,
      text: 'You’ve hit your usage limit · resets 3pm',
    }),
  });
  await assert.rejects(
    provider.invoke({ messages: [{ role: 'user', content: 'x' }] }),
    SubscriptionLimitError,
  );
});

test('ClaudeAgentProvider: an EMPTY completion (the no-banner throttle shape) throws an outage', async () => {
  // 2026-06-15: under load the throttled account returned EMPTY text, not the
  // banner. An empty non-structured completion became "Unexpected end of JSON
  // input" downstream and dead-lettered real content (a 160-chunk backlog). It
  // must surface as the same outage so callers preserve + retry, not poison
  // their dead-letter queues. Whitespace-only counts as empty.
  const provider = new ClaudeAgentProvider({
    runSdk: async () => ({ ...okResult, text: '   \n  ' }),
  });
  await assert.rejects(
    provider.invoke({ messages: [{ role: 'user', content: 'extract' }] }),
    (err: unknown) => {
      assert.ok(err instanceof SubscriptionLimitError, 'empty completion → typed outage error');
      assert.match((err as Error).message, /subscription limit|empty completion/i);
      return true;
    },
  );
});

test('ClaudeAgentProvider: a real reply mentioning limits is NOT mistaken for the banner', async () => {
  // Long-form prose that merely discusses usage limits must pass through; only
  // the short leading banner shape is an outage.
  const prose =
    "You've hit your stride this week — the journal shows steady output. One caution: the daily spend " +
    'limit on the dispatcher tripped twice, which suggests the cap is tuned too low for current volume. ' +
    'Consider raising it after reviewing the ledger.';
  const provider = new ClaudeAgentProvider({ runSdk: async () => ({ ...okResult, text: prose }) });
  const res = await provider.invoke({ messages: [{ role: 'user', content: 'reflect' }] });
  assert.equal(res.text, prose);
});

test('ClaudeAgentProvider: structured output present bypasses banner detection', async () => {
  // If the SDK parked structured output on the result, the call genuinely
  // succeeded regardless of what the text channel contains.
  const provider = new ClaudeAgentProvider({
    runSdk: async () => ({
      ...okResult,
      text: "You've hit your Sonnet limit · resets Jun 15 at 7am",
      structured: { answer: 'ok' },
    }),
  });
  const res = await provider.invoke({
    messages: [{ role: 'user', content: 'x' }],
    outputSchema: z.object({ answer: z.string() }),
  });
  assert.deepEqual(res.structured, { answer: 'ok' });
});

test('ClaudeAgentProvider: passes a configured effort to runSdk (absent by default)', async () => {
  const seen: Array<RunSdkInput['effort']> = [];
  const runSdk = async (input: RunSdkInput) => {
    seen.push(input.effort);
    return okResult;
  };
  await new ClaudeAgentProvider({ effort: 'low', runSdk }).invoke({
    messages: [{ role: 'user', content: 'x' }],
  });
  await new ClaudeAgentProvider({ runSdk }).invoke({ messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(seen, ['low', undefined]);
});

// --- credential chain wiring -------------------------------------------------

test('ClaudeAgentProvider: a chain deferral throws SubscriptionLimitError without calling the SDK', async () => {
  const NOW = 1_800_000_000_000;
  const SECRET = 'sk-ant-oat01-FAKE-robin';
  const dir = mkdtempSync(join(tmpdir(), 'robin-provider-chain-'));
  mkdirSync(dirname(statePath(dir)), { recursive: true });
  writeFileSync(
    statePath(dir),
    JSON.stringify({
      version: 1,
      credentials: {
        'robin:subscription': {
          fingerprint: fingerprint(SECRET),
          firstSeenAtMs: NOW - 86_400_000,
          limits: [
            {
              status: 'rejected',
              scope: 'all',
              observedAtMs: NOW - 60_000,
              resetsAtMs: NOW + 3_600_000,
            },
          ],
        },
      },
    }),
  );
  let reached = 0;
  const provider = new ClaudeAgentProvider({
    model: 'claude-sonnet-5-5',
    chain: {
      env: { CLAUDE_TOKEN_ROBIN: SECRET },
      userData: () => dir,
      mode: () => 'auto',
      now: () => NOW,
      notify: async () => ({ delivered: true }),
      runSdk: async () => {
        reached += 1;
        return okResult;
      },
    },
  });
  await assert.rejects(
    provider.invoke({ messages: [{ role: 'user', content: 'x' }] }),
    (e: unknown) =>
      e instanceof SubscriptionLimitError &&
      /^subscription limit: quota (deferred|exhausted): /.test(e.message),
  );
  assert.equal(reached, 0);
});

test('ClaudeAgentProvider: an injected runSdk bypasses the chain even with credential env set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-provider-bypass-'));
  const prevToken = process.env.CLAUDE_TOKEN_ROBIN;
  const prevDir = process.env.ROBIN_USER_DATA_DIR;
  process.env.CLAUDE_TOKEN_ROBIN = 'sk-ant-oat01-FAKE-robin';
  process.env.ROBIN_USER_DATA_DIR = dir;
  try {
    let seen: RunSdkInput | undefined;
    const provider = new ClaudeAgentProvider({
      runSdk: async (i) => {
        seen = i;
        return okResult;
      },
    });
    const res = await provider.invoke({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(res.text, 'summary');
    assert.equal(seen?.credentialEnv, undefined);
    assert.equal(existsSync(statePath(dir)), false);
  } finally {
    if (prevToken === undefined) delete process.env.CLAUDE_TOKEN_ROBIN;
    else process.env.CLAUDE_TOKEN_ROBIN = prevToken;
    if (prevDir === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = prevDir;
  }
});

test('dispatcher: a sonnet-scoped robin limit defers the primary and the opus fallback runs on robin', async () => {
  const NOW = 1_800_000_000_000;
  const ROBIN = 'sk-ant-oat01-FAKE-robin';
  const SHARED = 'sk-ant-oat01-FAKE-shared';
  const dir = mkdtempSync(join(tmpdir(), 'robin-provider-scoped-'));
  mkdirSync(dirname(statePath(dir)), { recursive: true });
  writeFileSync(
    statePath(dir),
    JSON.stringify({
      version: 1,
      credentials: {
        'robin:subscription': {
          fingerprint: fingerprint(ROBIN),
          firstSeenAtMs: NOW - 86_400_000,
          limits: [
            {
              status: 'rejected',
              scope: 'sonnet',
              type: 'seven_day_sonnet',
              observedAtMs: NOW - 60_000,
              resetsAtMs: NOW + 3_600_000,
            },
          ],
        },
      },
    }),
  );
  const served: Array<{ model?: string; token?: string }> = [];
  const chain = {
    env: { CLAUDE_TOKEN_ROBIN: ROBIN, CLAUDE_TOKEN_SHARED: SHARED },
    userData: () => dir,
    mode: () => 'auto' as const,
    now: () => NOW,
    notify: async () => ({ delivered: true }),
    runSdk: async (i: RunSdkInput) => {
      served.push({ model: i.model, token: i.credentialEnv?.set.CLAUDE_CODE_OAUTH_TOKEN });
      return okResult;
    },
  };
  const d = new LLMDispatcher();
  d.register('sonnet', new ClaudeAgentProvider({ model: 'claude-sonnet-5-5', chain }));
  d.register('opus', new ClaudeAgentProvider({ model: 'claude-opus-5-5', chain }));
  d.assign('reasoning', 'sonnet');
  d.assignFallback('reasoning', 'opus');
  const res = await d.invoke('reasoning', { messages: [{ role: 'user', content: 'x' }] });
  assert.equal(res.text, 'summary');
  assert.deepEqual(served, [{ model: 'claude-opus-5-5', token: ROBIN }]);
});
