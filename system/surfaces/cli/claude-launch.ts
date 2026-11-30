import { type ChildProcess, execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkOfflineCwd,
  isOfflineNetwork,
  type NetworkPolicy,
  OFFLINE_CWD,
} from '../../lib/network-state.ts';
import { startOllamaShim } from '../../lib/ollama-shim.ts';
import { type ProbeOptions, probeReachable } from '../../lib/power-auto/reachability.ts';
import { ORIGINAL_ENV } from './cli-env.ts';

/** Below this wired-memory limit (MB) the big model may spill to CPU. */
export const WIRED_LIMIT_WARN_MB = 50000;

export const OLLAMA_URL = 'http://127.0.0.1:11434';

/** Launch-time probe cap: the policy file can lag a lost network by 30–60 s. */
export const LAUNCH_PROBE_TIMEOUT_MS = 1500;

/**
 * flag, then a policy that already says offline, then a quick reachability
 * probe. An `online` policy is not trusted on its own: right after the network
 * drops (lid opened with no Wi-Fi, or the daemon down) it still says online.
 */
export async function decideLaunch(input: {
  flag?: 'offline' | 'online';
  net: NetworkPolicy | null;
  probeReachable: () => Promise<boolean>;
}): Promise<'online' | 'offline'> {
  if (input.flag) return input.flag;
  if (input.net && isOfflineNetwork(input.net)) return 'offline';
  return (await input.probeReachable()) ? 'online' : 'offline';
}

/**
 * Env for Claude Code against Ollama. MAX_CONTEXT_TOKENS: without it Claude Code
 * assumes a 1M window for unknown models and never compacts; at 32k it compacts
 * on the first prompt (the system prompt alone is ~15.5k), so 65536 (Phase 0).
 */
export function offlineEnv(
  models: { fast: string; big: string },
  baseUrl: string,
): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_AUTH_TOKEN: 'ollama',
    ANTHROPIC_DEFAULT_SONNET_MODEL: models.fast,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: models.fast,
    ANTHROPIC_DEFAULT_OPUS_MODEL: models.big,
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: '65536',
    CLAUDE_CODE_DISABLE_THINKING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

type Child = Pick<ChildProcess, 'on' | 'kill'>;
type SignalSource = {
  on(sig: NodeJS.Signals, fn: () => void): unknown;
  off(sig: NodeJS.Signals, fn: () => void): unknown;
};

export interface LaunchDeps {
  spawn: (
    cmd: string,
    args: string[],
    o: { cwd: string; stdio: 'inherit'; env: NodeJS.ProcessEnv },
  ) => Child;
  /**
   * The child's base env: the CLI's environment from before any secrets file
   * was loaded, so Robin's keys never reach Claude Code.
   */
  env: NodeJS.ProcessEnv;
  /** Where SIGINT/SIGTERM/SIGHUP arrive (process); forwarded to the child. */
  signals: SignalSource;
  net: NetworkPolicy | null;
  probeReachable: () => Promise<boolean>;
  ollamaUp: () => Promise<boolean>;
  /** Is a process with this pid alive? */
  pidAlive: (pid: number) => boolean;
  cwdCheck: (path: string) => { ok: true } | { ok: false; reason: string };
  startShim: (upstream: string) => Promise<{ url: string; close(): Promise<void> }>;
  /** Model tags the installed offline profile was written with. */
  readModels: (configDir: string) => {
    fast: string;
    big: string;
    default?: 'fast' | 'big';
    /** The big model needs the raised GPU wired-memory limit (an ~80B on 64 GB). */
    bigNeedsWiredLimit?: boolean;
  } | null;
  /** Current `iogpu.wired_limit_mb` (0 = macOS default), or null when unreadable. */
  wiredLimitMb: () => number | null;
  log: (msg: string) => void;
}

/** Online Claude Code needs Anthropic alone, so the launch probe ignores other hosts. */
export const LAUNCH_PROBE_HOST = 'api.anthropic.com';

export function defaultLaunchDeps(
  net: NetworkPolicy | null,
  env: NodeJS.ProcessEnv = ORIGINAL_ENV,
  probeSeams: Pick<ProbeOptions, 'lookup' | 'fetch'> = {},
): LaunchDeps {
  return {
    spawn: (c, a, o) => nodeSpawn(c, a, o),
    env,
    signals: process,
    net,
    probeReachable: () =>
      probeReachable({
        timeoutMs: LAUNCH_PROBE_TIMEOUT_MS,
        host: LAUNCH_PROBE_HOST,
        ...probeSeams,
      }),
    ollamaUp: async () => {
      try {
        return (await fetch(`${OLLAMA_URL}/api/version`, { signal: AbortSignal.timeout(2000) })).ok;
      } catch {
        return false;
      }
    },
    pidAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    cwdCheck: checkOfflineCwd,
    startShim: (upstream) => startOllamaShim({ upstream }),
    readModels: (dir) => {
      try {
        const m = JSON.parse(readFileSync(join(dir, 'robin-offline.json'), 'utf8'));
        return typeof m.fast === 'string' && typeof m.big === 'string'
          ? {
              fast: m.fast,
              big: m.big,
              default: m.default === 'big' ? 'big' : 'fast',
              bigNeedsWiredLimit: m.bigNeedsWiredLimit === true,
            }
          : null;
      } catch {
        return null;
      }
    },
    wiredLimitMb: () => {
      try {
        const n = Number.parseInt(
          execFileSync('sysctl', ['-n', 'iogpu.wired_limit_mb'], {
            encoding: 'utf8',
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim(),
          10,
        );
        return Number.isFinite(n) ? n : null;
      } catch {
        return null;
      }
    },
    log: (m) => console.error(m),
  };
}

const FORWARDED: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** Waits for the child, forwarding termination signals to it meanwhile (so Robin outlives it). */
function waitExit(child: Child, signals: SignalSource): Promise<number> {
  const forward = new Map<NodeJS.Signals, () => void>();
  for (const sig of FORWARDED) {
    const fn = () => {
      try {
        child.kill(sig);
      } catch {
        /* already gone */
      }
    };
    forward.set(sig, fn);
    signals.on(sig, fn);
  }
  return new Promise<number>((resolve) => {
    child.on('error', () => resolve(127));
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  }).finally(() => {
    for (const [sig, fn] of forward) signals.off(sig, fn);
  });
}

/** Returns the exit code to forward. */
export async function runClaude(
  args: string[],
  ctx: { repoRoot: string; configDir: string; deps: LaunchDeps },
): Promise<number> {
  const { deps } = ctx;
  let flag: 'offline' | 'online' | undefined;
  const pass: string[] = [];
  let rest = false;
  for (const a of args) {
    if (!rest && a === '--offline') flag = 'offline';
    else if (!rest && a === '--online') flag = 'online';
    else if (!rest && a === '--') {
      // Ends Robin's flags. After a Claude arg it is Claude's own end-of-options
      // marker too, so it passes through literally.
      rest = true;
      if (pass.length > 0) pass.push(a);
    } else pass.push(a);
  }
  const mode = await decideLaunch({ flag, net: deps.net, probeReachable: deps.probeReachable });
  if (mode === 'online') {
    return waitExit(
      deps.spawn('claude', pass, { cwd: ctx.repoRoot, stdio: 'inherit', env: { ...deps.env } }),
      deps.signals,
    );
  }
  if (!(await deps.ollamaUp())) {
    deps.log(
      'Ollama is not running on 127.0.0.1:11434. Start it: launchctl kickstart -k gui/$(id -u)/io.ollama.serve',
    );
    return 1;
  }
  const models = deps.readModels(ctx.configDir);
  if (!models) {
    deps.log(
      'Offline profile not installed. Run: robin offline-profile install --fast <tag> --big <tag>',
    );
    return 1;
  }
  const cwdOk = deps.cwdCheck(OFFLINE_CWD);
  if (!cwdOk.ok) {
    deps.log(`Refusing offline launch: ${cwdOk.reason}. Run: robin offline-profile install`);
    return 1;
  }
  const lock = join(ctx.configDir, 'session.lock');
  try {
    const other = Number.parseInt(readFileSync(lock, 'utf8'), 10);
    if (Number.isInteger(other) && other !== process.pid && deps.pidAlive(other)) {
      deps.log(
        `Warning: another offline Claude session (pid ${other}) is already running (the local model is shared).`,
      );
    }
  } catch {
    /* no lock: nobody else */
  }
  try {
    writeFileSync(lock, String(process.pid));
  } catch {
    /* best effort */
  }
  // A --model the user passed wins over the profile's default.
  let userModel: string | undefined;
  let hasModel = false;
  for (let i = 0; i < pass.length; i++) {
    const a = pass[i] as string;
    if (a === '--model') {
      hasModel = true;
      userModel = pass[i + 1];
    } else if (a.startsWith('--model=')) {
      hasModel = true;
      userModel = a.slice('--model='.length);
    }
  }
  const model = hasModel ? userModel : models.default === 'big' ? 'opus' : 'sonnet';
  if (model === 'opus' && models.bigNeedsWiredLimit) {
    const wired = deps.wiredLimitMb();
    if (wired !== null && wired < WIRED_LIMIT_WARN_MB) {
      deps.log(
        'Warning: starting on the big model with a low GPU wired-memory limit; it may spill to CPU and be slow. Run `sudo sysctl iogpu.wired_limit_mb=57344` (resets on reboot), or start with `rb -- --model sonnet` for the fast model.',
      );
    }
  }
  let shim: { url: string; close(): Promise<void> } | undefined;
  try {
    shim = await deps.startShim(OLLAMA_URL);
    const env: NodeJS.ProcessEnv = {
      ...deps.env,
      ...offlineEnv(models, shim.url),
      CLAUDE_CONFIG_DIR: ctx.configDir,
    };
    return await waitExit(
      deps.spawn(
        'claude',
        [
          ...(hasModel ? [] : ['--model', model as string]),
          '--strict-mcp-config',
          '--mcp-config',
          join(ctx.configDir, 'mcp-offline.json'),
          ...pass,
        ],
        { cwd: OFFLINE_CWD, stdio: 'inherit', env },
      ),
      deps.signals,
    );
  } finally {
    await shim?.close();
    rmSync(lock, { force: true });
  }
}
