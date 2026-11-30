// PreToolUse hook entry point for the blind secret window and outside-window
// secret-file read/overwrite protection. Runs as its own process per tool call.
// With a window file every failure denies (fail closed), except a bare
// `robin secret abort`, the command that clears an unreadable window.
//
// Local modules load through dynamic import inside the try blocks: a static
// import that failed to load would crash the process with exit 1, which Claude
// Code treats as a non-blocking error and lets the call through. For the same
// reason this file writes its deny JSON itself instead of using io.ts `emit`.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { GuardContext, ProtectedPaths } from './guard-policy.ts';
import type { HookClient, HookInput } from './io.ts';

export const AGY_PASSTHROUGH_ENV = 'ROBIN_AGY_PRETOOL_PASSTHROUGH';

function denyOut(reason: string, client: HookClient): void {
  const payload =
    client === 'agy'
      ? { decision: 'deny', reason }
      : {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function allowOut(client: HookClient): void {
  if (client === 'agy' && process.env[AGY_PASSTHROUGH_ENV] === 'ask') {
    process.stdout.write(`${JSON.stringify({ decision: 'ask' })}\n`);
  }
}

async function readRawStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function rawClientFallback(raw: string | undefined): HookClient {
  if (typeof raw === 'string' && (raw.includes('"conversationId"') || raw.includes('"toolCall"'))) {
    return 'agy';
  }
  return 'claude';
}

/** The current arm-session record, or undefined when absent or unparseable (both may be overwritten). */
function readExistingArm(path: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function tryRealpath(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

/** Resolves `p` via realpath, falling back to `realpath(dirname(p)) + basename(p)` for new files inside symlinked dirs. */
function tryRealpathOrParent(p: string): string | undefined {
  const direct = tryRealpath(p);
  if (direct) return direct;
  const parent = tryRealpath(dirname(p));
  return parent ? join(parent, basename(p)) : undefined;
}

function addResolved(set: Set<string>, p: string): void {
  const abs = resolve(p);
  set.add(abs);
  const real = tryRealpath(abs);
  if (real) set.add(real);
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Loads static core secret paths + dynamic paths from `redact-files.txt` and
 * `secret-deliveries.json`. Outside a window, corrupt dynamic config sets
 * `dynamicDegraded: true` (keeping static paths + `.env*`/secret/token blocked
 * without wedging unrelated tool calls).
 */
function loadProtectedPaths(paths: {
  vault: string;
  robinEnv: string;
  daemonEnv: string;
  redactFiles: string;
  deliveries: string;
}): ProtectedPaths {
  const exact = new Set<string>();
  const dirs = new Set<string>();
  let dynamicDegraded = false;

  addResolved(exact, paths.vault);
  addResolved(exact, paths.robinEnv);
  addResolved(exact, paths.daemonEnv);
  addResolved(dirs, dirname(paths.vault));

  // redact-files.txt
  try {
    const raw = readFileSync(paths.redactFiles, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const exp = expandHome(t);
      const abs = isAbsolute(exp) ? resolve(exp) : resolve(dirname(paths.redactFiles), exp);
      try {
        const st = statSync(abs);
        if (st.isDirectory()) {
          addResolved(dirs, abs);
          for (const name of readdirSync(abs)) addResolved(exact, join(abs, name));
        } else {
          addResolved(exact, abs);
        }
      } catch {
        addResolved(exact, abs);
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') dynamicDegraded = true;
  }

  // secret-deliveries.json
  try {
    const raw = readFileSync(paths.deliveries, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      dynamicDegraded = true;
    } else {
      for (const list of Object.values(parsed)) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item !== 'object' || item === null) continue;
          const rec = item as { kind?: unknown; path?: unknown };
          if (
            (rec.kind === 'env-local' || rec.kind === 'secret-file') &&
            typeof rec.path === 'string'
          ) {
            addResolved(exact, expandHome(rec.path));
          }
        }
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') dynamicDegraded = true;
  }

  return { exact, dirs, ...(dynamicDegraded ? { dynamicDegraded: true } : {}) };
}

/**
 * Verifies that `sourcePath` resolves (via `realpathSync`, no traversal or
 * symlinks outside) strictly inside `scriptsDir`, then returns its SHA-256.
 */
function resolveVerifiedScriptHash(
  scriptsDir: string,
  sourcePath: unknown,
  hashText: (s: string) => string,
): string | undefined {
  if (typeof sourcePath !== 'string' || sourcePath.length === 0) return undefined;
  const realDir = tryRealpath(scriptsDir);
  if (!realDir) return undefined;
  const realFile = tryRealpath(sourcePath);
  if (!realFile) return undefined;
  if (!realFile.startsWith(`${realDir}/`)) return undefined;
  try {
    const st = statSync(realFile);
    if (!st.isFile()) return undefined;
    return hashText(readFileSync(realFile, 'utf8'));
  } catch {
    return undefined;
  }
}

export async function main(): Promise<void> {
  let raw: string | undefined;
  try {
    raw = await readRawStdin();
  } catch {
    raw = undefined;
  }
  let client: HookClient = rawClientFallback(raw);

  let userData: string;
  let paths: {
    vault: string;
    robinEnv: string;
    daemonEnv: string;
    redactFiles: string;
    deliveries: string;
    window: string;
    scriptsDir: string;
    armSession: string;
  };
  let hasWindow: boolean;
  try {
    const { resolveUserDataDir } = await import('../../paths.ts');
    const { secretsPaths } = await import('../store.ts');
    userData = resolveUserDataDir();
    paths = secretsPaths(userData);
    // statSync throws on EACCES and the like, so only a clean ENOENT reads as absent.
    hasWindow = statSync(paths.window, { throwIfNoEntry: false }) !== undefined;
  } catch {
    denyOut(
      'Secret guard could not check for an open secret window, so this call is blocked.',
      client,
    );
    return;
  }

  let policy: typeof import('./guard-policy.ts') | undefined;
  let input: HookInput | undefined;
  try {
    const io = await import('./io.ts');
    client = io.detectRawClient(raw);
    policy = await import('./guard-policy.ts');
    try {
      input = raw === undefined ? undefined : io.parseHookInput(raw);
    } catch {
      input = undefined;
    }
    if (input !== undefined) {
      client = input.client ?? client;
    }

    if (input === undefined) {
      if (!hasWindow) {
        allowOut(client);
        return;
      }
      throw new Error('unreadable hook input');
    }

    const protectedPaths = loadProtectedPaths(paths);
    const rawTarget =
      policy.targetPathOf(input) ??
      (input.tool_name === 'Grep' || input.tool_name === 'grep_search' ? input.cwd : undefined);
    const resolvedTargetPath = rawTarget
      ? tryRealpathOrParent(
          isAbsolute(expandHome(rawTarget))
            ? expandHome(rawTarget)
            : input.cwd
              ? resolve(input.cwd, expandHome(rawTarget))
              : resolve(expandHome(rawTarget)),
        )
      : undefined;

    const ctx: GuardContext = { protectedPaths, resolvedTargetPath };
    if (
      hasWindow &&
      input.client === 'agy' &&
      policy.devtoolsToolName(input.tool_name) === 'evaluate_script' &&
      typeof input.tool_input.sourcePath === 'string'
    ) {
      const { hashText } = await import('../clipboard.ts');
      ctx.verifiedScriptHash = resolveVerifiedScriptHash(
        paths.scriptsDir,
        input.tool_input.sourcePath,
        hashText,
      );
    }

    // Fast exit when no window is open and the call is neither an arm, marker edit, nor protected access.
    if (
      !hasWindow &&
      !policy.isArmCall(input) &&
      !policy.isMarkerEdit(input) &&
      policy.isProtectedAccess(input, protectedPaths, resolvedTargetPath) === null
    ) {
      allowOut(client);
      return;
    }

    const { readWindow, writeArmSession } = await import('../window.ts');
    const now = new Date();
    const decision = policy.decideGuard(input, hasWindow ? readWindow(userData) : null, now, ctx);
    if (decision.decision === 'deny') {
      denyOut(decision.reason, client);
      return;
    }
    if ('recordArm' in decision) {
      const record = {
        sessionId: input.session_id,
        tabId: decision.recordArm.tabId,
        at: now.toISOString(),
      };
      // Exclusive create first, so two sessions arming at once can't both
      // write blind; only an existing record gets the fresh/owner check.
      try {
        writeArmSession(userData, record, { exclusive: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        if (policy.armBlocked(readExistingArm(paths.armSession), input.session_id, now)) {
          denyOut(policy.ARM_BUSY_REASON, client);
          return;
        }
        writeArmSession(userData, record);
      }
    }
    allowOut(client);
  } catch {
    if (hasWindow && input !== undefined && policy?.isBareAbortCall(input)) {
      allowOut(client);
      return;
    }
    denyOut(
      hasWindow
        ? "Secret guard can't read the secret window, so this call is blocked. Run `robin secret abort` (as a bare command) to clear it."
        : 'Secret guard could not record the arming session, so `robin secret arm` is blocked.',
      client,
    );
  }
}

// Unconditional: this file only ever runs as the hook. A main-module check that
// misfired would skip enforcement, which is failing open.
await main();
