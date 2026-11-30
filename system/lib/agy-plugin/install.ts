// Global Antigravity (`agy`) plugin installer under `~/.gemini/config/plugins/robin`.
// Manages plugin.json, mcp_config.json, and hooks.json (`robin-lifecycle` and
// `robin-secrets`) atomically without disturbing Claude Code configs or sibling
// sections in hooks.json.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_PORT } from '../claude-hooks/install.ts';
import { buildRobinMcpEntry, resolveRunnableCommand } from '../mcp-config/write.ts';
import { resolveUserDataDir } from '../paths.ts';
import {
  DIST_MISSING_MESSAGE,
  defaultDistRoot,
  GUARD_FASTPATH_PATTERNS,
  HOOK_TIMEOUT_SECONDS,
  type SecretHookPaths,
} from '../secrets/install.ts';
import { secretsPaths } from '../secrets/store.ts';

export type ClientTarget = 'claude' | 'agy' | 'all';
export type AgyPassthroughMode = 'empty' | 'ask';

export const AGY_PLUGIN_NAME = 'robin';
export const AGY_MCP_CORE_KEY = 'core';
export const AGY_MCP_EXTENSION_KEY = 'extension';
export const AGY_MCP_CORE_SERVER = `${AGY_PLUGIN_NAME}_${AGY_MCP_CORE_KEY}`;
export const AGY_MCP_EXTENSION_SERVER = `${AGY_PLUGIN_NAME}_${AGY_MCP_EXTENSION_KEY}`;
export const AGY_DEFAULT_SECRET_PRETOOL_MATCHER = '*';
export const AGY_NARROW_SECRET_PRETOOL_MATCHER =
  'run_command|write_file|edit_file|.*chrome-devtools.*|.*claude-in-chrome.*|call_mcp_tool';

const INTERNAL_SDK_GUARD = '[ -z "$ROBIN_INTERNAL_SDK" ] || exit 0; ';
const HOOK_MAX_TIME_SECONDS = 5;

interface AgyMcpEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

interface AgyMcpConfigShape {
  mcpServers?: Record<string, unknown>;
  [k: string]: unknown;
}

interface AgyHooksFileShape {
  'robin-lifecycle'?: Record<string, unknown>;
  'robin-secrets'?: Record<string, unknown>;
  [k: string]: unknown;
}

/** Resolve which CLI client integrations (`claude`, `agy`) an installer should target. */
export function resolveClients(
  flag?: string,
  home: string = homedir(),
): { claude: boolean; agy: boolean } {
  if (flag === undefined) {
    return { claude: true, agy: existsSync(join(home, '.gemini')) };
  }
  switch (flag) {
    case 'claude':
      return { claude: true, agy: false };
    case 'agy':
      return { claude: false, agy: true };
    case 'all':
      return { claude: true, agy: true };
    default:
      throw new Error(`Invalid client target: ${JSON.stringify(flag)} (expected claude, agy, all)`);
  }
}

/** Root directory of Robin's global `agy` plugin (`~/.gemini/config/plugins/robin`). */
export function agyPluginDir(home: string = homedir()): string {
  return join(home, '.gemini', 'config', 'plugins', AGY_PLUGIN_NAME);
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

function ensurePluginManifest(dir: string): void {
  const manifestPath = join(dir, 'plugin.json');
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown };
      if (parsed && typeof parsed === 'object' && parsed.name === AGY_PLUGIN_NAME) return;
    } catch {
      // Rewrite corrupt/incomplete manifest.
    }
  }
  writeJsonAtomic(manifestPath, { name: AGY_PLUGIN_NAME });
}

function readJsonObject<T extends Record<string, unknown>>(path: string): T {
  if (!existsSync(path)) return {} as T;
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${path}`);
  }
  return parsed as T;
}

/** Paths go inside single quotes; refuse anything that could break out or expand. */
function quote(label: string, value: string): string {
  if (/['\n\r$]/.test(value)) {
    throw new Error(`secret hooks: ${label} contains a quote, newline or $: refusing to install`);
  }
  return `'${value}'`;
}

function hookInvocation(p: SecretHookPaths, script: string): string {
  const userData = quote('userData', p.userData);
  const nodeBin = quote('nodeBin', p.nodeBin);
  const target = quote('distRoot', `${p.distRoot}/lib/secrets/hooks/${script}`);
  return `ROBIN_USER_DATA_DIR=${userData} ${nodeBin} ${target}`;
}

/**
 * Install or update `mcp_config.json` (and `plugin.json`) inside the global `agy`
 * Robin plugin with both `core` (`robin_core`) and `extension` (`robin_extension`)
 * stdio MCP servers. Cleans up legacy `robin` / `robin-extension` keys on upgrade.
 */
export function installAgyMcp(opts?: {
  home?: string;
  command?: string;
  userDataDir?: string;
  nodeBin?: string;
}): { path: string; replaced: boolean } {
  const distCliPath = resolveRunnableCommand(opts?.command ?? process.argv[1] ?? '');
  const nodeBin = opts?.nodeBin ?? process.execPath;
  const userDataDir = opts?.userDataDir ?? resolveUserDataDir();

  const toAgyEntry = (surface: 'core' | 'extension'): AgyMcpEntry => {
    const base = buildRobinMcpEntry({ command: distCliPath, userDataDir, surface });
    return {
      command: nodeBin,
      args: [base.command, ...base.args],
      ...(base.env ? { env: base.env } : {}),
    };
  };

  const coreEntry = toAgyEntry('core');
  const extensionEntry = toAgyEntry('extension');

  const dir = agyPluginDir(opts?.home);
  const path = join(dir, 'mcp_config.json');

  let config: AgyMcpConfigShape = {};
  if (existsSync(path)) {
    try {
      config = readJsonObject<AgyMcpConfigShape>(path);
    } catch {
      config = {};
    }
  }
  if (!config.mcpServers || typeof config.mcpServers !== 'object') {
    config.mcpServers = {};
  }

  const replaced =
    AGY_MCP_CORE_KEY in config.mcpServers ||
    AGY_MCP_EXTENSION_KEY in config.mcpServers ||
    'robin' in config.mcpServers ||
    'robin-extension' in config.mcpServers;
  delete config.mcpServers.robin;
  delete config.mcpServers['robin-extension'];
  config.mcpServers[AGY_MCP_CORE_KEY] = coreEntry;
  config.mcpServers[AGY_MCP_EXTENSION_KEY] = extensionEntry;

  ensurePluginManifest(dir);
  writeJsonAtomic(path, config);
  return { path, replaced };
}

function lifecycleCurlCommand(port: number, route: string): string {
  return `${INTERNAL_SDK_GUARD}curl -s --max-time ${HOOK_MAX_TIME_SECONDS} -X POST http://127.0.0.1:${port}/hooks/agy/${route} -H 'Content-Type: application/json' --data-binary @- || true`;
}

/**
 * Install or update the `"robin-lifecycle"` section in `hooks.json` with flat arrays
 * for `SessionStart`, `PreInvocation`, and `Stop`, preserving `"robin-secrets"`.
 */
export function installAgyLifecycleHooks(opts?: { home?: string; port?: number }): {
  path: string;
  replaced: boolean;
} {
  const dir = agyPluginDir(opts?.home);
  const path = join(dir, 'hooks.json');
  const port = opts?.port ?? DEFAULT_PORT;
  const hooks = readJsonObject<AgyHooksFileShape>(path);
  const replaced = 'robin-lifecycle' in hooks;

  hooks['robin-lifecycle'] = {
    SessionStart: [{ type: 'command', command: lifecycleCurlCommand(port, 'session_start') }],
    PreInvocation: [{ type: 'command', command: lifecycleCurlCommand(port, 'pre_invocation') }],
    Stop: [{ type: 'command', command: lifecycleCurlCommand(port, 'stop') }],
  };

  ensurePluginManifest(dir);
  writeJsonAtomic(path, hooks);
  return { path, replaced };
}

function uninstallHooksSection(
  sectionKey: 'robin-lifecycle' | 'robin-secrets',
  home?: string,
): { path: string; replaced: boolean; unreadable?: boolean } {
  const path = join(agyPluginDir(home), 'hooks.json');
  if (!existsSync(path)) return { path, replaced: false };

  let hooks: AgyHooksFileShape;
  try {
    hooks = readJsonObject<AgyHooksFileShape>(path);
  } catch {
    return { path, replaced: false, unreadable: true };
  }

  if (!(sectionKey in hooks)) return { path, replaced: false };
  delete hooks[sectionKey];
  writeJsonAtomic(path, hooks);
  return { path, replaced: true };
}

/** Remove `"robin-lifecycle"` from `hooks.json`, preserving sibling sections. */
export function uninstallAgyLifecycleHooks(opts?: { home?: string }): {
  path: string;
  replaced: boolean;
  unreadable?: boolean;
} {
  return uninstallHooksSection('robin-lifecycle', opts?.home);
}

/**
 * Build the `agy` `PreToolUse` shell wrapper for `guard.js`.
 * Skips internal SDK runs, fast-paths when no secret window is open and stdin does
 * not mention arming or `[REDACTED-SECRET]`, and fails closed by printing a JSON
 * `"deny"` decision and exiting `0` if Node fails.
 */
export function agySecretGuardCommand(
  p: SecretHookPaths,
  opts?: { passthrough?: AgyPassthroughMode },
): string {
  const windowPath = secretsPaths(p.userData).window;
  const window = quote('userData', windowPath);
  const runtime = quote('userData', dirname(windowPath));
  const passthrough = opts?.passthrough ?? 'empty';
  const envPrefix = passthrough === 'ask' ? 'ROBIN_AGY_PRETOOL_PASSTHROUGH=ask ' : '';
  const run = `${envPrefix}${hookInvocation(p, 'guard.js')}`;
  const fastPathExit =
    passthrough === 'ask' ? `printf '%s\\n' '{"decision":"ask"}'; exit 0` : 'exit 0';

  return (
    `[ -z "$ROBIN_INTERNAL_SDK" ] || { ${fastPathExit}; }; ` +
    `in=$(cat; printf x); in=\${in%x}; ` +
    `[ -e ${window} ] || [ ! -x ${runtime} ] || ` +
    `case "$in" in ${GUARD_FASTPATH_PATTERNS}) ;; *) ${fastPathExit};; esac; ` +
    `printf '%s' "$in" | ${run} ` +
    `|| { printf '%s\\n' '{"decision":"deny","reason":"secret guard failed; blocking while a secret window may be open"}'; exit 0; }`
  );
}

/**
 * Build the `agy` `PostToolUse` shell command for `post-tool.js`.
 * Excludes internal daemon runs (`ROBIN_INTERNAL_SDK`) and falls back to `{}` on failure.
 */
export function agySecretPostToolCommand(p: SecretHookPaths): string {
  const run = hookInvocation(p, 'post-tool.js');
  return `[ -z "$ROBIN_INTERNAL_SDK" ] || { printf '%s\\n' '{}'; exit 0; }; ${run} || { printf '%s\\n' '{}'; exit 0; }`;
}

/**
 * Install or update `"robin-secrets"` in `hooks.json` with grouped `PreToolUse` and
 * `PostToolUse` handlers, preserving `"robin-lifecycle"`. Skips without writing if
 * compiled `guard.js` or `post-tool.js` are missing.
 */
export function installAgySecretHooks(
  opts?: Partial<SecretHookPaths> & {
    home?: string;
    matcher?: string;
    passthrough?: AgyPassthroughMode;
  },
): { path: string; replaced: boolean; skipped?: 'dist-missing'; message?: string } {
  const p: SecretHookPaths = {
    nodeBin: opts?.nodeBin ?? process.execPath,
    distRoot: opts?.distRoot ?? defaultDistRoot(),
    userData: opts?.userData ?? resolveUserDataDir(),
  };

  // Validate and build both commands before checking dist or touching disk.
  const guardCommand = agySecretGuardCommand(p, { passthrough: opts?.passthrough });
  const postToolCommand = agySecretPostToolCommand(p);

  const dir = agyPluginDir(opts?.home);
  const path = join(dir, 'hooks.json');

  for (const script of ['guard.js', 'post-tool.js']) {
    if (!existsSync(join(p.distRoot, 'lib', 'secrets', 'hooks', script))) {
      return { path, replaced: false, skipped: 'dist-missing', message: DIST_MISSING_MESSAGE };
    }
  }

  const hooks = readJsonObject<AgyHooksFileShape>(path);
  const replaced = 'robin-secrets' in hooks;

  hooks['robin-secrets'] = {
    PreToolUse: [
      {
        matcher: opts?.matcher ?? AGY_DEFAULT_SECRET_PRETOOL_MATCHER,
        hooks: [{ type: 'command', command: guardCommand, timeout: HOOK_TIMEOUT_SECONDS }],
      },
    ],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [{ type: 'command', command: postToolCommand, timeout: HOOK_TIMEOUT_SECONDS }],
      },
    ],
  };

  ensurePluginManifest(dir);
  writeJsonAtomic(path, hooks);
  return { path, replaced };
}

/** Remove `"robin-secrets"` from `hooks.json`, preserving sibling sections. */
export function uninstallAgySecretHooks(opts?: { home?: string }): {
  path: string;
  replaced: boolean;
  unreadable?: boolean;
} {
  return uninstallHooksSection('robin-secrets', opts?.home);
}
