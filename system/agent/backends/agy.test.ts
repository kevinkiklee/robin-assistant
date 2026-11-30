import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { BackendRunContext, BackendRunInput } from '../backend.ts';
import { CREDENTIAL_SOURCE_VARS } from '../credentials/config.ts';
import { OUTCOME_ENVELOPE_FORMAT } from '../outcome.ts';
import {
  type AgyChildProcess,
  type AgySpawnRequest,
  agyAgentBackend,
  createAgyAgentBackend,
  DEFAULT_AGY_AGENT_MODEL,
  verifyAgyMcpPlugin,
} from './agy.ts';

interface FakeChildControls {
  child: AgyChildProcess;
  stdinChunks: string[];
  stdinEnded: boolean;
  kills: Array<NodeJS.Signals | number | undefined>;
  emitStdout: (data: string) => void;
  emitStderr: (data: string) => void;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
  emitError: (err: Error) => void;
}

function makeFakeChild(opts?: { exitOnTerm?: boolean; exitOnKill?: boolean }): FakeChildControls {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  let stdinEnded = false;
  const kills: Array<NodeJS.Signals | number | undefined> = [];
  let closed = false;

  const emitClose = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (closed) return;
    closed = true;
    stdout.end();
    stderr.end();
    emitter.emit('close', code, signal);
  };

  const child: AgyChildProcess = {
    stdin: {
      write(chunk: string) {
        stdinChunks.push(chunk);
        return true;
      },
      end(chunk?: string) {
        if (chunk !== undefined) stdinChunks.push(chunk);
        stdinEnded = true;
        return this;
      },
      on() {
        return this;
      },
    },
    stdout,
    stderr,
    kill(signal?: NodeJS.Signals | number) {
      kills.push(signal);
      if (signal === 'SIGTERM' && opts?.exitOnTerm !== false) {
        queueMicrotask(() => emitClose(null, 'SIGTERM'));
      } else if (signal === 'SIGKILL' && opts?.exitOnKill !== false) {
        queueMicrotask(() => emitClose(null, 'SIGKILL'));
      }
      return true;
    },
    on: emitter.on.bind(emitter),
  };

  return {
    child,
    stdinChunks,
    get stdinEnded() {
      return stdinEnded;
    },
    kills,
    emitStdout: (data: string) => stdout.write(data),
    emitStderr: (data: string) => stderr.write(data),
    emitClose,
    emitError: (err: Error) => emitter.emit('error', err),
  };
}

function ndjson(...events: unknown[]): string {
  return `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

function baseInput(cwd: string, overrides: Partial<BackendRunInput> = {}): BackendRunInput {
  return {
    goal: 'Inspect the repository and summarize findings',
    cwd,
    allowedTools: ['Read', 'Glob', 'Grep'],
    permissionMode: 'default',
    maxTurns: 10,
    timeoutMs: 60_000,
    maxBudgetUsd: 3,
    surface: 'agentic-on-demand',
    ...overrides,
  };
}

function baseCtx(overrides: Partial<BackendRunContext> = {}): BackendRunContext {
  const controller = new AbortController();
  return {
    abortSignal: controller.signal,
    onMessage: () => {},
    callClass: 'interactive',
    ...overrides,
  };
}

function writeValidPluginConfig(home: string, userDataDir: string): string {
  const dir = join(home, '.gemini', 'config', 'plugins', 'robin');
  mkdirSync(dir, { recursive: true });
  const mcpPath = join(dir, 'mcp_config.json');
  writeFileSync(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        core: {
          command: '/usr/local/bin/node',
          args: ['/repo/dist/cli.js', 'mcp', 'core'],
          env: { ROBIN_USER_DATA_DIR: userDataDir },
        },
        extension: {
          command: '/usr/local/bin/node',
          args: ['/repo/dist/cli.js', 'mcp', 'extension'],
          env: { ROBIN_USER_DATA_DIR: userDataDir },
        },
      },
    }),
    'utf8',
  );
  return mcpPath;
}

test('agyAgentBackend exposes id, locality, and defaultModel', () => {
  assert.equal(agyAgentBackend.id, 'agy');
  assert.equal(agyAgentBackend.locality, 'cloud');
  assert.equal(agyAgentBackend.defaultModel, DEFAULT_AGY_AGENT_MODEL);
  assert.equal(DEFAULT_AGY_AGENT_MODEL, 'gemini-4-neon-high');
});

test('AgyAgentBackend: spawns resolved binary with stream-json, sandbox, clamped effort, settings, stdin framing, and env hardening', async () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-run-'));
  const realDir = join(root, 'real');
  const linkDir = join(root, 'link');
  mkdirSync(realDir, { recursive: true });
  symlinkSync(realDir, linkDir);

  const savedEnv = new Map<string, string | undefined>();
  const envKeysToTest = [
    'CLAUDECODE',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'ANTHROPIC_API_KEY',
    'CLAUDE_API_KEY',
    ...CREDENTIAL_SOURCE_VARS,
  ];
  for (const key of envKeysToTest) {
    savedEnv.set(key, process.env[key]);
    process.env[key] = `fake-secret-${key}`;
  }

  try {
    let seenReq: AgySpawnRequest | undefined;
    let fake: FakeChildControls | undefined;
    const streamed: unknown[] = [];

    const backend = createAgyAgentBackend({
      binaryPath: '/opt/custom/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: (req) => {
        seenReq = req;
        fake = makeFakeChild();
        queueMicrotask(() => {
          // Split a single JSON event across two chunks to verify partial-line buffering.
          const line1 = `${JSON.stringify({ event: 'init', session_id: 'sess-42' })}\n`;
          const stepLine = `${JSON.stringify({ event: 'step_update', step: 'tool_use', tool: 'read_file' })}\n`;
          const splitAt = Math.floor(stepLine.length / 2);
          const resultLine = ndjson({
            event: 'result',
            result: {
              status: 'SUCCESS',
              response: 'All checks green.',
              structured_output: { outcome: 'did-work', impact: 'low', notes: 'checked' },
              num_turns: 3,
              usage: {
                input_tokens: 1500,
                output_tokens: 420,
                thinking_tokens: 180,
                cache_read_tokens: 600,
              },
            },
          });
          fake?.emitStdout(line1 + stepLine.slice(0, splitAt));
          fake?.emitStdout(stepLine.slice(splitAt) + resultLine);
          fake?.emitClose(0);
        });
        return fake.child;
      },
    });

    const result = await backend.run(
      baseInput(linkDir, {
        effort: 'high',
        timeoutMs: 45_200,
        outputFormat: OUTCOME_ENVELOPE_FORMAT,
      }),
      baseCtx({ onMessage: (m) => streamed.push(m) }),
    );

    assert.ok(seenReq, 'spawnProcess must be called');
    assert.equal(seenReq.bin, '/opt/custom/agy');
    assert.equal(seenReq.cwd, realpathSync(realDir));

    const flagVal = (flag: string) => {
      const idx = seenReq?.args.indexOf(flag) ?? -1;
      return idx >= 0 ? seenReq?.args[idx + 1] : undefined;
    };
    assert.equal(seenReq.args.includes('-p'), false);
    assert.equal(seenReq.args.includes('--print'), false);
    assert.equal(flagVal('--input-format'), 'stream-json');
    assert.equal(flagVal('--output-format'), 'stream-json');
    assert.equal(flagVal('--model'), DEFAULT_AGY_AGENT_MODEL);
    assert.equal(flagVal('--effort'), 'high');
    assert.ok(seenReq.args.includes('--disable-slash-commands'));
    assert.equal(flagVal('--print-timeout'), '46s');
    assert.ok(seenReq.args.includes('--sandbox'));

    const settingsRaw = flagVal('--settings');
    assert.ok(settingsRaw);
    const settings = JSON.parse(settingsRaw) as {
      agentMode: string;
      toolPermission: string;
      allowNonWorkspaceAccess: boolean;
      permissions: { allow: string[]; deny: string[] };
    };
    assert.equal(settings.agentMode, '');
    assert.equal(settings.toolPermission, 'request-review');
    assert.equal(settings.allowNonWorkspaceAccess, false);
    assert.ok(settings.permissions.allow.includes(`read_file(${realpathSync(realDir)})`));

    // --json-schema unwraps { type: 'json_schema', schema } inline when <= 4KB
    const schemaArg = flagVal('--json-schema');
    assert.ok(schemaArg);
    const parsedSchema = JSON.parse(schemaArg) as Record<string, unknown>;
    assert.equal(parsedSchema.type, 'object');
    assert.equal('schema' in parsedSchema, false);

    // stdin framing: NDJSON user message
    assert.ok(fake);
    const stdinPayload = fake.stdinChunks.join('');
    assert.ok(stdinPayload.endsWith('\n'));
    assert.deepEqual(JSON.parse(stdinPayload.trim()), {
      event: 'user',
      message: { content: 'Inspect the repository and summarize findings' },
    });

    // Env hardening
    assert.equal(seenReq.env.ROBIN_INTERNAL_SDK, '1');
    assert.equal(seenReq.env.ROBIN_AGENT_RUN, '1');
    for (const key of envKeysToTest) {
      assert.equal(key in seenReq.env, false, `env must delete ${key}`);
    }

    // Streamed events + parsed terminal result
    assert.equal(streamed.length, 3);
    assert.equal(result.status, 'success');
    assert.equal(result.text, 'All checks green.');
    assert.deepEqual(result.structured, { outcome: 'did-work', impact: 'low', notes: 'checked' });
    assert.equal(result.turns, 3);
    assert.equal(result.costUsd, 0);
    assert.equal(result.toolUsed, true);
    assert.equal(result.limitHit, false);
    assert.deepEqual(result.usage, {
      inputTokens: 1500,
      outputTokens: 420,
      cachedInputTokens: 600,
    });
  } finally {
    for (const [key, val] of savedEnv) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('AgyAgentBackend: clamps max effort to high and writes temp file for >4KB --json-schema, cleaning up in finally', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-schema-test-'));
  try {
    const bigSchema = {
      type: 'json_schema',
      schema: {
        type: 'object',
        properties: {
          outcome: { type: 'string', description: 'x'.repeat(5000) },
        },
        required: ['outcome'],
      },
    };

    let seenSchemaPath: string | undefined;
    let schemaContentDuringRun: string | undefined;
    let seenEffort: string | undefined;

    const backend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: (req) => {
        const effortIdx = req.args.indexOf('--effort');
        seenEffort = effortIdx >= 0 ? req.args[effortIdx + 1] : undefined;
        const schemaIdx = req.args.indexOf('--json-schema');
        seenSchemaPath = schemaIdx >= 0 ? req.args[schemaIdx + 1] : undefined;
        if (seenSchemaPath && existsSync(seenSchemaPath)) {
          schemaContentDuringRun = readFileSync(seenSchemaPath, 'utf8');
        }
        const fake = makeFakeChild();
        queueMicrotask(() => {
          fake.emitStdout(
            ndjson({
              event: 'result',
              result: {
                status: 'SUCCESS',
                response: 'done',
                structured_output: { outcome: 'ok' },
                num_turns: 1,
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            }),
          );
          fake.emitClose(0);
        });
        return fake.child;
      },
    });

    const res = await backend.run(
      baseInput(workDir, { effort: 'max', outputFormat: bigSchema }),
      baseCtx(),
    );

    assert.equal(seenEffort, 'high');
    assert.ok(seenSchemaPath);
    assert.ok(seenSchemaPath.endsWith('schema.json'));
    assert.ok(schemaContentDuringRun);
    const parsedFile = JSON.parse(schemaContentDuringRun) as Record<string, unknown>;
    assert.equal(parsedFile.type, 'object');
    assert.equal('schema' in parsedFile, false);
    // Temp file and parent dir must be removed in finally.
    assert.equal(existsSync(seenSchemaPath), false);
    assert.equal(res.status, 'success');
    assert.equal(res.toolUsed, false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('AgyAgentBackend: maps denied_actions envelope (SUCCESS + empty response + denied_actions) to status denied', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-denied-'));
  try {
    const backend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        const fake = makeFakeChild();
        queueMicrotask(() => {
          fake.emitStdout(
            ndjson({
              event: 'result',
              result: {
                status: 'SUCCESS',
                response: '',
                denied_actions: [{ action: 'command' }],
                num_turns: 1,
                usage: { input_tokens: 100, output_tokens: 20 },
              },
            }),
          );
          fake.emitClose(0);
        });
        return fake.child;
      },
    });

    const res = await backend.run(baseInput(workDir), baseCtx());
    assert.equal(res.status, 'denied');
    assert.equal(res.costUsd, 0);
    assert.equal(res.limitHit, false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('AgyAgentBackend: detects rate limits matching LIMIT_ERROR_RE in result.error or stderr', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-limit-'));
  try {
    const fromResultError = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        const fake = makeFakeChild();
        queueMicrotask(() => {
          fake.emitStdout(
            ndjson({
              event: 'result',
              result: {
                status: 'ERROR',
                error: '429 RESOURCE_EXHAUSTED: quota exceeded',
              },
            }),
          );
          fake.emitClose(1);
        });
        return fake.child;
      },
    });

    const r1 = await fromResultError.run(baseInput(workDir), baseCtx());
    assert.equal(r1.status, 'error');
    assert.equal(r1.limitHit, true);
    assert.equal(r1.toolUsed, false);

    const fromStderr = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        const fake = makeFakeChild();
        queueMicrotask(() => {
          fake.emitStderr('rate limit reached, try again later\n');
          fake.emitClose(1);
        });
        return fake.child;
      },
    });

    const r2 = await fromStderr.run(baseInput(workDir), baseCtx());
    assert.equal(r2.status, 'error');
    assert.equal(r2.limitHit, true);
    assert.equal(r2.toolUsed, false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('AgyAgentBackend: enforces maxTurns strictly above cap without cutting off valid final turn or completed SUCCESS', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-turns-'));
  try {
    // 1. Exceeding maxTurns (3 tool steps with maxTurns=2) kills child and returns max_turns.
    let fake: FakeChildControls | undefined;
    const backend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        fake = makeFakeChild({ exitOnTerm: true });
        queueMicrotask(() => {
          fake?.emitStdout(
            ndjson(
              { event: 'step_update', step: 'tool_use', tool: 'read_file' },
              { event: 'step_update', step: 'tool_use', tool: 'read_file' },
              { event: 'step_update', step: 'tool_use', tool: 'read_file' },
            ),
          );
        });
        return fake.child;
      },
    });

    const res = await backend.run(baseInput(workDir, { maxTurns: 2 }), baseCtx());
    assert.equal(res.status, 'max_turns');
    assert.equal(res.turns, 3);
    assert.equal(res.toolUsed, true);
    assert.ok(fake?.kills.includes('SIGTERM'));

    // 2. Valid final turn at maxTurns=1 (1 tool step + SUCCESS) is NOT killed.
    let finalTurnFake: FakeChildControls | undefined;
    const validFinalBackend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        finalTurnFake = makeFakeChild({ exitOnTerm: true });
        queueMicrotask(() => {
          finalTurnFake?.emitStdout(
            ndjson(
              { event: 'step_update', step: 'tool_use', tool: 'read_file' },
              {
                event: 'result',
                result: {
                  status: 'SUCCESS',
                  response: 'finished on turn 1',
                  num_turns: 1,
                  usage: { input_tokens: 20, output_tokens: 10 },
                },
              },
            ),
          );
          finalTurnFake?.emitClose(0);
        });
        return finalTurnFake.child;
      },
    });

    const resFinal = await validFinalBackend.run(baseInput(workDir, { maxTurns: 1 }), baseCtx());
    assert.equal(resFinal.status, 'success');
    assert.equal(resFinal.text, 'finished on turn 1');
    assert.equal(resFinal.turns, 1);
    assert.equal(resFinal.toolUsed, true);
    assert.deepEqual(finalTurnFake?.kills, []);

    // 3. Same-chunk completed SUCCESS result takes precedence over hitMaxTurns.
    const sameChunkBackend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        const chunkFake = makeFakeChild({ exitOnTerm: true });
        queueMicrotask(() => {
          chunkFake.emitStdout(
            ndjson(
              { event: 'step_update', step: 'tool_use', tool: 'read_file' },
              { event: 'step_update', step: 'tool_use', tool: 'read_file' },
              { event: 'step_update', step: 'tool_use', tool: 'read_file' },
              {
                event: 'result',
                result: {
                  status: 'SUCCESS',
                  response: 'completed in same chunk',
                  num_turns: 3,
                  usage: { input_tokens: 40, output_tokens: 15 },
                },
              },
            ),
          );
          chunkFake.emitClose(0);
        });
        return chunkFake.child;
      },
    });

    const resSameChunk = await sameChunkBackend.run(baseInput(workDir, { maxTurns: 2 }), baseCtx());
    assert.equal(resSameChunk.status, 'success');
    assert.equal(resSameChunk.text, 'completed in same chunk');
    assert.equal(resSameChunk.turns, 3);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('AgyAgentBackend: AbortSignal sends SIGTERM and escalates to SIGKILL cleanly with Error message preserved', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-abort-'));
  try {
    let fake: FakeChildControls | undefined;
    const controller = new AbortController();

    const backend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      killEscalationMs: 25,
      spawnProcess: () => {
        // Ignore SIGTERM so escalation to SIGKILL is exercised.
        fake = makeFakeChild({ exitOnTerm: false, exitOnKill: true });
        queueMicrotask(() => {
          controller.abort(new Error('runAgent timeout'));
        });
        return fake.child;
      },
    });

    const res = await backend.run(baseInput(workDir), baseCtx({ abortSignal: controller.signal }));
    assert.equal(res.status, 'error');
    assert.equal(res.text, 'runAgent timeout');
    assert.equal(res.limitHit, false);
    assert.deepEqual(fake?.kills, ['SIGTERM', 'SIGKILL']);

    // Already-aborted AbortSignal returns immediately without spawning, preserving Error.message.
    let spawned = false;
    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    const backend2 = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        spawned = true;
        return makeFakeChild().child;
      },
    });
    const r2 = await backend2.run(baseInput(workDir), baseCtx({ abortSignal: preAborted.signal }));
    assert.equal(spawned, false);
    assert.equal(r2.status, 'error');
    assert.equal(r2.text, 'already aborted');
    assert.equal(r2.limitHit, false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('verifyAgyMcpPlugin & Review Focus #5: fails fast on missing/corrupt/mismatched userDataDir for MCP handlers, skips for non-MCP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-mcp-check-'));
  const fakeHome = join(root, 'home');
  const workDir = join(root, 'work');
  const expectedUd = join(root, 'instance-a', 'user-data');
  const otherUd = join(root, 'instance-b', 'user-data');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  try {
    // 1. Missing mcp_config.json -> fails
    const missing = verifyAgyMcpPlugin({ home: fakeHome, userDataDir: expectedUd });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /missing/i);

    // 2. Non-MCP handler skips check and spawns normally even when plugin is missing.
    let spawnCount = 0;
    const backend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      home: fakeHome,
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        spawnCount += 1;
        const fake = makeFakeChild();
        queueMicrotask(() => {
          fake.emitStdout(
            ndjson({
              event: 'result',
              result: {
                status: 'SUCCESS',
                response: 'ok',
                num_turns: 1,
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            }),
          );
          fake.emitClose(0);
        });
        return fake.child;
      },
    });

    const nonMcpRes = await backend.run(
      baseInput(workDir, { allowedTools: ['Read', 'Edit'] }),
      baseCtx({ userDataDir: expectedUd }),
    );
    assert.equal(nonMcpRes.status, 'success');
    assert.equal(spawnCount, 1);

    // 3. MCP handler fails fast BEFORE spawning when mcp_config.json is missing.
    const mcpMissingRes = await backend.run(
      baseInput(workDir, { allowedTools: ['mcp__robin__recall'] }),
      baseCtx({ userDataDir: expectedUd }),
    );
    assert.equal(mcpMissingRes.status, 'error');
    assert.equal(mcpMissingRes.limitHit, false);
    assert.equal(spawnCount, 1, 'must not spawn when plugin config is missing');

    // 4. Corrupt mcp_config.json -> fails fast without spawning.
    const pluginDir = join(fakeHome, '.gemini', 'config', 'plugins', 'robin');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'mcp_config.json'), '{not-valid-json', 'utf8');
    const corrupt = verifyAgyMcpPlugin({ home: fakeHome, userDataDir: expectedUd });
    assert.equal(corrupt.ok, false);
    assert.match(corrupt.error, /corrupt|invalid json/i);

    const mcpCorruptRes = await backend.run(
      baseInput(workDir, { allowedTools: ['mcp__robin__recall'] }),
      baseCtx({ userDataDir: expectedUd }),
    );
    assert.equal(mcpCorruptRes.status, 'error');
    assert.equal(spawnCount, 1, 'must not spawn when plugin config is corrupt');

    // 5. Mismatched ROBIN_USER_DATA_DIR -> fails fast without spawning.
    writeValidPluginConfig(fakeHome, otherUd);
    const mismatch = verifyAgyMcpPlugin({ home: fakeHome, userDataDir: expectedUd });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.error, /ROBIN_USER_DATA_DIR|mismatch/i);

    const mcpMismatchRes = await backend.run(
      baseInput(workDir, { allowedTools: ['mcp__robin__recall'] }),
      baseCtx({ userDataDir: expectedUd }),
    );
    assert.equal(mcpMismatchRes.status, 'error');
    assert.equal(spawnCount, 1, 'must not spawn when ROBIN_USER_DATA_DIR mismatches');

    // 6. Matching ROBIN_USER_DATA_DIR (including symlinked vs realpath forms) -> passes and spawns.
    mkdirSync(expectedUd, { recursive: true });
    const symlinkUd = join(root, 'instance-a-link');
    symlinkSync(expectedUd, symlinkUd);
    writeValidPluginConfig(fakeHome, realpathSync(expectedUd));
    const valid = verifyAgyMcpPlugin({ home: fakeHome, userDataDir: expectedUd });
    assert.deepEqual(valid, { ok: true });
    const validSymlink = verifyAgyMcpPlugin({ home: fakeHome, userDataDir: symlinkUd });
    assert.deepEqual(validSymlink, { ok: true });

    const mcpOkRes = await backend.run(
      baseInput(workDir, { allowedTools: ['mcp__robin__recall'] }),
      baseCtx({ userDataDir: symlinkUd }),
    );
    assert.equal(mcpOkRes.status, 'success');
    assert.equal(spawnCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AgyAgentBackend: omits --effort when unset or conflicting with model effort suffix', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-effort-'));
  try {
    const seenArgs: string[][] = [];
    const backend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: (req) => {
        seenArgs.push([...req.args]);
        const fake = makeFakeChild();
        queueMicrotask(() => {
          fake.emitStdout(
            ndjson({
              event: 'result',
              result: { status: 'SUCCESS', response: 'ok', num_turns: 1 },
            }),
          );
          fake.emitClose(0);
        });
        return fake.child;
      },
    });

    // 1. Unset effort -> omit --effort completely
    await backend.run(baseInput(workDir, { model: 'gemini-3.8-flash-low' }), baseCtx());
    // 2. Conflicting model suffix + explicit effort -> omit --effort so agy doesn't reject
    await backend.run(
      baseInput(workDir, { model: 'gemini-3.8-flash-low', effort: 'high' }),
      baseCtx(),
    );
    // 3. Unsuffixed model + explicit effort -> pass --effort
    await backend.run(baseInput(workDir, { model: 'gemini-3.8-flash', effort: 'low' }), baseCtx());
    // 4. Native xhigh model + xhigh effort -> pass --effort xhigh; high model + xhigh -> omit
    await backend.run(
      baseInput(workDir, { model: 'gemini-4-neon-xhigh', effort: 'xhigh' }),
      baseCtx(),
    );
    await backend.run(
      baseInput(workDir, { model: 'gemini-4-argon-high', effort: 'xhigh' }),
      baseCtx(),
    );

    assert.equal(seenArgs[0]?.includes('--effort'), false);
    assert.equal(seenArgs[1]?.includes('--effort'), false);
    const idx = seenArgs[2]?.indexOf('--effort') ?? -1;
    assert.ok(idx >= 0);
    assert.equal(seenArgs[2]?.[idx + 1], 'low');
    const xhighIdx = seenArgs[3]?.indexOf('--effort') ?? -1;
    assert.ok(xhighIdx >= 0);
    assert.equal(seenArgs[3]?.[xhighIdx + 1], 'xhigh');
    assert.equal(seenArgs[4]?.includes('--effort'), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('AgyAgentBackend: strips ANTHROPIC_AUTH_TOKEN, rejects non-plugin mcpServers, counts agent_response turns, and maps empty SUCCESS to limitHit', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-audit-'));
  const prevAuth = process.env.ANTHROPIC_AUTH_TOKEN;
  process.env.ANTHROPIC_AUTH_TOKEN = 'fake-anthropic-token';
  try {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    let killed = false;
    const backend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: (req) => {
        seenEnv = req.env;
        const fake = makeFakeChild();
        fake.child.kill = () => {
          killed = true;
          return true;
        };
        queueMicrotask(() => {
          // 3 parallel tool steps + 1 completed agent_response step must count as 1 turn (not 3)
          fake.emitStdout(
            [
              ndjson({
                event: 'step_update',
                step_update: {
                  step_index: 1,
                  state: 'DONE',
                  step_type: 'tool',
                  tool_name: 'search_web',
                },
              }),
              ndjson({
                event: 'step_update',
                step_update: {
                  step_index: 2,
                  state: 'DONE',
                  step_type: 'tool',
                  tool_name: 'search_web',
                },
              }),
              ndjson({
                event: 'step_update',
                step_update: {
                  step_index: 3,
                  state: 'DONE',
                  step_type: 'tool',
                  tool_name: 'read_file',
                },
              }),
              ndjson({
                event: 'step_update',
                step_update: { step_index: 4, state: 'DONE', step_type: 'agent_response' },
              }),
              ndjson({
                event: 'result',
                result: { status: 'SUCCESS', response: '', num_turns: 1 },
              }),
            ].join(''),
          );
          fake.emitClose(0);
        });
        return fake.child;
      },
    });

    // Non-plugin runtime MCP server rejected before spawning
    const badMcp = await backend.run(
      baseInput(workDir, { mcpServers: { custom_external: { command: 'node' } } }),
      baseCtx(),
    );
    assert.equal(badMcp.status, 'error');
    assert.match(badMcp.text, /runtime-only MCP server.*custom_external/i);
    assert.equal(seenEnv, undefined);

    // Parallel tool steps do not trip maxTurns=2; empty SUCCESS maps to limitHit error; ANTHROPIC_AUTH_TOKEN stripped
    const res = await backend.run(baseInput(workDir, { maxTurns: 2 }), baseCtx());
    assert.equal(killed, false);
    const capturedEnv = seenEnv as NodeJS.ProcessEnv | undefined;
    assert.ok(capturedEnv, 'spawnProcess must have captured env');
    assert.equal(capturedEnv.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(res.status, 'error');
    assert.equal(res.limitHit, true);
    assert.equal(res.toolUsed, true);
  } finally {
    if (prevAuth === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
    else process.env.ANTHROPIC_AUTH_TOKEN = prevAuth;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('AgyAgentBackend: reports max(num_turns, streamedTurns) and gives --json-schema +1 turn headroom', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'robin-agy-schema-turns-'));
  try {
    let killed = false;
    const backend = createAgyAgentBackend({
      binaryPath: '/opt/agy',
      globalAllowedMcpPrefixes: [],
      spawnProcess: () => {
        const fake = makeFakeChild({ exitOnTerm: true });
        const origKill = fake.child.kill;
        fake.child.kill = (sig) => {
          killed = true;
          return origKill(sig);
        };
        queueMicrotask(() => {
          // 2 work agent_response turns + 1 --json-schema formatting turn = 3 agent_response steps,
          // while agy terminal num_turns only reports user inputs (2). Must NOT trip maxTurns=2.
          fake.emitStdout(
            [
              ndjson({
                event: 'step_update',
                step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response' },
              }),
              ndjson({
                event: 'step_update',
                step_update: {
                  step_index: 2,
                  state: 'DONE',
                  step_type: 'tool',
                  tool_name: 'read_file',
                },
              }),
              ndjson({
                event: 'step_update',
                step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response' },
              }),
              ndjson({
                event: 'step_update',
                step_update: { step_index: 4, state: 'DONE', step_type: 'user_input' },
              }),
              ndjson({
                event: 'step_update',
                step_update: { step_index: 5, state: 'DONE', step_type: 'agent_response' },
              }),
              ndjson({
                event: 'result',
                result: {
                  status: 'SUCCESS',
                  response: 'done',
                  structured_output: { outcome: 'did-work', impact: 'low' },
                  num_turns: 2,
                  usage: { input_tokens: 100, output_tokens: 40 },
                },
              }),
            ].join(''),
          );
          fake.emitClose(0);
        });
        return fake.child;
      },
    });

    const res = await backend.run(
      baseInput(workDir, { maxTurns: 2, outputFormat: OUTCOME_ENVELOPE_FORMAT }),
      baseCtx(),
    );
    assert.equal(killed, false);
    assert.equal(res.status, 'success');
    assert.equal(res.turns, 3);
    assert.deepEqual(res.structured, { outcome: 'did-work', impact: 'low' });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
