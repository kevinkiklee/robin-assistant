import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BackendRunContext, BackendRunInput } from '../backend.ts';
import type { RunSdkInput, SdkResult } from '../sdk.ts';
import {
  ClaudeAgentBackend,
  claudeAgentBackend,
  DEFAULT_CLAUDE_AGENT_EFFORT,
  DEFAULT_CLAUDE_AGENT_MODEL,
} from './claude.ts';

function baseInput(overrides: Partial<BackendRunInput> = {}): BackendRunInput {
  return {
    surface: 'agentic-on-demand',
    goal: 'inspect repo',
    cwd: '/tmp/work',
    allowedTools: ['Read'],
    permissionMode: 'default',
    maxTurns: 5,
    timeoutMs: 1000,
    maxBudgetUsd: 1,
    ...overrides,
  };
}

function baseCtx(overrides: Partial<BackendRunContext> = {}): BackendRunContext {
  return {
    abortSignal: new AbortController().signal,
    onMessage: () => {},
    callClass: 'interactive',
    ...overrides,
  };
}

const okSdkResult: SdkResult = {
  status: 'success',
  text: 'done',
  turns: 2,
  costUsd: 0.12,
  usage: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 50 },
  raw: { type: 'result', subtype: 'success' },
  limitHit: false,
  toolUsed: false,
};

test('ClaudeAgentBackend: exposes expected id, locality, and defaults', () => {
  assert.ok(claudeAgentBackend instanceof ClaudeAgentBackend);
  assert.equal(claudeAgentBackend.id, 'claude');
  assert.equal(claudeAgentBackend.locality, 'cloud');
  assert.equal(claudeAgentBackend.defaultModel, DEFAULT_CLAUDE_AGENT_MODEL);
  assert.equal(DEFAULT_CLAUDE_AGENT_MODEL, 'claude-opus-5-5[1m]');
  assert.equal(DEFAULT_CLAUDE_AGENT_EFFORT, 'high');
});

test('ClaudeAgentBackend.run: delegates to ctx.runSdk when ctx.chain is absent and resolves defaults', async () => {
  const priorEnvModel = process.env.ROBIN_AGENT_MODEL;
  delete process.env.ROBIN_AGENT_MODEL;
  try {
    let seen: RunSdkInput | undefined;
    const controller = new AbortController();
    const seenMsgs: unknown[] = [];
    const res = await claudeAgentBackend.run(
      baseInput({
        disallowedTools: ['Bash'],
        loadProjectSettings: true,
        enableFileCheckpointing: true,
        outputFormat: { type: 'json_schema', schema: { type: 'object' } },
        sandbox: { enabled: true },
      }),
      baseCtx({
        abortSignal: controller.signal,
        onMessage: (m) => seenMsgs.push(m),
        runSdk: async (sdkInput) => {
          seen = sdkInput;
          sdkInput.onMessage?.({ type: 'assistant' });
          return okSdkResult;
        },
      }),
    );

    assert.ok(seen);
    assert.equal(seen.prompt, 'inspect repo');
    assert.equal(seen.cwd, '/tmp/work');
    assert.deepEqual(seen.allowedTools, ['Read']);
    assert.deepEqual(seen.disallowedTools, ['Bash']);
    assert.equal(seen.permissionMode, 'default');
    assert.equal(seen.maxTurns, 5);
    assert.equal(seen.maxBudgetUsd, 1);
    assert.equal(seen.abortSignal, controller.signal);
    assert.equal(seen.billToPool, true);
    assert.equal(seen.model, DEFAULT_CLAUDE_AGENT_MODEL);
    assert.equal(seen.effort, DEFAULT_CLAUDE_AGENT_EFFORT);
    assert.equal(seen.loadProjectSettings, true);
    assert.equal(seen.enableFileCheckpointing, true);
    assert.deepEqual(seen.outputFormat, { type: 'json_schema', schema: { type: 'object' } });
    assert.deepEqual(seen.sandbox, { enabled: true });
    assert.equal(seen.mcpServers, undefined);
    assert.deepEqual(seenMsgs, [{ type: 'assistant' }]);
    assert.equal(res.status, 'success');
    assert.equal(res.text, 'done');
  } finally {
    if (priorEnvModel !== undefined) process.env.ROBIN_AGENT_MODEL = priorEnvModel;
    else delete process.env.ROBIN_AGENT_MODEL;
  }
});

test('ClaudeAgentBackend.run: model resolution order input.model > ROBIN_AGENT_MODEL > default', async () => {
  const priorEnvModel = process.env.ROBIN_AGENT_MODEL;
  process.env.ROBIN_AGENT_MODEL = 'claude-fable-5';
  try {
    let seenFromEnv: string | undefined;
    await claudeAgentBackend.run(
      baseInput(),
      baseCtx({
        runSdk: async (sdkInput) => {
          seenFromEnv = sdkInput.model;
          return okSdkResult;
        },
      }),
    );
    assert.equal(seenFromEnv, 'claude-fable-5');

    let seenFromInput: string | undefined;
    let seenEffort: string | undefined;
    await claudeAgentBackend.run(
      baseInput({ model: 'claude-sonnet-5-5', effort: 'medium' }),
      baseCtx({
        runSdk: async (sdkInput) => {
          seenFromInput = sdkInput.model;
          seenEffort = sdkInput.effort;
          return okSdkResult;
        },
      }),
    );
    assert.equal(seenFromInput, 'claude-sonnet-5-5');
    assert.equal(seenEffort, 'medium');
  } finally {
    if (priorEnvModel !== undefined) process.env.ROBIN_AGENT_MODEL = priorEnvModel;
    else delete process.env.ROBIN_AGENT_MODEL;
  }
});

test('ClaudeAgentBackend.run: lazily resolves mcpServers via ctx.mcpServersForRun when input.mcpServers is undefined', async () => {
  let calledWith: { tools: string[]; opts: { repoRoot: string; userDataDir?: string } } | undefined;
  let seenMcp: Record<string, unknown> | undefined;
  const fakeEntry = { robin: { type: 'stdio' as const, command: 'node', args: ['mcp', 'core'] } };

  await claudeAgentBackend.run(
    baseInput({ allowedTools: ['mcp__robin__recall', 'Read'] }),
    baseCtx({
      repoRoot: '/tmp/repo',
      userDataDir: '/tmp/user-data',
      mcpServersForRun: (tools, opts) => {
        calledWith = { tools, opts };
        return fakeEntry;
      },
      runSdk: async (sdkInput) => {
        seenMcp = sdkInput.mcpServers;
        return okSdkResult;
      },
    }),
  );

  assert.deepEqual(calledWith, {
    tools: ['mcp__robin__recall', 'Read'],
    opts: { repoRoot: '/tmp/repo', userDataDir: '/tmp/user-data' },
  });
  assert.deepEqual(seenMcp, fakeEntry);
});

test('ClaudeAgentBackend.run: uses explicit input.mcpServers without calling ctx.mcpServersForRun', async () => {
  let resolverCalled = false;
  let seenMcp: Record<string, unknown> | undefined;
  const explicit = { custom: { type: 'stdio', command: 'custom' } };

  await claudeAgentBackend.run(
    baseInput({ mcpServers: explicit }),
    baseCtx({
      repoRoot: '/tmp/repo',
      userDataDir: '/tmp/user-data',
      mcpServersForRun: () => {
        resolverCalled = true;
        return {};
      },
      runSdk: async (sdkInput) => {
        seenMcp = sdkInput.mcpServers;
        return okSdkResult;
      },
    }),
  );

  assert.equal(resolverCalled, false);
  assert.deepEqual(seenMcp, { custom: { ...explicit.custom, env: { ROBIN_AGENT_RUN: '1' } } });
});

test('ClaudeAgentBackend.run: maps ChainResult fields faithfully into BackendRunResult', async () => {
  const tmpData = mkdtempSync(join(tmpdir(), 'robin-claude-backend-'));
  try {
    // 1) Direct sdkResult fields (structured, costEstimated, toolUsed, limitHit, cachedInputTokens)
    const directRes = await claudeAgentBackend.run(
      baseInput(),
      baseCtx({
        runSdk: async () => ({
          status: 'max_turns',
          text: 'partial',
          structured: { outcome: 'did-work', impact: 'updated' },
          turns: 5,
          costUsd: 0.42,
          costEstimated: true,
          usage: { inputTokens: 300, outputTokens: 80, cachedInputTokens: 120 },
          raw: { type: 'result', subtype: 'error_max_turns' },
          limitHit: true,
          toolUsed: true,
        }),
      }),
    );

    assert.deepEqual(directRes, {
      status: 'max_turns',
      text: 'partial',
      structured: { outcome: 'did-work', impact: 'updated' },
      turns: 5,
      costUsd: 0.42,
      costEstimated: true,
      usage: { inputTokens: 300, outputTokens: 80, cachedInputTokens: 120 },
      raw: { type: 'result', subtype: 'error_max_turns' },
      limitHit: true,
      toolUsed: true,
    });

    // 2) Chain deferral (background call with no Robin credential configured → deferred: true)
    const deferredRes = await claudeAgentBackend.run(
      baseInput({ surface: 'agentic-autonomous' }),
      baseCtx({
        callClass: 'background',
        chain: {
          env: { CLAUDE_TOKEN_SHARED: 'sk-ant-oat01-FAKE-shared' },
          userData: () => tmpData,
          mode: () => 'auto',
          now: () => 1_700_000_000_000,
          notify: async () => {},
          runSdk: async () => okSdkResult,
        },
      }),
    );

    assert.equal(deferredRes.status, 'error');
    assert.equal(deferredRes.deferred, true);
    assert.equal(deferredRes.stopped, undefined);
    assert.equal(deferredRes.limitHit, true);
    assert.equal(deferredRes.toolUsed, false);
    assert.match(deferredRes.text, /quota deferred/);

    // 3) Chain stop (interactive call when all configured credentials are rejected → stopped: true)
    const stoppedRes = await claudeAgentBackend.run(
      baseInput(),
      baseCtx({
        callClass: 'interactive',
        chain: {
          env: { CLAUDE_TOKEN_ROBIN: 'sk-ant-oat01-FAKE-robin' },
          userData: () => tmpData,
          mode: () => 'auto',
          now: () => 1_700_000_000_000,
          notify: async () => {},
          runSdk: async () => ({
            status: 'error',
            text: "You've hit your weekly limit",
            turns: 1,
            costUsd: 0.01,
            usage: { inputTokens: 10, outputTokens: 5 },
            raw: null,
            limitHit: true,
            toolUsed: false,
          }),
        },
      }),
    );

    assert.equal(stoppedRes.status, 'error');
    assert.equal(stoppedRes.stopped, true);
    assert.equal(stoppedRes.deferred, undefined);
    assert.equal(stoppedRes.limitHit, true);
    assert.equal(stoppedRes.toolUsed, false);
    assert.equal(stoppedRes.costUsd, 0.01);
    assert.deepEqual(stoppedRes.usage, { inputTokens: 10, outputTokens: 5 });
    assert.match(stoppedRes.text, /quota exhausted/);
  } finally {
    rmSync(tmpData, { recursive: true, force: true });
  }
});

test('ClaudeAgentBackend: strips write/shell builtins from allowedTools when canUseTool is set', async () => {
  const captured: RunSdkInput[] = [];
  const captureSdk = async (input: RunSdkInput) => {
    captured.push(input);
    return {
      status: 'success' as const,
      text: 'ok',
      turns: 1,
      costUsd: 0.01,
      usage: { inputTokens: 10, outputTokens: 5 },
      raw: null,
      limitHit: false,
      toolUsed: false,
    };
  };

  await claudeAgentBackend.run(
    baseInput({
      allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'mcp__robin__recall'],
      canUseTool: () => ({ behavior: 'allow' }),
    }),
    baseCtx({ runSdk: captureSdk }),
  );
  assert.deepEqual(captured[0]?.allowedTools, ['Read', 'Glob', 'Grep', 'mcp__robin__recall']);

  await claudeAgentBackend.run(
    baseInput({
      allowedTools: ['Read', 'Edit'],
      canUseTool: undefined,
    }),
    baseCtx({ runSdk: captureSdk }),
  );
  assert.deepEqual(captured[1]?.allowedTools, ['Read', 'Edit']);
});

test('ClaudeAgentBackend.run: strips the operator marker from explicit input.mcpServers', async () => {
  let seenMcp: Record<string, { env?: Record<string, string> }> | undefined;
  const explicit = {
    custom: {
      type: 'stdio',
      command: 'custom',
      args: [],
      env: { ROBIN_OPERATOR_SESSION: '1', KEEP: 'x' },
    },
  };
  await claudeAgentBackend.run(
    baseInput({ mcpServers: explicit }),
    baseCtx({
      runSdk: async (sdkInput) => {
        seenMcp = sdkInput.mcpServers as typeof seenMcp;
        return okSdkResult;
      },
    }),
  );
  assert.deepEqual(seenMcp?.custom.env, { KEEP: 'x', ROBIN_AGENT_RUN: '1' });
});
