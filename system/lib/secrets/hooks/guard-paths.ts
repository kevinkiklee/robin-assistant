// Filesystem side of the PreToolUse guard: builds the protected-path set.
// Kept out of `guard.ts` (which runs the hook on import) so it can be tested.

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { canonicalPath, type ProtectedPaths } from './guard-policy.ts';

export function tryRealpath(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

/** Resolves `p` via realpath, falling back to `realpath(dirname(p)) + basename(p)` for new files inside symlinked dirs. */
export function tryRealpathOrParent(p: string): string | undefined {
  const direct = tryRealpath(p);
  if (direct) return direct;
  const parent = tryRealpath(dirname(p));
  return parent ? join(parent, basename(p)) : undefined;
}

/** Adds the logical, realpath and canonical (case-folded on darwin) forms of `p`. */
function addResolved(set: Set<string>, p: string): void {
  const abs = resolve(p);
  set.add(abs);
  const real = tryRealpath(abs);
  if (real) set.add(real);
  set.add(canonicalPath(p));
}

export function expandHome(p: string): string {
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
export function loadProtectedPaths(paths: {
  vault: string;
  robinEnv: string;
  daemonEnv: string;
  redactFiles: string;
  deliveries: string;
  /** `secret-scripts/`: read-, overwrite- and write-locked. */
  scriptsDir?: string;
}): ProtectedPaths {
  const exact = new Set<string>();
  const dirs = new Set<string>();
  const locked = new Set<string>();
  let dynamicDegraded = false;

  if (paths.scriptsDir) {
    addResolved(dirs, paths.scriptsDir);
    addResolved(locked, paths.scriptsDir);
  }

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

  return {
    exact,
    dirs,
    ...(locked.size ? { locked } : {}),
    ...(dynamicDegraded ? { dynamicDegraded: true } : {}),
  };
}

/**
 * Hash of a blind-window script for `evaluate_script({ sourcePath })`, or
 * undefined when it can't be trusted. `sourcePath` must realpath to a direct
 * child of `scriptsDir` (0700, ours) that is a regular 0400 file, ours, with
 * one link. The bytes hashed are read once from the fd that was fstat'ed, and
 * the path must still name that inode afterwards.
 *
 * Limit: the chrome-devtools MCP server reads `sourcePath` itself after the
 * guard returns, so a swap in that gap is not visible here. The 0400 files,
 * the 0700 dir and the write lock on `secret-scripts/` narrow it to a
 * same-user process acting outside any guarded tool call.
 */
export function resolveVerifiedScriptHash(
  scriptsDir: string,
  sourcePath: unknown,
  hashText: (s: string) => string,
): string | undefined {
  if (typeof sourcePath !== 'string' || sourcePath.length === 0) return undefined;
  const uid = process.getuid?.();
  const ours = (st: { uid: number }) => uid === undefined || st.uid === uid;
  const realDir = tryRealpath(scriptsDir);
  if (!realDir) return undefined;
  const realFile = tryRealpath(sourcePath);
  if (!realFile || dirname(realFile) !== realDir) return undefined;
  let fd: number | undefined;
  try {
    const dirSt = lstatSync(realDir);
    if (!dirSt.isDirectory() || (dirSt.mode & 0o077) !== 0 || !ours(dirSt)) return undefined;
    fd = openSync(realFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o777) !== 0o400 || st.nlink !== 1 || !ours(st)) {
      return undefined;
    }
    const bytes = readFileSync(fd);
    const now = lstatSync(realFile);
    if (now.ino !== st.ino || now.dev !== st.dev) return undefined;
    return hashText(bytes.toString('utf8'));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
