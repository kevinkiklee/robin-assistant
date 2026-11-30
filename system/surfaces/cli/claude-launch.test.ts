import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { NetworkPolicy } from '../../lib/network-state.ts';
import { loadEnvFile } from '../../lib/secrets/load-env.ts';
import {
  decideLaunch,
  defaultLaunchDeps,
  type LaunchDeps,
  offlineEnv,
  runClaude,
} from './claude-launch.ts';
import { ORIGINAL_ENV } from './cli-env.ts';

test('flag wins over network state', async () => {
  assert.equal(
    await decideLaunch({
      flag: 'online',
      net: { mode: 'offline' } as NetworkPolicy,
      probeReachable: async () => false,
    }),
    'online',
  );
});
test('unreachable reason means offline', async () => {
  assert.equal(
    await decideLaunch({
      net: {
        mode: 'local-only',
        set_by: 'auto',
        reason: 'quiet_hours+unreachable',
      } as NetworkPolicy,
      probeReachable: async () => true,
    }),
    'offline',
  );
});
test('quiet-hours local-only alone stays online', async () => {
  assert.equal(
    await decideLaunch({
      net: { mode: 'local-only', set_by: 'auto', reason: 'quiet_hours' } as NetworkPolicy,
      probeReachable: async () => true,
    }),
    'online',
  );
});
test('no policy file falls back to the probe', async () => {
  assert.equal(await decideLaunch({ net: null, probeReachable: async () => false }), 'offline');
});
test('an online policy is not trusted alone: the probe decides', async () => {
  const net = { mode: 'online', set_by: 'auto' } as NetworkPolicy;
  assert.equal(await decideLaunch({ net, probeReachable: async () => false }), 'offline');
  assert.equal(await decideLaunch({ net, probeReachable: async () => true }), 'online');
});
test('a policy that says offline goes offline without probing', async () => {
  let probed = 0;
  const probe = async () => {
    probed++;
    return true;
  };
  for (const net of [
    { mode: 'offline' },
    { mode: 'local-only', set_by: 'auto', reason: 'unreachable' },
  ] as NetworkPolicy[])
    assert.equal(await decideLaunch({ net, probeReachable: probe }), 'offline');
  assert.equal(probed, 0);
});
test('offlineEnv maps sonnet/haiku to fast and opus to big', () => {
  const e = offlineEnv({ fast: 'fast:tag', big: 'big:tag' }, 'http://127.0.0.1:5555');
  assert.equal(e.ANTHROPIC_DEFAULT_SONNET_MODEL, 'fast:tag');
  assert.equal(e.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'fast:tag');
  assert.equal(e.ANTHROPIC_DEFAULT_OPUS_MODEL, 'big:tag');
  assert.equal(e.ANTHROPIC_BASE_URL, 'http://127.0.0.1:5555');
  assert.equal(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '65536');
  assert.equal(e.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(e.ANTHROPIC_API_KEY, '');
  assert.equal('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE' in e, false);
});

const newCfg = () => mkdtempSync(join(tmpdir(), 'robin-launch-'));

function harness(over: Partial<LaunchDeps> = {}, opts: { holdExit?: boolean } = {}) {
  const calls: { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const logs: string[] = [];
  const kills: string[] = [];
  let shimClosed = false;
  let child: EventEmitter | undefined;
  const signals = new EventEmitter();
  const deps: LaunchDeps = {
    spawn: (cmd, args, o) => {
      calls.push({ cmd, args, cwd: o.cwd, env: o.env });
      const ee = Object.assign(new EventEmitter(), {
        kill: (sig?: NodeJS.Signals) => {
          kills.push(String(sig));
          return true;
        },
      });
      child = ee;
      if (!opts.holdExit) setImmediate(() => ee.emit('exit', 3, null));
      return ee as never;
    },
    env: { PATH: '/usr/bin', HOME: '/home/fixture' },
    signals: signals as never,
    net: { mode: 'offline' } as NetworkPolicy,
    probeReachable: async () => false,
    ollamaUp: async () => true,
    pidAlive: () => false,
    cwdCheck: () => ({ ok: true }),
    startShim: async () => ({
      url: 'http://127.0.0.1:9999',
      close: async () => {
        shimClosed = true;
      },
    }),
    readModels: () => ({ fast: 'f:1', big: 'b:1' }),
    wiredLimitMb: () => 57344,
    log: (m) => logs.push(m),
    ...over,
  };
  return {
    deps,
    calls,
    logs,
    kills,
    signals,
    exit: (code: number | null, sig: string | null) => child?.emit('exit', code, sig),
    closed: () => shimClosed,
  };
}

const CFG = newCfg();

test('offline launch: args, env, cwd, exit code forwarded, shim closed', async () => {
  const h = harness();
  const code = await runClaude(['--foo'], { repoRoot: '/repo', configDir: CFG, deps: h.deps });
  assert.equal(code, 3);
  assert.equal(h.calls[0].cwd, '/Users/Shared/robin-offline');
  assert.deepEqual(h.calls[0].args, [
    '--model',
    'sonnet',
    '--strict-mcp-config',
    '--mcp-config',
    join(CFG, 'mcp-offline.json'),
    '--foo',
  ]);
  assert.equal(h.calls[0].env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9999');
  assert.equal(h.calls[0].env.CLAUDE_CONFIG_DIR, CFG);
  assert.equal(h.calls[0].env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'b:1');
  assert.equal(h.closed(), true);
});
test('online launch runs plain claude in the repo', async () => {
  const h = harness();
  const code = await runClaude(['--online', '--', '-p', 'hi'], {
    repoRoot: '/repo',
    configDir: CFG,
    deps: h.deps,
  });
  assert.equal(code, 3);
  assert.equal(h.calls[0].cwd, '/repo');
  assert.deepEqual(h.calls[0].args, ['-p', 'hi']);
});
test('offline with Ollama down exits 1 with a hint and does not spawn', async () => {
  const h = harness({ ollamaUp: async () => false });
  assert.equal(
    await runClaude(['--offline'], { repoRoot: '/r', configDir: newCfg(), deps: h.deps }),
    1,
  );
  assert.equal(h.calls.length, 0);
  assert.match(h.logs.join('\n'), /launchctl kickstart/);
});
test('offline refuses when the cwd check fails', async () => {
  const h = harness({ cwdCheck: () => ({ ok: false, reason: 'x is a symlink' }) });
  assert.equal(await runClaude([], { repoRoot: '/r', configDir: newCfg(), deps: h.deps }), 1);
  assert.equal(h.calls.length, 0);
  assert.match(h.logs.join('\n'), /Refusing offline launch: x is a symlink/);
});
test('lock: live pid warns, stale does not, lock removed afterwards', async () => {
  for (const alive of [true, false]) {
    const cfg = newCfg();
    writeFileSync(join(cfg, 'session.lock'), '424242');
    const h = harness({ pidAlive: (p) => alive && p === 424242 });
    await runClaude([], { repoRoot: '/r', configDir: cfg, deps: h.deps });
    assert.equal(/another offline/.test(h.logs.join('\n')), alive);
    assert.equal(existsSync(join(cfg, 'session.lock')), false);
  }
});
test('launcher env supplies the shim URL and model vars', async () => {
  const h = harness();
  await runClaude([], { repoRoot: '/r', configDir: newCfg(), deps: h.deps });
  const e = h.calls[0].env;
  assert.equal(e.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9999');
  assert.equal(e.ANTHROPIC_DEFAULT_SONNET_MODEL, 'f:1');
});

test('the child env never carries keys loaded from the secrets file, online or offline', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-launch-ud-'));
  mkdirSync(join(ud, 'config', 'secrets'), { recursive: true });
  const KEY = 'ROBIN_FIXTURE_LAUNCH_KEY';
  writeFileSync(join(ud, 'config', 'secrets', '.env'), `${KEY}=fixture-not-a-real-key\n`);
  const before = { ...process.env };
  try {
    loadEnvFile(ud); // what loadCliEnv would do: the key is now in process.env
    assert.equal(process.env[KEY], 'fixture-not-a-real-key');
    for (const mode of ['--online', '--offline']) {
      const h = harness({ env: before });
      await runClaude([mode], { repoRoot: '/r', configDir: newCfg(), deps: h.deps });
      assert.equal(h.calls.length, 1, mode);
      assert.equal(KEY in h.calls[0].env, false, `${mode}: secret key leaked`);
      assert.equal(h.calls[0].env.PATH, before.PATH, `${mode}: base env kept`);
    }
  } finally {
    delete process.env[KEY];
  }
});
test('defaultLaunchDeps builds the child env from the pre-load snapshot, not process.env', () => {
  const KEY = 'ROBIN_FIXTURE_LATE_KEY';
  process.env[KEY] = 'set-after-startup';
  try {
    const d = defaultLaunchDeps(null);
    assert.equal(d.env, ORIGINAL_ENV);
    assert.equal(KEY in d.env, false);
  } finally {
    delete process.env[KEY];
  }
});
test('a `--` after a Claude arg passes through literally; a leading one is consumed', async () => {
  const h = harness();
  await runClaude(['--online', '-p', '--', '--offline'], {
    repoRoot: '/r',
    configDir: CFG,
    deps: h.deps,
  });
  assert.deepEqual(h.calls[0].args, ['-p', '--', '--offline']);
  const h2 = harness();
  await runClaude(['--online', '--', '--', 'x'], { repoRoot: '/r', configDir: CFG, deps: h2.deps });
  assert.deepEqual(h2.calls[0].args, ['--', 'x']);
});
test('SIGINT/SIGTERM/SIGHUP are forwarded to the child until it exits', async () => {
  for (const mode of ['--online', '--offline']) {
    const h = harness({}, { holdExit: true });
    const done = runClaude([mode], { repoRoot: '/r', configDir: newCfg(), deps: h.deps });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) h.signals.emit(sig);
    assert.deepEqual(h.kills, ['SIGINT', 'SIGTERM', 'SIGHUP'], mode);
    h.exit(null, 'SIGTERM');
    assert.equal(await done, 1);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'])
      assert.equal(h.signals.listenerCount(sig), 0, `${mode}: ${sig} handler removed`);
  }
});

test('launcher probe checks Anthropic alone: Gemini up, Anthropic down decides offline', async () => {
  const seen: string[] = [];
  const d = defaultLaunchDeps(
    null,
    {},
    {
      lookup: async (h) => {
        seen.push(h);
        if (h === 'api.anthropic.com') throw new Error('down');
        return {};
      },
      fetch: async () => new Response(null, { status: 200 }),
    },
  );
  assert.equal(await decideLaunch({ net: null, probeReachable: d.probeReachable }), 'offline');
  assert.deepEqual(seen, ['api.anthropic.com']);
});

const modelArg = (args: string[]) => args[args.indexOf('--model') + 1];
const run = (h: ReturnType<typeof harness>, a: string[] = []) =>
  runClaude(a, { repoRoot: '/repo', configDir: CFG, deps: h.deps });

test('default big starts on opus', async () => {
  const h = harness({ readModels: () => ({ fast: 'f:1', big: 'b:1', default: 'big' }) });
  await run(h);
  assert.equal(modelArg(h.calls[0].args), 'opus');
});
test('profile without a default field starts on sonnet', async () => {
  const h = harness({ readModels: () => ({ fast: 'f:1', big: 'b:1' }) });
  await run(h);
  assert.equal(modelArg(h.calls[0].args), 'sonnet');
});
test('an explicit --model beats the profile default', async () => {
  const h = harness({ readModels: () => ({ fast: 'f:1', big: 'b:1', default: 'big' }) });
  await run(h, ['--model', 'sonnet']);
  assert.deepEqual(
    h.calls[0].args.filter((a) => a === '--model'),
    ['--model'],
  );
  assert.equal(modelArg(h.calls[0].args), 'sonnet');
  const h2 = harness({ readModels: () => ({ fast: 'f:1', big: 'b:1', default: 'fast' }) });
  await run(h2, ['--model=opus']);
  assert.equal(h2.calls[0].args.includes('sonnet'), false);
  assert.ok(h2.calls[0].args.includes('--model=opus'));
});
test('no wired-limit warning when the big model fits the default limit', async () => {
  const big = () => ({ fast: 'f:1', big: 'b:1', default: 'big' as const });
  const h = harness({ readModels: big, wiredLimitMb: () => 0 });
  await run(h);
  assert.equal(
    h.logs.some((l) => /wired/.test(l)),
    false,
  );
});
test('wired-limit warning on the big model below 50000 MB, not above', async () => {
  const big = () => ({
    fast: 'f:1',
    big: 'b:1',
    default: 'big' as const,
    bigNeedsWiredLimit: true,
  });
  const low = harness({ readModels: big, wiredLimitMb: () => 0 });
  await run(low);
  assert.equal(low.logs.filter((l) => /wired/.test(l) && /57344/.test(l)).length, 1);
  assert.equal(low.calls.length, 1);
  const ok = harness({ readModels: big, wiredLimitMb: () => 57344 });
  await run(ok);
  assert.equal(
    ok.logs.some((l) => /wired/.test(l)),
    false,
  );
  const fast = harness({ wiredLimitMb: () => 0 });
  await run(fast);
  assert.equal(
    fast.logs.some((l) => /wired/.test(l)),
    false,
  );
});
