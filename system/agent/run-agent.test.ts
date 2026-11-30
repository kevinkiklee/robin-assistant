import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import type { RobinDb } from '../brain/memory/db.ts';
import { migration011 } from '../brain/memory/migrations/011-agent-usage.ts';
import { migration037 } from '../brain/memory/migrations/037-agent-usage-compactions.ts';
import { migration042 } from '../brain/memory/migrations/042-agent-usage-backend.ts';
import { policiesSchema } from '../kernel/config/schema.ts';
import type {
  AgentBackend,
  BackendRunContext,
  BackendRunInput,
  BackendRunResult,
} from './backend.ts';
import { claudeAgentBackend } from './backends/claude.ts';
import type { ChainDeps } from './credentials/chain.ts';
import { fingerprint } from './credentials/config.ts';
import { statePath } from './credentials/state.ts';
import { callClassFor, type RunAgentInput, runAgent } from './run-agent.ts';
import type { RunSdkInput, SdkResult } from './sdk.ts';
import { isOfflineDeferred, UsageLedger } from './usage-ledger.ts';

function ledger(): { ledger: UsageLedger; db: RobinDb } {
  const db = new Database(':memory:') as unknown as RobinDb;
  migration011.up(db);
  migration037.up(db);
  migration042.up(db);
  return { ledger: new UsageLedger(db), db };
}

function tmpTranscriptDir(): string {
  return mkdtempSync(join(tmpdir(), 'robin-agent-runs-'));
}

function baseInput(overrides: Partial<RunAgentInput> = {}): RunAgentInput {
  return {
    surface: 'agentic-on-demand',
    goal: 'do the thing',
    cwd: '/tmp/work',
    allowedTools: ['Read'],
    permissionMode: 'default',
    maxTurns: 5,
    timeoutMs: 1000,
    maxBudgetUsd: 1,
    ...overrides,
  };
}

const okResult: SdkResult = {
  status: 'success',
  text: 'done summary',
  turns: 2,
  costUsd: 0.05,
  usage: { inputTokens: 200, outputTokens: 40 },
  raw: { type: 'result', subtype: 'success' },
  limitHit: false,
  toolUsed: false,
};

test('runAgent: cap pre-flight returns capped WITHOUT calling the sdk', async () => {
  const { ledger: led } = ledger();
  // Spend the surface up to its cap first.
  led.record({
    surface: 'agentic-on-demand',
    costUsd: 50,
    inputTokens: 1,
    outputTokens: 1,
    turns: 1,
    status: 'success',
  });

  let called = false;
  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async () => {
      called = true;
      return okResult;
    },
  });

  assert.equal(res.status, 'capped');
  assert.equal(called, false, 'sdk must not be invoked when already over cap');
});

test('runAgent: forwards sandbox settings through to the sdk input', async () => {
  const { ledger: led } = ledger();
  let seenSandbox: unknown;
  const sandbox = { enabled: true, autoAllowBashIfSandboxed: true, failIfUnavailable: true };
  await runAgent(baseInput({ sandbox }), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async (input) => {
      seenSandbox = input.sandbox;
      return okResult;
    },
  });
  assert.deepEqual(seenSandbox, sandbox);
});

test('runAgent: success writes a transcript file + one ledger row', async () => {
  const { ledger: led } = ledger();
  const dir = tmpTranscriptDir();

  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    transcriptDir: dir,
    now: () => new Date('2026-05-24T12:00:00.000Z'),
    runSdk: async (input) => {
      // Stream a couple messages through the transcript hook.
      input.onMessage?.({ type: 'assistant', message: { content: [{ text: 'thinking' }] } });
      input.onMessage?.({ type: 'result', subtype: 'success', result: 'done summary' });
      return okResult;
    },
  });

  assert.equal(res.status, 'success');
  assert.equal(res.summary, 'done summary');
  assert.equal(res.turns, 2);
  assert.equal(res.costUsd, 0.05);

  // Transcript file exists and holds JSONL.
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /agentic-on-demand\.jsonl$/);
  assert.ok(res.transcriptPath && existsSync(res.transcriptPath));
  const lines = readFileSync(res.transcriptPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).type, 'assistant');
  assert.equal(JSON.parse(lines[1]).type, 'result');

  // One ledger row recorded for the surface.
  assert.equal(led.dailyTotalUsd('agentic-on-demand'), 0.05);
});

test('runAgent: forwards outputFormat to the sdk + propagates structured result', async () => {
  const { ledger: led } = ledger();
  const schema = { type: 'json_schema', schema: { type: 'object' } };
  let sawOutputFormat: unknown;
  const res = await runAgent(baseInput({ outputFormat: schema }), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async (input) => {
      sawOutputFormat = (input as { outputFormat?: unknown }).outputFormat;
      return { ...okResult, structured: { frontMatter: { decisions: ['x'] } } };
    },
  });
  assert.deepEqual(sawOutputFormat, schema, 'outputFormat must reach the sdk');
  assert.deepEqual(
    res.structured,
    { frontMatter: { decisions: ['x'] } },
    'structured must propagate',
  );
});

test('runAgent: an aborted signal maps to timeout', async () => {
  const { ledger: led } = ledger();

  const res = await runAgent(baseInput({ timeoutMs: 5 }), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async (input) => {
      // Simulate the deadline firing: the abort signal trips while the sdk runs.
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(input.abortSignal?.aborted, true, 'signal should be aborted by the deadline');
      // The real SDK surfaces an abort as an error result; mirror that.
      return { ...okResult, status: 'error', text: '', costUsd: 0 } as SdkResult;
    },
  });

  assert.equal(res.status, 'timeout');
});

test('runAgent: a timeout books the best-known (estimated) cost, not $0', async () => {
  const { ledger: led, db } = ledger();

  const res = await runAgent(baseInput({ timeoutMs: 5 }), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      // runSdk's no-result fallback: estimate rebuilt from streamed turns.
      return {
        status: 'error',
        text: '',
        turns: 3,
        costUsd: 0.42,
        costEstimated: true,
        usage: { inputTokens: 10, outputTokens: 900 },
        raw: null,
        limitHit: false,
        toolUsed: false,
      } satisfies SdkResult;
    },
  });

  assert.equal(res.status, 'timeout');
  assert.equal(res.costUsd, 0.42);
  const row = db
    .prepare('SELECT cost_usd, turns, status, subtype FROM agent_usage WHERE id = ?')
    .get(res.ledgerId) as { cost_usd: number; turns: number; status: string; subtype: string };
  assert.deepEqual(row, { cost_usd: 0.42, turns: 3, status: 'timeout', subtype: 'cost-estimated' });
  assert.equal(led.dailyTotalUsd('agentic-on-demand'), 0.42, 'timeout spend counts toward the cap');
});

test('runAgent: maps sdk max_turns / max_budget to capped', async () => {
  const { ledger: led } = ledger();
  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async () => ({ ...okResult, status: 'max_turns' }),
  });
  assert.equal(res.status, 'capped');

  const res2 = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async () => ({ ...okResult, status: 'max_budget' }),
  });
  assert.equal(res2.status, 'capped');
});

test('runAgent: caller-specified model wins over env + default', async () => {
  const { ledger: led } = ledger();
  process.env.ROBIN_AGENT_MODEL = 'claude-haiku-4-5';
  try {
    let seenModel: string | undefined;
    await runAgent(baseInput({ model: 'claude-sonnet-4-6' }), {
      ledger: led,
      cap: 50,
      transcriptDir: tmpTranscriptDir(),
      runSdk: async (input) => {
        seenModel = input.model;
        return okResult;
      },
    });
    assert.equal(seenModel, 'claude-sonnet-4-6');
  } finally {
    delete process.env.ROBIN_AGENT_MODEL;
  }
});

test('runAgent: ROBIN_AGENT_MODEL is used when the caller omits model', async () => {
  const { ledger: led } = ledger();
  // Must differ from DEFAULT_AGENT_MODEL or this test can't tell env from default.
  process.env.ROBIN_AGENT_MODEL = 'claude-fable-5';
  try {
    let seenModel: string | undefined;
    await runAgent(baseInput(), {
      ledger: led,
      cap: 50,
      transcriptDir: tmpTranscriptDir(),
      runSdk: async (input) => {
        seenModel = input.model;
        return okResult;
      },
    });
    assert.equal(seenModel, 'claude-fable-5');
  } finally {
    delete process.env.ROBIN_AGENT_MODEL;
  }
});

test('runAgent: defaults to claude-opus-5-5[1m] at effort high when neither caller model nor env is set', async () => {
  const { ledger: led } = ledger();
  delete process.env.ROBIN_AGENT_MODEL;
  let seenModel: string | undefined;
  let seenEffort: string | undefined;
  await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async (input) => {
      seenModel = input.model;
      seenEffort = input.effort;
      return okResult;
    },
  });
  assert.equal(seenModel, 'claude-opus-5-5[1m]');
  // Opus 5.5 defaults to medium when effort is unset; high keeps the prior Opus 4.8 behaviour.
  assert.equal(seenEffort, 'high');
});

test('runAgent: a caller-specified effort wins over the default', async () => {
  const { ledger: led } = ledger();
  let seenEffort: string | undefined;
  await runAgent(
    { ...baseInput(), effort: 'low' },
    {
      ledger: led,
      cap: 50,
      transcriptDir: tmpTranscriptDir(),
      runSdk: async (input) => {
        seenEffort = input.effort;
        return okResult;
      },
    },
  );
  assert.equal(seenEffort, 'low');
});

test('passes input.label through to the ledger row', async () => {
  const { ledger: led, db } = ledger();
  await runAgent(baseInput({ label: 'B' }), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async () => okResult,
  });
  const row = db.prepare('SELECT label FROM agent_usage LIMIT 1').get() as { label: string };
  assert.equal(row.label, 'B');
});

test('returns ledgerId from the recorded row', async () => {
  const { ledger: led } = ledger();
  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async () => okResult,
  });
  assert.equal(typeof res.ledgerId, 'number', 'ledgerId must be a number');
  assert.ok((res.ledgerId as number) > 0, 'ledgerId must be a positive row id');
});

test('pre-flight capped run has no ledgerId', async () => {
  const { ledger: led } = ledger();
  // Spend the surface up to its cap first.
  led.record({
    surface: 'agentic-on-demand',
    costUsd: 50,
    inputTokens: 1,
    outputTokens: 1,
    turns: 1,
    status: 'success',
  });
  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    transcriptDir: tmpTranscriptDir(),
    runSdk: async () => okResult,
  });
  assert.equal(res.status, 'capped');
  assert.equal(res.ledgerId, undefined);
});

test('runAgent: forwards canUseTool + tool/permission options to the sdk', async () => {
  const { ledger: led } = ledger();
  // biome-ignore lint/suspicious/noExplicitAny: probe shape only
  const canUseTool = (() => ({ behavior: 'deny' })) as any;

  let seenAllowed: string[] | undefined;
  let seenMode: string | undefined;
  let seenCanUse: unknown;
  await runAgent(
    baseInput({
      allowedTools: ['Read', 'Edit'],
      permissionMode: 'acceptEdits',
      canUseTool,
    }),
    {
      ledger: led,
      cap: 50,
      transcriptDir: tmpTranscriptDir(),
      runSdk: async (input) => {
        seenAllowed = input.allowedTools;
        seenMode = input.permissionMode;
        seenCanUse = input.canUseTool;
        return okResult;
      },
    },
  );

  // ClaudeAgentBackend strips write/shell builtins from allowedTools when
  // canUseTool is present so they fall through to canUseTool instead of
  // auto-approving before the callback runs.
  assert.deepEqual(seenAllowed, ['Read']);
  assert.equal(seenMode, 'acceptEdits');
  assert.equal(seenCanUse, canUseTool);
});

test('runAgent: counts compact_boundary system messages into result.compactions', async () => {
  const { ledger: led, db } = ledger();

  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    runSdk: async (input) => {
      input.onMessage?.({ type: 'assistant', message: { content: [{ text: 'reading' }] } });
      input.onMessage?.({
        type: 'system',
        subtype: 'compact_boundary',
        compact_metadata: { trigger: 'auto', pre_tokens: 162421 },
      });
      input.onMessage?.({ type: 'system', subtype: 'init' });
      input.onMessage?.({ type: 'result', subtype: 'success', result: 'done summary' });
      return okResult;
    },
  });

  assert.equal(res.compactions, 1);
  const row = db.prepare('SELECT compactions FROM agent_usage WHERE id=?').get(res.ledgerId) as {
    compactions: number;
  };
  assert.equal(row.compactions, 1);
});

test('runAgent: a run with no compaction reports compactions = 0', async () => {
  const { ledger: led } = ledger();
  const res = await runAgent(baseInput(), { ledger: led, cap: 50, runSdk: async () => okResult });
  assert.equal(res.compactions, 0);
});

// --- credential chain wiring -------------------------------------------------

const CHAIN_ENV = {
  CLAUDE_TOKEN_ROBIN: 'sk-ant-oat01-FAKE-robin',
  CLAUDE_TOKEN_SHARED: 'sk-ant-oat01-FAKE-shared',
};

/** Chain deps whose state has every credential rejected until well after `now`. */
function deferringChain(): { deps: ChainDeps; reached: () => number; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'robin-runagent-chain-'));
  const NOW = 1_800_000_000_000;
  mkdirSync(dirname(statePath(dir)), { recursive: true });
  const limited = (secret: string) => ({
    fingerprint: fingerprint(secret),
    firstSeenAtMs: NOW - 86_400_000,
    limits: [
      {
        status: 'rejected',
        scope: 'all',
        observedAtMs: NOW - 60_000,
        resetsAtMs: NOW + 2 * 3_600_000,
      },
    ],
  });
  writeFileSync(
    statePath(dir),
    JSON.stringify({
      version: 1,
      credentials: {
        'robin:subscription': limited(CHAIN_ENV.CLAUDE_TOKEN_ROBIN),
        'shared:subscription': limited(CHAIN_ENV.CLAUDE_TOKEN_SHARED),
      },
    }),
  );
  let reached = 0;
  return {
    dir,
    reached: () => reached,
    deps: {
      env: CHAIN_ENV,
      userData: () => dir,
      mode: () => 'auto',
      now: () => NOW,
      notify: async () => ({ delivered: true }),
      runSdk: async () => {
        reached += 1;
        return okResult;
      },
    },
  };
}

test('callClassFor: maps surface and label to a call class', () => {
  assert.equal(callClassFor({ surface: 'agentic-on-demand' }), 'interactive');
  assert.equal(callClassFor({ surface: 'agentic-autonomous', label: 'dream:health' }), 'brief');
  assert.equal(callClassFor({ surface: 'agentic-autonomous', label: 'K' }), 'background');
  assert.equal(callClassFor({ surface: 'agentic-autonomous' }), 'background');
});

test('runAgent: a chain deferral is capped with a quota ledger row and no SDK call', async () => {
  const { ledger: led, db } = ledger();
  const h = deferringChain();
  const res = await runAgent(baseInput({ surface: 'agentic-autonomous', label: 'K' }), {
    ledger: led,
    cap: 50,
    chain: h.deps,
  });
  assert.equal(res.status, 'capped');
  assert.match(res.summary, /^quota (deferred|exhausted): /);
  assert.equal(res.costUsd, 0);
  assert.equal(h.reached(), 0);
  const row = db.prepare('SELECT status, subtype, cost_usd FROM agent_usage').get() as {
    status: string;
    subtype: string;
    cost_usd: number;
  };
  assert.equal(row.subtype, 'quota');
  assert.equal(row.cost_usd, 0);
  assert.equal(row.status, res.status);
});

test('runAgent: the chain receives the model the call actually uses', async () => {
  const { ledger: led } = ledger();
  const seen: Array<string | undefined> = [];
  await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    chain: {
      env: CHAIN_ENV,
      userData: () => mkdtempSync(join(tmpdir(), 'robin-runagent-chain-')),
      mode: () => 'auto',
      notify: async () => ({ delivered: true }),
      runSdk: async (i) => {
        seen.push(i.model);
        return okResult;
      },
    },
  });
  assert.equal(seen.length, 1);
  assert.ok(seen[0]);
});

test('runAgent: an injected runSdk bypasses the chain even with credential env set', async () => {
  const { ledger: led } = ledger();
  const dir = mkdtempSync(join(tmpdir(), 'robin-runagent-bypass-'));
  const prevToken = process.env.CLAUDE_TOKEN_ROBIN;
  const prevDir = process.env.ROBIN_USER_DATA_DIR;
  process.env.CLAUDE_TOKEN_ROBIN = 'sk-ant-oat01-FAKE-robin';
  process.env.ROBIN_USER_DATA_DIR = dir;
  try {
    let seen: RunSdkInput | undefined;
    const res = await runAgent(baseInput(), {
      ledger: led,
      cap: 50,
      runSdk: async (i) => {
        seen = i;
        return okResult;
      },
    });
    assert.equal(res.status, 'success');
    assert.equal(seen?.credentialEnv, undefined);
    assert.equal(existsSync(statePath(dir)), false);
  } finally {
    if (prevToken === undefined) delete process.env.CLAUDE_TOKEN_ROBIN;
    else process.env.CLAUDE_TOKEN_ROBIN = prevToken;
    if (prevDir === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = prevDir;
  }
});

// --- multi-provider routing, offline fast-fail, fallback & attribution -------

function okBackendResult(overrides: Partial<BackendRunResult> = {}): BackendRunResult {
  return {
    status: 'success',
    text: 'backend done',
    turns: 2,
    costUsd: 0.05,
    usage: { inputTokens: 120, outputTokens: 30 },
    raw: { ok: true },
    limitHit: false,
    toolUsed: false,
    ...overrides,
  };
}

function makeFakeBackend(
  id: 'claude' | 'agy',
  run: (input: BackendRunInput, ctx: BackendRunContext) => Promise<BackendRunResult>,
  locality: 'cloud' | 'local' = 'cloud',
): AgentBackend {
  return {
    id,
    locality,
    defaultModel: id === 'agy' ? 'gemini-4-argon-high' : 'claude-opus-5-5[1m]',
    run,
  };
}

test('runAgent: default run with no policies routes to claude and attributes backend in ledger and result', async () => {
  const { ledger: led, db } = ledger();
  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    runSdk: async () => okResult,
  });

  assert.equal(res.status, 'success');
  assert.equal(res.backend, 'claude');
  const row = db.prepare('SELECT backend FROM agent_usage WHERE id = ?').get(res.ledgerId) as {
    backend: string | null;
  };
  assert.equal(row.backend, 'claude');
});

test('runAgent: policy routing policies.agent.backend=agy routes to agy and attributes ledger + result', async () => {
  const { ledger: led, db } = ledger();
  let agyCalls = 0;
  const fakeAgy = makeFakeBackend('agy', async () => {
    agyCalls += 1;
    return okBackendResult({ text: 'agy reply', costUsd: 0 });
  });

  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({ agent: { backend: 'agy' } }),
    backends: { agy: fakeAgy },
  });

  assert.equal(agyCalls, 1);
  assert.equal(res.status, 'success');
  assert.equal(res.summary, 'agy reply');
  assert.equal(res.backend, 'agy');
  const row = db
    .prepare('SELECT backend, status FROM agent_usage WHERE id = ?')
    .get(res.ledgerId) as {
    backend: string | null;
    status: string;
  };
  assert.deepEqual(row, { backend: 'agy', status: 'success' });
});

test('runAgent: explicit input.backend=agy overrides policies.agent.backend=claude', async () => {
  const { ledger: led, db } = ledger();
  let claudeCalls = 0;
  let agyCalls = 0;
  const res = await runAgent(baseInput({ backend: 'agy' }), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({ agent: { backend: 'claude' } }),
    backends: {
      claude: makeFakeBackend('claude', async () => {
        claudeCalls += 1;
        return okBackendResult();
      }),
      agy: makeFakeBackend('agy', async () => {
        agyCalls += 1;
        return okBackendResult({ text: 'explicit agy' });
      }),
    },
  });

  assert.equal(claudeCalls, 0);
  assert.equal(agyCalls, 1);
  assert.equal(res.backend, 'agy');
  const row = db.prepare('SELECT backend FROM agent_usage WHERE id = ?').get(res.ledgerId) as {
    backend: string | null;
  };
  assert.equal(row.backend, 'agy');
});

test('runAgent: per-handler policies.agent.handlers.B.backend=agy matches via input.label=B', async () => {
  const { ledger: led, db } = ledger();
  let agyCalls = 0;
  const res = await runAgent(baseInput({ label: 'B' }), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      agent: {
        backend: 'claude',
        handlers: { B: { backend: 'agy' } },
      },
    }),
    backends: {
      agy: makeFakeBackend('agy', async () => {
        agyCalls += 1;
        return okBackendResult({ text: 'handler B on agy' });
      }),
    },
  });

  assert.equal(agyCalls, 1);
  assert.equal(res.backend, 'agy');
  const row = db
    .prepare('SELECT label, backend FROM agent_usage WHERE id = ?')
    .get(res.ledgerId) as { label: string | null; backend: string | null };
  assert.deepEqual(row, { label: 'B', backend: 'agy' });
});

test('runAgent: offline fast-fail skips cloud backend on mode=offline and mode=local-only+unreachable', async () => {
  const cases = [
    { name: 'offline', network: { mode: 'offline' as const } },
    {
      name: 'local-only+unreachable',
      network: { mode: 'local-only' as const, reason: 'unreachable' },
    },
  ];

  for (const c of cases) {
    const { ledger: led, db } = ledger();
    let backendCalls = 0;
    const res = await runAgent(baseInput({ label: 'B' }), {
      ledger: led,
      cap: 50,
      policies: policiesSchema.parse({
        network: c.network,
        agent: { backend: 'agy' },
      }),
      backends: {
        agy: makeFakeBackend('agy', async () => {
          backendCalls += 1;
          return okBackendResult();
        }),
      },
    });

    assert.equal(backendCalls, 0, `${c.name}: cloud backend must not be called`);
    assert.equal(res.status, 'capped', c.name);
    assert.equal(res.offlineDeferred, true, c.name);
    assert.equal(res.backend, 'agy', c.name);
    assert.equal(res.turns, 0, c.name);
    assert.equal(res.costUsd, 0, c.name);
    assert.equal(typeof res.ledgerId, 'number', c.name);

    const row = db
      .prepare('SELECT status, subtype, backend, turns, cost_usd FROM agent_usage WHERE id = ?')
      .get(res.ledgerId) as {
      status: string;
      subtype: string | null;
      backend: string | null;
      turns: number;
      cost_usd: number;
    };
    assert.deepEqual(
      row,
      { status: 'capped', subtype: 'offline', backend: 'agy', turns: 0, cost_usd: 0 },
      c.name,
    );
    assert.equal(isOfflineDeferred(row), true, c.name);
  }
});

test('runAgent: offline mode does not block a local backend', async () => {
  const { ledger: led } = ledger();
  let calls = 0;
  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      network: { mode: 'offline' },
      agent: { backend: 'agy' },
    }),
    backends: {
      agy: makeFakeBackend(
        'agy',
        async () => {
          calls += 1;
          return okBackendResult({ text: 'local ok' });
        },
        'local',
      ),
    },
  });

  assert.equal(calls, 1);
  assert.equal(res.status, 'success');
  assert.equal(res.offlineDeferred, undefined);
});

test('runAgent: cross-backend fallback from agy to claude strips primary model and passes mcpServersForRun context', async () => {
  const { ledger: led, db } = ledger();
  let agyCalls = 0;
  let seenAgyModel: string | undefined;
  let seenFallbackInput: BackendRunInput | undefined;
  let seenFallbackCtx: BackendRunContext | undefined;
  let seenSdkInput: RunSdkInput | undefined;
  let mcpResolverCalls = 0;

  const fakeMcpServers: typeof import('./mcp-servers.ts')['mcpServersForRun'] = (allowedTools) => {
    mcpResolverCalls += 1;
    const out: Record<string, { type: 'stdio'; command: string; args: string[] }> = {};
    if (allowedTools.some((t) => t.startsWith('mcp__robin__'))) {
      out.robin = { type: 'stdio', command: '/fake/robin', args: ['mcp', 'core'] };
    }
    return out;
  };

  const spyClaude: AgentBackend = {
    id: 'claude',
    locality: 'cloud',
    defaultModel: claudeAgentBackend.defaultModel,
    run: async (input, ctx) => {
      seenFallbackInput = input;
      seenFallbackCtx = ctx;
      return claudeAgentBackend.run(input, ctx);
    },
  };

  const res = await runAgent(
    baseInput({
      label: 'E',
      allowedTools: ['Read', 'mcp__robin__recall'],
    }),
    {
      ledger: led,
      cap: 50,
      repoRoot: '/fake/repo',
      userDataDir: '/fake/user-data',
      mcpServersForRun: fakeMcpServers,
      runSdk: async (sdkInput) => {
        seenSdkInput = sdkInput;
        return okResult;
      },
      policies: policiesSchema.parse({
        agent: {
          backend: 'agy',
          fallback_backend: 'claude',
          handlers: { E: { model: 'gemini-4-argon-high', effort: 'medium' } },
        },
      }),
      backends: {
        agy: makeFakeBackend('agy', async (input) => {
          agyCalls += 1;
          seenAgyModel = input.model;
          return okBackendResult({
            status: 'error',
            text: 'quota exceeded',
            turns: 0,
            costUsd: 0,
            usage: { inputTokens: 0, outputTokens: 0 },
            limitHit: true,
            toolUsed: false,
          });
        }),
        claude: spyClaude,
      },
    },
  );

  assert.equal(agyCalls, 1);
  assert.equal(seenAgyModel, 'gemini-4-argon-high');
  assert.equal(seenFallbackInput?.model, undefined, 'fallback must not inherit primary model');
  assert.equal(seenFallbackInput?.effort, 'medium', 'fallback keeps routed effort');
  assert.equal(seenFallbackCtx?.mcpServersForRun, fakeMcpServers);
  assert.equal(mcpResolverCalls, 1, 'ClaudeAgentBackend lazily resolves MCP servers on fallback');
  assert.notEqual(seenSdkInput?.model, 'gemini-4-argon-high');
  assert.deepEqual(Object.keys(seenSdkInput?.mcpServers ?? {}), ['robin']);
  assert.equal(res.status, 'success');
  assert.equal(res.backend, 'claude');

  const row = db
    .prepare('SELECT backend, status FROM agent_usage WHERE id = ?')
    .get(res.ledgerId) as {
    backend: string | null;
    status: string;
  };
  assert.deepEqual(row, { backend: 'claude', status: 'success' });
});

test('runAgent: cross-backend fallback from claude (limitHit + stopped, toolUsed=false) retries once on agy', async () => {
  const { ledger: led, db } = ledger();
  let claudeCalls = 0;
  let agyCalls = 0;
  let seenAgyModel: string | undefined;

  const res = await runAgent(baseInput({ model: 'claude-sonnet-4-6' }), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      agent: {
        backend: 'claude',
        fallback_backend: 'agy',
      },
    }),
    backends: {
      claude: makeFakeBackend('claude', async () => {
        claudeCalls += 1;
        return okBackendResult({
          status: 'error',
          text: 'quota exhausted: all credentials rejected',
          turns: 0,
          costUsd: 0,
          usage: { inputTokens: 0, outputTokens: 0 },
          limitHit: true,
          stopped: true,
          toolUsed: false,
        });
      }),
      agy: makeFakeBackend('agy', async (input) => {
        agyCalls += 1;
        seenAgyModel = input.model;
        return okBackendResult({ text: 'rescued by agy', costUsd: 0 });
      }),
    },
  });

  assert.equal(claudeCalls, 1);
  assert.equal(agyCalls, 1);
  assert.equal(seenAgyModel, undefined, 'fallback must not inherit claude model');
  assert.equal(res.status, 'success');
  assert.equal(res.summary, 'rescued by agy');
  assert.equal(res.backend, 'agy');

  const row = db
    .prepare('SELECT backend, status, subtype FROM agent_usage WHERE id = ?')
    .get(res.ledgerId) as { backend: string | null; status: string; subtype: string | null };
  assert.deepEqual(row, { backend: 'agy', status: 'success', subtype: null });
});

test('runAgent: does NOT fallback when limitHit=true but toolUsed=true (side-effect safety)', async () => {
  const { ledger: led, db } = ledger();
  let fallbackCalls = 0;

  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      agent: {
        backend: 'agy',
        fallback_backend: 'claude',
      },
    }),
    backends: {
      agy: makeFakeBackend('agy', async () =>
        okBackendResult({
          status: 'error',
          text: '429 mid-run',
          turns: 2,
          limitHit: true,
          toolUsed: true,
        }),
      ),
      claude: makeFakeBackend('claude', async () => {
        fallbackCalls += 1;
        return okBackendResult();
      }),
    },
  });

  assert.equal(fallbackCalls, 0);
  assert.equal(res.status, 'error');
  assert.equal(res.backend, 'agy');
  const row = db
    .prepare('SELECT backend, status FROM agent_usage WHERE id = ?')
    .get(res.ledgerId) as {
    backend: string | null;
    status: string;
  };
  assert.deepEqual(row, { backend: 'agy', status: 'error' });
});

test('runAgent: does NOT fallback on non-limit error (limitHit=false)', async () => {
  const { ledger: led } = ledger();
  let fallbackCalls = 0;

  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      agent: {
        backend: 'agy',
        fallback_backend: 'claude',
      },
    }),
    backends: {
      agy: makeFakeBackend('agy', async () =>
        okBackendResult({
          status: 'error',
          text: 'invalid schema',
          turns: 0,
          limitHit: false,
          toolUsed: false,
        }),
      ),
      claude: makeFakeBackend('claude', async () => {
        fallbackCalls += 1;
        return okBackendResult();
      }),
    },
  });

  assert.equal(fallbackCalls, 0);
  assert.equal(res.status, 'error');
  assert.equal(res.backend, 'agy');
});

test('runAgent: maps backend status=denied to result.status=denied and ledger subtype=denied', async () => {
  const { ledger: led, db } = ledger();

  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({ agent: { backend: 'agy' } }),
    backends: {
      agy: makeFakeBackend('agy', async () =>
        okBackendResult({
          status: 'denied',
          text: 'Action denied by agy permissions',
          turns: 1,
          costUsd: 0,
          limitHit: false,
          toolUsed: false,
        }),
      ),
    },
  });

  assert.equal(res.status, 'denied');
  assert.equal(res.backend, 'agy');
  const row = db
    .prepare('SELECT status, subtype, backend FROM agent_usage WHERE id = ?')
    .get(res.ledgerId) as { status: string; subtype: string | null; backend: string | null };
  assert.deepEqual(row, { status: 'denied', subtype: 'denied', backend: 'agy' });
});

test('runAgent: does NOT fallback after deadline abort even if primary returns limitHit', async () => {
  const { ledger: led } = ledger();
  let fallbackCalls = 0;

  const res = await runAgent(baseInput({ timeoutMs: 5 }), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      agent: {
        backend: 'agy',
        fallback_backend: 'claude',
      },
    }),
    backends: {
      agy: makeFakeBackend('agy', async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return okBackendResult({
          status: 'error',
          text: 'rate limit',
          turns: 0,
          costUsd: 0,
          limitHit: true,
          toolUsed: false,
        });
      }),
      claude: makeFakeBackend('claude', async () => {
        fallbackCalls += 1;
        return okBackendResult();
      }),
    },
  });

  assert.equal(fallbackCalls, 0);
  assert.equal(res.status, 'timeout');
  assert.equal(res.backend, 'agy');
});

test('runAgent: does NOT fallback when primary returns status=success even if limitHit=true and toolUsed=false', async () => {
  const { ledger: led } = ledger();
  let fallbackCalls = 0;

  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      agent: {
        backend: 'claude',
        fallback_backend: 'agy',
      },
    }),
    backends: {
      claude: makeFakeBackend('claude', async () =>
        okBackendResult({
          status: 'success',
          text: 'valid no-tool answer',
          turns: 1,
          limitHit: true,
          toolUsed: false,
        }),
      ),
      agy: makeFakeBackend('agy', async () => {
        fallbackCalls += 1;
        return okBackendResult({ text: 'should not run' });
      }),
    },
  });

  assert.equal(fallbackCalls, 0);
  assert.equal(res.status, 'success');
  assert.equal(res.summary, 'valid no-tool answer');
  assert.equal(res.backend, 'claude');
});

test('runAgent: fallback folds non-zero primary costUsd and token usage into fallback result and ledger', async () => {
  const { ledger: led, db } = ledger();

  const res = await runAgent(baseInput(), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      agent: {
        backend: 'claude',
        fallback_backend: 'agy',
      },
    }),
    backends: {
      claude: makeFakeBackend('claude', async () =>
        okBackendResult({
          status: 'error',
          text: 'rate limited after partial attempt',
          turns: 0,
          costUsd: 0.12,
          costEstimated: true,
          usage: { inputTokens: 300, outputTokens: 45, cachedInputTokens: 100 },
          limitHit: true,
          toolUsed: false,
        }),
      ),
      agy: makeFakeBackend('agy', async () =>
        okBackendResult({
          status: 'success',
          text: 'fallback completed',
          turns: 2,
          costUsd: 0.08,
          usage: { inputTokens: 500, outputTokens: 80, cachedInputTokens: 50 },
        }),
      ),
    },
  });

  assert.equal(res.status, 'success');
  assert.equal(res.backend, 'agy');
  assert.ok(Math.abs(res.costUsd - 0.2) < 1e-9, `expected 0.20, got ${res.costUsd}`);
  assert.deepEqual(res.usage, {
    inputTokens: 800,
    outputTokens: 125,
    cachedInputTokens: 150,
  });

  const row = db
    .prepare(
      'SELECT backend, status, subtype, cost_usd, input_tokens, output_tokens FROM agent_usage WHERE id = ?',
    )
    .get(res.ledgerId) as {
    backend: string | null;
    status: string;
    subtype: string | null;
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
  };
  assert.equal(row.backend, 'agy');
  assert.equal(row.status, 'success');
  assert.equal(row.subtype, 'cost-estimated');
  assert.ok(Math.abs(row.cost_usd - 0.2) < 1e-9);
  assert.equal(row.input_tokens, 800);
  assert.equal(row.output_tokens, 125);
});

test('runAgent: fallback retains handler model when handlerCfg.backend matches fallback.id', async () => {
  const { ledger: led } = ledger();
  let seenFallbackModel: string | undefined;

  const res = await runAgent(baseInput({ label: 'B', backend: 'claude' }), {
    ledger: led,
    cap: 50,
    policies: policiesSchema.parse({
      agent: {
        backend: 'claude',
        fallback_backend: 'agy',
        handlers: {
          B: { backend: 'agy', model: 'gemini-4-argon-low' },
        },
      },
    }),
    backends: {
      claude: makeFakeBackend('claude', async () =>
        okBackendResult({
          status: 'error',
          text: 'quota exceeded',
          turns: 0,
          costUsd: 0,
          usage: { inputTokens: 0, outputTokens: 0 },
          limitHit: true,
          toolUsed: false,
        }),
      ),
      agy: makeFakeBackend('agy', async (input) => {
        seenFallbackModel = input.model;
        return okBackendResult({ text: 'agy handler model ok', costUsd: 0 });
      }),
    },
  });

  assert.equal(res.status, 'success');
  assert.equal(res.backend, 'agy');
  assert.equal(seenFallbackModel, 'gemini-4-argon-low');
});
