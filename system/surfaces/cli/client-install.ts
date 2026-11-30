import { homedir } from 'node:os';
import {
  installAgyLifecycleHooks,
  installAgyMcp,
  resolveClients,
  uninstallAgyLifecycleHooks,
} from '../../lib/agy-plugin/install.ts';
import {
  installSessionEndHook,
  installSessionStartHook,
  installUserPromptSubmitHook,
  uninstallSessionEndHook,
  uninstallSessionStartHook,
  uninstallUserPromptSubmitHook,
} from '../../lib/claude-hooks/install.ts';
import {
  buildClaudeMcpEntry,
  buildRobinMcpEntry,
  upsertUserScopeMcp,
} from '../../lib/mcp-config/write.ts';

/**
 * Parse `--client <val>` or `--client=<val>` from CLI args. Returns `undefined`
 * when omitted; throws on a missing or empty value.
 */
export function parseClientFlag(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--client=')) {
      const val = a.slice('--client='.length);
      if (!val) throw new Error('--client requires a value (claude, agy, all)');
      return val;
    }
    if (a === '--client') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--client requires a value (claude, agy, all)');
      }
      return next;
    }
  }
  return undefined;
}

function validatePort(raw: string | undefined): number {
  const port = Number(raw);
  if (!raw || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('--port requires an integer between 1 and 65535');
  }
  return port;
}

/**
 * Parse `--port <N>` or `--port=<N>` from CLI args. Returns `undefined` when
 * omitted; throws on a missing, non-integer, or out-of-range value.
 */
export function parsePortFlag(args: string[]): number | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--port=')) {
      return validatePort(a.slice('--port='.length));
    }
    if (a === '--port') {
      return validatePort(args[i + 1]);
    }
  }
  return undefined;
}

/**
 * Register Robin MCP servers (`robin` + `robin-extension`) for Claude Code
 * (`~/.claude.json`), Antigravity (`~/.gemini/config/plugins/robin/mcp_config.json`),
 * or both based on `--client`.
 */
export function runMcpInstall(
  args: string[],
  opts?: {
    home?: string;
    command?: string;
    userDataDir?: string;
    nodeBin?: string;
    log?: (s: string) => void;
  },
): void {
  const home = opts?.home ?? homedir();
  const log = opts?.log ?? console.log;
  const clients = resolveClients(parseClientFlag(args), home);

  if (clients.claude) {
    // Install both surfaces so Claude sees mcp__robin__* (memory ops) and
    // mcp__robin-extension__* (integration ops + user-extension actions).
    // Without the extension entry, jobs like daily-brief can't reach gmail,
    // calendar, linear, chrome, or finance integration data.
    const entryOpts = {
      ...(opts?.command ? { command: opts.command } : {}),
      ...(opts?.userDataDir ? { userDataDir: opts.userDataDir } : {}),
    };
    const coreResult = upsertUserScopeMcp(buildRobinMcpEntry({ ...entryOpts, surface: 'core' }), {
      home,
      name: 'robin',
    });
    const extResult = upsertUserScopeMcp(
      buildClaudeMcpEntry({ ...entryOpts, surface: 'extension' }),
      { home, name: 'robin-extension' },
    );
    log(
      `${coreResult.replaced ? 'Replaced' : 'Added'} robin MCP entry; ${extResult.replaced ? 'replaced' : 'added'} robin-extension entry in ${coreResult.path}`,
    );
  }

  if (clients.agy) {
    const ar = installAgyMcp({
      home,
      command: opts?.command,
      userDataDir: opts?.userDataDir,
      nodeBin: opts?.nodeBin,
    });
    log(
      `${ar.replaced ? 'Replaced' : 'Added'} agy core + extension (robin_core, robin_extension) MCP entries in ${ar.path}`,
    );
  }
}

/**
 * Dispatch `robin hooks install|uninstall [--port=N] [--client claude|agy|all]`.
 * Returns process exit code.
 */
export function runHooksCommand(
  args: string[],
  opts?: { home?: string; log?: (s: string) => void; err?: (s: string) => void },
): number {
  const sub = args[0];
  const home = opts?.home ?? homedir();
  const log = opts?.log ?? console.log;
  const err = opts?.err ?? console.error;

  if (sub !== 'install' && sub !== 'uninstall') {
    err(`Unknown hooks subcommand: ${sub}`);
    return 2;
  }

  const clients = resolveClients(parseClientFlag(args.slice(1)), home);

  if (sub === 'install') {
    const port = parsePortFlag(args.slice(1));
    if (clients.claude) {
      const hookOpts = { home, ...(port !== undefined ? { port } : {}) };
      const end = installSessionEndHook(hookOpts);
      const start = installSessionStartHook(hookOpts);
      const ups = installUserPromptSubmitHook(hookOpts);
      log(
        `${end.replaced ? 'Updated' : 'Installed'} SessionEnd, ${start.replaced ? 'updated' : 'installed'} SessionStart, ${ups.replaced ? 'updated' : 'installed'} UserPromptSubmit hooks in ${end.path}`,
      );
    }
    if (clients.agy) {
      const ar = installAgyLifecycleHooks({
        home,
        ...(port !== undefined ? { port } : {}),
      });
      log(
        `${ar.replaced ? 'Updated' : 'Installed'} agy lifecycle hooks (SessionStart, PreInvocation, Stop) in ${ar.path}`,
      );
    }
    return 0;
  }

  let exitCode = 0;
  if (clients.claude) {
    const end = uninstallSessionEndHook({ home });
    const start = uninstallSessionStartHook({ home });
    const ups = uninstallUserPromptSubmitHook({ home });
    const removed = [
      end.replaced ? `SessionEnd hook from ${end.path}` : null,
      start.replaced ? `SessionStart hook from ${start.path}` : null,
      ups.replaced ? `UserPromptSubmit hook from ${ups.path}` : null,
    ].filter(Boolean);
    log(removed.length ? `Removed ${removed.join(', ')}` : 'No Robin hook found');
  }
  if (clients.agy) {
    const ar = uninstallAgyLifecycleHooks({ home });
    if (ar.unreadable) {
      err(`agy hooks: ${ar.path} unreadable; nothing removed`);
      exitCode = 1;
    } else if (ar.replaced) {
      log(`Removed agy lifecycle hooks from ${ar.path}`);
    } else {
      log('No agy Robin lifecycle hook found');
    }
  }
  return exitCode;
}
