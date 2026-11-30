import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import {
  DEFAULT_PORT,
  robinHookCommand,
  robinSessionStartHookCommand,
  robinUserPromptSubmitHookCommand,
  SESSION_END_HOOK_TIMEOUT_SECONDS,
} from '../../lib/claude-hooks/install.ts';
import { buildRobinMcpEntry } from '../../lib/mcp-config/write.ts';
import { checkOfflineCwd, OFFLINE_CWD } from '../../lib/network-state.ts';

export { OFFLINE_CWD };
export const OFFLINE_CONFIG_DIR = join(homedir(), '.claude-offline');

// Read from the source tree (tsc does not copy .md into dist).
const briefPath = (repoRoot: string) =>
  join(repoRoot, 'system', 'surfaces', 'cli', 'offline-brief.md');

/**
 * The profile bakes `repoRoot` into its MCP command, hooks and deny list, so it
 * must come from the main checkout: a worktree's path dies with the worktree.
 */
export function worktreeRefusal(repoRoot: string): string | null {
  return repoRoot.split(sep).includes('.worktrees')
    ? `Refusing to install the offline profile from a worktree (${repoRoot}): run it from the main checkout`
    : null;
}

/**
 * The MCP server runs under the installer's Node, and better-sqlite3 is built
 * for Node 24 only. Returns the node path to bake in (undefined = this process's),
 * or an error message.
 */
export function nodeGuard(
  explicitNode: string | undefined,
  nodeVersion: string,
  exists: (p: string) => boolean,
): { nodePath?: string; error?: string } {
  if (explicitNode) {
    return exists(explicitNode)
      ? { nodePath: explicitNode }
      : { error: `--node ${explicitNode} does not exist` };
  }
  if (Number.parseInt(nodeVersion.split('.')[0] ?? '', 10) !== 24) {
    return {
      error: `Refusing to install under Node ${nodeVersion}: the offline MCP server needs Node 24 (better-sqlite3 ABI). Run it through the \`robin\` wrapper, or pass --node <path to a Node 24 binary>`,
    };
  }
  return {};
}

export type OfflineDefault = 'fast' | 'big';

/** Parses a `--default` value; undefined means fast. Returns an error for anything else. */
export function parseOfflineDefault(v: string | undefined): {
  value?: OfflineDefault;
  error?: string;
} {
  if (v === undefined || v === 'fast') return { value: 'fast' };
  if (v === 'big') return { value: 'big' };
  return { error: `--default must be "fast" or "big" (got "${v}")` };
}

/** Writes the slim offline Claude Code profile and the offline MCP config. Idempotent. */
export function installOfflineProfile(opts: {
  configDir: string;
  cwd: string;
  repoRoot: string;
  fast: string;
  big: string;
  /** Model the offline session starts on. Default `fast`. */
  default?: OfflineDefault;
  /** The big model needs the raised GPU wired-memory limit; `rb` warns when it isn't set. */
  bigNeedsWiredLimit?: boolean;
  port?: number;
  /** Test seam for the ownership check. */
  getuid?: () => number;
  /** Node binary for the MCP server; defaults to the one running this install. */
  nodePath?: string;
}): { written: string[] } {
  const port = opts.port ?? DEFAULT_PORT;
  const hook = (command: string, timeout?: number) => [
    { hooks: [{ type: 'command', command, ...(timeout ? { timeout } : {}) }] },
  ];
  // Claude Code permission paths: a single leading `/` is project-relative; absolute needs `//`.
  const secretsGlob = `/${join(opts.repoRoot, 'user-data', 'config', 'secrets')}/**`;
  const settings = {
    // No ANTHROPIC_* here: settings env overrides the inherited env, which would
    // bypass the shim. The launcher supplies them (offlineEnv) per session.
    env: { DISABLE_AUTOUPDATER: '1' },
    hooks: {
      SessionStart: hook(robinSessionStartHookCommand(port)),
      UserPromptSubmit: hook(robinUserPromptSubmitHookCommand(port)),
      SessionEnd: hook(robinHookCommand(port), SESSION_END_HOOK_TIMEOUT_SECONDS),
    },
    permissions: {
      defaultMode: 'bypassPermissions',
      deny: [
        'Bash',
        'Edit',
        'Write',
        'NotebookEdit',
        'WebFetch',
        'WebSearch',
        'Task',
        'Agent',
        // Read rules also cover Grep and Glob; Claude Code warns that Grep(...) /
        // Glob(...) path rules "never match" (seen on 2.1.325), so only Read is listed.
        `Read(${secretsGlob})`,
      ],
    },
    skipDangerousModePermissionPrompt: true,
    alwaysThinkingEnabled: false,
  };
  const brief = readFileSync(briefPath(opts.repoRoot), 'utf8').replace(
    '__KNOWLEDGE_DIR__',
    `${join(opts.repoRoot, 'user-data', 'content', 'knowledge')}/`,
  );
  const cli = join(opts.repoRoot, 'dist', 'surfaces', 'cli', 'index.js');
  const entry = buildRobinMcpEntry({
    command: cli,
    userDataDir: process.env.ROBIN_USER_DATA_DIR ?? join(opts.repoRoot, 'user-data'),
    surface: 'core',
  });
  // Run the server under the Node that ran the installer (the CLI wrapper's Node 24),
  // not the script's `#!/usr/bin/env node`: an interactive shell's newer Node has a
  // different ABI and better-sqlite3 fails to load.
  const mcp = {
    mcpServers: {
      robin: {
        ...entry,
        command: opts.nodePath ?? process.execPath,
        args: [cli, ...entry.args, '--offline'],
      },
    },
  };
  mkdirSync(opts.configDir, { recursive: true });
  // The cwd is in a shared directory. No check-then-act by path: create it (parent must
  // exist), open it without following symlinks, and verify + chmod through the fd.
  try {
    mkdirSync(opts.cwd, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  let fd: number;
  try {
    fd = openSync(opts.cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    throw new Error(`${opts.cwd} must be a real directory (not a symlink); refusing to use it`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory()) throw new Error(`${opts.cwd} must be a real directory`);
    if (st.uid !== (opts.getuid ?? process.getuid)?.()) {
      throw new Error(`${opts.cwd} is not owned by the current user; refusing to use it`);
    }
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  const verdict = checkOfflineCwd(opts.cwd);
  if (!verdict.ok) throw new Error(`offline cwd failed its check: ${verdict.reason}`);
  const files: [string, string][] = [
    [join(opts.configDir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`],
    [join(opts.configDir, 'CLAUDE.md'), brief],
    [
      join(opts.configDir, 'robin-offline.json'),
      `${JSON.stringify(
        {
          fast: opts.fast,
          big: opts.big,
          default: opts.default ?? 'fast',
          ...(opts.bigNeedsWiredLimit ? { bigNeedsWiredLimit: true } : {}),
        },
        null,
        2,
      )}\n`,
    ],
    [join(opts.configDir, 'mcp-offline.json'), `${JSON.stringify(mcp, null, 2)}\n`],
  ];
  for (const [p, c] of files) writeFileSync(p, c);
  return { written: files.map(([p]) => p) };
}
