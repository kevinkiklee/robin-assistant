// PreToolUse hook entry point for the blind secret window and outside-window
// secret-file read/overwrite protection. Runs as its own process per tool call.
// With a window file every failure denies (fail closed), except a bare
// `robin secret abort`, the command that clears an unreadable window.
//
// Local modules load through dynamic import inside the try blocks: a static
// import that failed to load would crash the process with exit 1, which Claude
// Code treats as a non-blocking error and lets the call through. For the same
// reason this file writes its deny JSON itself instead of using io.ts `emit`.

import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { GuardContext } from './guard-policy.ts';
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
    sandboxRecord: string;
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
  let stage: import('./guard-policy.ts').GuardStage = 'input';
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

    stage = 'check';
    const { expandHome, loadProtectedPaths, tryRealpathOrParent } = await import(
      './guard-paths.ts'
    );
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

    // The OS sandbox check only matters to shell calls, and only Claude runs
    // its Bash inside that sandbox; agy and any doubt stay strict.
    let osSandbox: import('./guard-policy.ts').OsSandbox | undefined;
    if (client === 'claude' && (input.tool_name === 'Bash' || input.tool_name === 'run_command')) {
      const { verifiedSecretSandbox } = await import('../install.ts');
      osSandbox =
        verifiedSecretSandbox({
          userData,
          protectedPaths,
          projectDirs: [process.env.CLAUDE_PROJECT_DIR, input.cwd].filter(
            (d): d is string => typeof d === 'string' && d !== '',
          ),
        }) ?? undefined;
    }

    const ctx: GuardContext = { protectedPaths, resolvedTargetPath, osSandbox };

    // Fast exit when no window is open and the call is neither an arm, marker edit, nor protected access.
    if (
      !hasWindow &&
      !policy.isArmCall(input) &&
      !policy.isMarkerEdit(input) &&
      policy.isProtectedAccess(input, protectedPaths, resolvedTargetPath, osSandbox) === null
    ) {
      allowOut(client);
      return;
    }

    stage = 'window';
    const { readWindow, writeArmSession } = await import('../window.ts');
    const now = new Date();
    const decision = policy.decideGuard(input, hasWindow ? readWindow(userData) : null, now, ctx);
    if (decision.decision === 'deny') {
      denyOut(decision.reason, client);
      return;
    }
    if ('recordArm' in decision) {
      stage = 'arm';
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
      policy?.failClosedReason(hasWindow, stage) ??
        'Secret guard failed to load its policy, so this call is blocked.',
      client,
    );
  }
}

// Unconditional: this file only ever runs as the hook. A main-module check that
// misfired would skip enforcement, which is failing open.
await main();
