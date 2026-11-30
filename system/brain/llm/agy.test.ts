import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { UsageLedger } from '../../agent/usage-ledger.ts';
import type { RobinDb } from '../memory/db.ts';
import { migration011 } from '../memory/migrations/011-agent-usage.ts';
import { migration037 } from '../memory/migrations/037-agent-usage-compactions.ts';
import { migration042 } from '../memory/migrations/042-agent-usage-backend.ts';
import {
  type AgyProcessRun,
  AgyProvider,
  buildAgyLockedDownSettings,
  buildAgySubprocessEnv,
  defaultRunAgyProcess,
  isConflictingAgyEffort,
  resolveAgyBin,
  resolveAgyEffortArg,
} from './agy.ts';
import { ProviderAuthError, ProviderLimitError } from './errors.ts';

function ledgerDb(): RobinDb {
  const d = new Database(':memory:') as unknown as RobinDb;
  migration011.up(d);
  migration037.up(d);
  migration042.up(d);
  return d;
}

function ndjson(...events: unknown[]): string {
  return `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

test('resolveAgyBin follows priority: binaryPath > ROBIN_AGY_BIN > ~/.local/bin/agy > agy', () => {
  assert.equal(
    resolveAgyBin({
      binaryPath: '/opt/custom/agy',
      env: { ROBIN_AGY_BIN: '/opt/env/agy' },
      home: '/home/sample',
      isExecutable: () => true,
    }),
    '/opt/custom/agy',
  );

  assert.equal(
    resolveAgyBin({
      env: { ROBIN_AGY_BIN: '/opt/env/agy' },
      home: '/home/sample',
      isExecutable: () => true,
    }),
    '/opt/env/agy',
  );

  assert.equal(
    resolveAgyBin({
      env: {},
      home: '/home/sample',
      isExecutable: (p) => p === join('/home/sample', '.local', 'bin', 'agy'),
    }),
    join('/home/sample', '.local', 'bin', 'agy'),
  );

  assert.equal(
    resolveAgyBin({
      env: {},
      home: '/home/sample',
      isExecutable: () => false,
    }),
    'agy',
  );

  // Real filesystem check: a directory at ~/.local/bin/agy must NOT pass as executable.
  const fakeHome = mkdtempSync(join(tmpdir(), 'robin-agy-home-'));
  try {
    mkdirSync(join(fakeHome, '.local', 'bin', 'agy'), { recursive: true });
    assert.equal(resolveAgyBin({ env: {}, home: fakeHome }), 'agy');
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('AgyProvider exposes cloud subscription defaults and meta', () => {
  const p = new AgyProvider();
  assert.equal(p.name, 'agy');
  assert.equal(p.locality, 'cloud');
  assert.equal(p.billing, 'subscription');
  assert.deepEqual([...p.capabilities].sort(), ['classify', 'reasoning', 'summarize']);
  assert.equal(p.meta.contextWindow, 1_000_000);
  assert.equal(p.meta.inputPricePerM, 0);
  assert.equal(p.meta.outputPricePerM, 0);
});

test('AgyProvider happy path: args, locked-down settings, stdin framing, env isolation, temp cwd cleanup, usage, ledger', async () => {
  const db = ledgerDb();
  const ledger = new UsageLedger(db);
  let seenRun: AgyProcessRun | undefined;
  let cwdExistedDuringRun = false;

  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevGoogleKey = process.env.GOOGLE_API_KEY;
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  process.env.GOOGLE_API_KEY = 'fake-google-key';

  try {
    const provider = new AgyProvider({
      model: 'gemini-3.8-flash',
      effort: 'medium',
      binaryPath: '/opt/bin/agy',
      ledger,
      runProcess: async (run) => {
        seenRun = run;
        cwdExistedDuringRun = existsSync(run.cwd);
        return {
          exitCode: 0,
          stderr: '',
          stdout: ndjson(
            { event: 'init', session_id: 'sess-1' },
            { event: 'step_update', step: 'thinking' },
            {
              event: 'result',
              result: {
                status: 'SUCCESS',
                response: 'Brief answer.',
                num_turns: 1,
                usage: {
                  input_tokens: 1200,
                  output_tokens: 350,
                  thinking_tokens: 200,
                  cache_read_tokens: 400,
                  total_tokens: 1550,
                },
              },
            },
          ),
        };
      },
    });

    const res = await provider.invoke({
      role: 'classify',
      timeoutMs: 45_200,
      systemPrompt: 'Classify concisely.',
      messages: [
        { role: 'user', content: 'first message' },
        { role: 'assistant', content: 'prior reply' },
        { role: 'user', content: 'second message' },
      ],
    });

    assert.ok(seenRun, 'runProcess should have been called');
    assert.equal(seenRun.bin, '/opt/bin/agy');
    assert.equal(seenRun.args.includes('-p'), false);
    assert.equal(seenRun.args.includes('--print'), false);

    // Verify required flags and values
    const flagVal = (flag: string) => {
      const idx = seenRun?.args.indexOf(flag) ?? -1;
      return idx >= 0 ? seenRun?.args[idx + 1] : undefined;
    };
    assert.equal(flagVal('--input-format'), 'stream-json');
    assert.equal(flagVal('--output-format'), 'stream-json');
    assert.equal(flagVal('--model'), 'gemini-3.8-flash');
    assert.equal(flagVal('--effort'), 'medium');
    assert.equal(flagVal('--print-timeout'), '46s');
    assert.ok(seenRun.args.includes('--disable-slash-commands'));

    const settingsRaw = flagVal('--settings');
    assert.ok(settingsRaw, '--settings should be passed');
    const settings = JSON.parse(settingsRaw) as {
      agentMode: string;
      toolPermission: string;
      allowNonWorkspaceAccess: boolean;
      permissions: { allow: string[]; deny: string[] };
    };
    assert.equal(settings.agentMode, '');
    assert.equal(settings.toolPermission, 'request-review');
    assert.equal(settings.allowNonWorkspaceAccess, false);
    assert.deepEqual(settings.permissions.allow, []);
    for (const rule of [
      'command(*)',
      'mcp(*/*)',
      'write_file(*)',
      'edit_file(*)',
      'read_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'mcp(chrome-devtools/*)',
      'mcp(robin_core/*)',
      'mcp(robin_extension/*)',
    ]) {
      assert.ok(settings.permissions.deny.includes(rule), `missing deny rule ${rule}`);
    }

    // Verify stdin NDJSON framing
    assert.ok(seenRun.stdin.endsWith('\n'));
    const stdinLines = seenRun.stdin.trimEnd().split('\n');
    assert.equal(stdinLines.length, 1);
    const stdinMsg = JSON.parse(stdinLines[0]) as {
      event: string;
      message: { content: string };
    };
    assert.equal(stdinMsg.event, 'user');
    assert.equal(
      stdinMsg.message.content,
      '<instructions>\nClassify concisely.\n</instructions>\n\nfirst message\n\nAssistant: prior reply\n\nsecond message',
    );

    // Verify env isolation
    assert.equal(seenRun.env.ROBIN_INTERNAL_SDK, '1');
    assert.equal(seenRun.env.ROBIN_AGENT_RUN, '1');
    assert.equal('GEMINI_API_KEY' in seenRun.env, false);
    assert.equal('GOOGLE_API_KEY' in seenRun.env, false);

    // Verify per-call temp cwd lifecycle
    assert.ok(basename(seenRun.cwd).startsWith('robin-agy-'));
    assert.equal(cwdExistedDuringRun, true);
    assert.equal(existsSync(seenRun.cwd), false);

    // Verify result and usage (outputTokens must NOT double-count thinking_tokens)
    assert.equal(res.text, 'Brief answer.');
    assert.equal(res.costUsd, 0);
    assert.equal(res.provider, 'agy');
    assert.equal(res.usage.inputTokens, 1200);
    assert.equal(res.usage.outputTokens, 350);
    assert.equal(res.usage.cachedInputTokens, 400);

    // Verify UsageLedger row
    const rows = db.prepare('SELECT * FROM agent_usage').all() as Array<{
      surface: string;
      label: string;
      input_tokens: number;
      output_tokens: number;
      cost_usd: number;
      turns: number;
      status: string;
      subtype: string;
    }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].surface, 'provider');
    assert.equal(rows[0].label, 'classify');
    assert.equal(rows[0].input_tokens, 1200);
    assert.equal(rows[0].output_tokens, 350);
    assert.equal(rows[0].cost_usd, 0);
    assert.equal(rows[0].turns, 1);
    assert.equal(rows[0].status, 'success');
    assert.equal(rows[0].subtype, 'agy');
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = prevGoogleKey;
  }
});

test('AgyProvider structured output: inline --json-schema for small schema and validates structured_output', async () => {
  const schema = z.object({ ok: z.boolean(), score: z.number() });
  let seenSchemaArg: string | undefined;

  const provider = new AgyProvider({
    runProcess: async (run) => {
      const idx = run.args.indexOf('--json-schema');
      seenSchemaArg = idx >= 0 ? run.args[idx + 1] : undefined;
      return {
        exitCode: 0,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: {
            status: 'SUCCESS',
            response: '',
            structured_output: { ok: true, score: 9 },
            num_turns: 1,
            usage: { input_tokens: 50, output_tokens: 15 },
          },
        }),
      };
    },
  });

  const res = await provider.invoke({
    messages: [{ role: 'user', content: 'rate this' }],
    outputSchema: schema,
  });

  assert.ok(seenSchemaArg, '--json-schema should be passed');
  const parsedArg = JSON.parse(seenSchemaArg) as Record<string, unknown>;
  assert.equal('$schema' in parsedArg, false);
  assert.equal(parsedArg.type, 'object');
  assert.deepEqual(res.structured, { ok: true, score: 9 });
});

test('AgyProvider structured output: spills large schema to temp schema.json, falls back to parsing response, cleans up in finally', async () => {
  const schema = z.object({ label: z.string(), count: z.number() });
  let seenSchemaPath: string | undefined;
  let schemaFileContentDuringRun: string | undefined;
  let seenCwd: string | undefined;

  const provider = new AgyProvider({
    schemaFileThresholdBytes: 10,
    runProcess: async (run) => {
      seenCwd = run.cwd;
      const idx = run.args.indexOf('--json-schema');
      seenSchemaPath = idx >= 0 ? run.args[idx + 1] : undefined;
      if (seenSchemaPath && existsSync(seenSchemaPath)) {
        schemaFileContentDuringRun = readFileSync(seenSchemaPath, 'utf8');
      }
      return {
        exitCode: 0,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: {
            status: 'SUCCESS',
            response: '```json\n{"label": "baking", "count": 3}\n```',
            num_turns: 1,
            usage: { input_tokens: 80, output_tokens: 20 },
          },
        }),
      };
    },
  });

  const res = await provider.invoke({
    messages: [{ role: 'user', content: 'extract' }],
    outputSchema: schema,
  });

  assert.ok(seenCwd);
  assert.equal(seenSchemaPath, join(seenCwd, 'schema.json'));
  assert.ok(schemaFileContentDuringRun);
  const parsedFile = JSON.parse(schemaFileContentDuringRun) as Record<string, unknown>;
  assert.equal('$schema' in parsedFile, false);
  assert.equal(parsedFile.type, 'object');
  assert.equal(existsSync(seenCwd), false);
  assert.deepEqual(res.structured, { label: 'baking', count: 3 });
});

test('AgyProvider structured output throws descriptive validation error and still cleans temp dir', async () => {
  const schema = z.object({ count: z.number() });
  let seenCwd: string | undefined;

  const provider = new AgyProvider({
    schemaFileThresholdBytes: 10,
    runProcess: async (run) => {
      seenCwd = run.cwd;
      return {
        exitCode: 0,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: {
            status: 'SUCCESS',
            response: '',
            structured_output: { count: 'not-a-number' },
            num_turns: 1,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      };
    },
  });

  await assert.rejects(
    () => provider.invoke({ messages: [{ role: 'user', content: 'x' }], outputSchema: schema }),
    /structured output validation failed/,
  );
  assert.ok(seenCwd);
  assert.equal(existsSync(seenCwd), false);
});

test('AgyProvider maps auth, quota/429, empty completion, generic error, and missing result event', async () => {
  const makeProvider = (result: {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut?: boolean;
  }) =>
    new AgyProvider({
      runProcess: async () => result,
    });

  // Authentication required -> ProviderAuthError
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: 1,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: { status: 'ERROR', error: 'Authentication required: please log in' },
        }),
      }).invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) =>
      err instanceof ProviderAuthError &&
      err.provider === 'agy' &&
      /^provider auth error: agy:/.test(err.message),
  );

  // Quota exceeded -> ProviderLimitError
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: 1,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: { status: 'ERROR', error: 'Daily quota exceeded for model' },
        }),
      }).invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) =>
      err instanceof ProviderLimitError &&
      err.provider === 'agy' &&
      /^subscription limit: agy:/.test(err.message),
  );

  // 429 RESOURCE_EXHAUSTED -> ProviderLimitError
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: 1,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: { status: 'ERROR', error: '429 RESOURCE_EXHAUSTED: try again later' },
        }),
      }).invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => err instanceof ProviderLimitError && err.provider === 'agy',
  );

  // SUCCESS with empty response and no structured_output -> ProviderLimitError('agy', 'empty completion')
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: 0,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: { status: 'SUCCESS', response: '   ', num_turns: 1 },
        }),
      }).invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) =>
      err instanceof ProviderLimitError &&
      err.provider === 'agy' &&
      /empty completion/.test(err.message),
  );

  // Structured non-string result.error object -> stringified and classified as ProviderLimitError
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: 1,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: { status: 'ERROR', error: { message: 'quota exceeded', code: 429 } },
        }),
      }).invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) =>
      err instanceof ProviderLimitError &&
      err.provider === 'agy' &&
      /quota exceeded/.test(err.message),
  );

  // Unrelated error containing digits 4290 must NOT trigger ProviderLimitError
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: 1,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: { status: 'ERROR', error: 'job 4290 failed due to invalid argument' },
        }),
      }).invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof ProviderLimitError) &&
      !(err instanceof ProviderAuthError) &&
      /4290/.test(err.message),
  );

  // Generic ERROR -> descriptive Error (neither auth nor limit)
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: 1,
        stderr: '',
        stdout: ndjson({
          event: 'result',
          result: { status: 'ERROR', error: 'internal server crash' },
        }),
      }).invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof ProviderAuthError) &&
      !(err instanceof ProviderLimitError) &&
      /internal server crash/.test(err.message),
  );

  // Missing terminal result event -> descriptive Error
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: 1,
        stderr: 'unexpected EOF',
        stdout: ndjson({ event: 'init', session_id: 's1' }),
      }).invoke({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof ProviderAuthError) &&
      !(err instanceof ProviderLimitError) &&
      /result event|unexpected EOF/i.test(err.message),
  );

  // Timed out -> descriptive timeout Error
  await assert.rejects(
    () =>
      makeProvider({
        exitCode: null,
        stderr: '',
        stdout: '',
        timedOut: true,
      }).invoke({ timeoutMs: 250, messages: [{ role: 'user', content: 'hi' }] }),
    /timed out/i,
  );
});

test('defaultRunAgyProcess kills hung child on timeoutMs and leaves no live child PID', async () => {
  const start = Date.now();
  const res = await defaultRunAgyProcess({
    bin: process.execPath,
    args: ['-e', 'process.stdout.write(String(process.pid) + "\\n"); setTimeout(() => {}, 60000)'],
    cwd: tmpdir(),
    env: process.env,
    stdin: '',
    timeoutMs: 300,
  });
  const elapsed = Date.now() - start;

  assert.equal(res.timedOut, true);
  assert.ok(elapsed < 3000, `expected prompt termination, took ${elapsed}ms`);

  const pid = Number(res.stdout.trim());
  assert.ok(
    Number.isInteger(pid) && pid > 0,
    `expected child pid in stdout, got ${JSON.stringify(res.stdout)}`,
  );

  let alive = true;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
  }
  assert.equal(alive, false, `child pid ${pid} should have been terminated`);
});

test('defaultRunAgyProcess delivers stdin, captures stdout, and handles spawn ENOENT cleanly', async () => {
  const ok = await defaultRunAgyProcess({
    bin: process.execPath,
    args: [
      '-e',
      'let s = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c => s += c); process.stdin.on("end", () => process.stdout.write("got:" + s.trim()));',
    ],
    cwd: tmpdir(),
    env: process.env,
    stdin: 'hello-stream\n',
    timeoutMs: 5000,
  });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.timedOut, false);
  assert.equal(ok.stdout, 'got:hello-stream');

  await assert.rejects(
    () =>
      defaultRunAgyProcess({
        bin: '/nonexistent/path/to/definitely-missing-agy-bin',
        args: [],
        cwd: tmpdir(),
        env: process.env,
        stdin: '',
        timeoutMs: 2000,
      }),
    /ENOENT/,
  );
});

test('AgyProvider omits conflicting --effort on suffixed model, passes --sandbox, and strips Claude/Gemini auth env vars', async () => {
  const prevKeys = {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
    CLAUDE_API_KEY: process.env.CLAUDE_API_KEY,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  };
  process.env.ANTHROPIC_API_KEY = 'fake-ak';
  process.env.ANTHROPIC_AUTH_TOKEN = 'fake-at';
  process.env.CLAUDE_API_KEY = 'fake-ck';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-oauth';
  process.env.GEMINI_API_KEY = 'fake-gk';
  try {
    let seenArgs: string[] = [];
    let seenEnv: NodeJS.ProcessEnv = {};
    const provider = new AgyProvider({
      model: 'gemini-3.8-flash-low',
      effort: 'high',
      runProcess: async (req) => {
        seenArgs = req.args;
        seenEnv = req.env;
        return {
          exitCode: 0,
          stderr: '',
          stdout: ndjson({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }),
        };
      },
    });
    const out = await provider.invoke({ messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(out.text, 'ok');
    assert.equal(seenArgs.includes('--effort'), false);
    assert.equal(seenArgs.includes('--sandbox'), true);
    assert.equal(seenEnv.ROBIN_INTERNAL_SDK, '1');
    assert.equal(seenEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(seenEnv.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(seenEnv.CLAUDE_API_KEY, undefined);
    assert.equal(seenEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(seenEnv.GEMINI_API_KEY, undefined);
  } finally {
    for (const [k, v] of Object.entries(prevKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('buildAgyLockedDownSettings denies global and cached MCP servers with explicit empty allow list', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'robin-agy-lockdown-'));
  try {
    const agyDir = join(fakeHome, '.gemini', 'antigravity-cli');
    mkdirSync(join(agyDir, 'mcp', 'acme_docs'), { recursive: true });
    writeFileSync(join(agyDir, 'mcp', 'acme_docs', 'search.json'), '{}', 'utf8');
    writeFileSync(
      join(agyDir, 'settings.json'),
      JSON.stringify({
        permissions: {
          allow: ['mcp(sample_browser/*)', 'command(pnpm)'],
        },
      }),
      'utf8',
    );

    const locked = buildAgyLockedDownSettings({ home: fakeHome });
    assert.deepEqual(locked.permissions.allow, []);
    for (const rule of [
      'mcp(chrome-devtools/*)',
      'mcp(robin_core/*)',
      'mcp(robin_extension/*)',
      'mcp(sample_browser/*)',
      'mcp(acme_docs/*)',
    ]) {
      assert.ok(locked.permissions.deny.includes(rule), `expected deny rule ${rule}`);
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('agy effort resolution supports native xhigh while flagging suffixed mismatches', () => {
  assert.equal(isConflictingAgyEffort('gemini-4-neon-xhigh', 'xhigh'), false);
  assert.equal(resolveAgyEffortArg('gemini-4-neon-xhigh', 'xhigh'), 'xhigh');
  assert.equal(resolveAgyEffortArg('gemini-4-neon', 'xhigh'), 'xhigh');
  assert.equal(isConflictingAgyEffort('gemini-4-argon-high', 'xhigh'), true);
  assert.equal(resolveAgyEffortArg('gemini-4-argon-high', 'xhigh'), undefined);
  assert.equal(resolveAgyEffortArg('gemini-4-argon-high', 'max'), 'high');
});

test('buildAgySubprocessEnv: never passes the operator-session marker on', () => {
  for (const agentRun of [true, false]) {
    const env = buildAgySubprocessEnv({ PATH: '/b', ROBIN_OPERATOR_SESSION: '1' }, { agentRun });
    assert.equal('ROBIN_OPERATOR_SESSION' in env, false, `agentRun=${agentRun}`);
  }
  assert.equal(buildAgySubprocessEnv({}, { agentRun: true }).ROBIN_AGENT_RUN, '1');
});
