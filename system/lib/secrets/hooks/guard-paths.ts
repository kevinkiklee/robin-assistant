// Filesystem side of the PreToolUse guard: builds the protected-path set.
// Kept out of `guard.ts` (which runs the hook on import) so it can be tested.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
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
  /** `secret-scripts/` (no longer written; locked so nothing can stage files there). */
  scriptsDir?: string;
  /** `secret-sandbox.json`: drives settings rewrites, so nothing but Robin may read or write it. */
  sandboxRecord?: string;
  /** `scan-terms/` (private-scan's host cache + temp files): no values, so readable; only Robin writes it. */
  scanTermsDir?: string;
}): ProtectedPaths {
  const exact = new Set<string>();
  const dirs = new Set<string>();
  const locked = new Set<string>();
  const lockedReadable = new Set<string>();
  let dynamicDegraded = false;

  if (paths.scriptsDir) {
    addResolved(dirs, paths.scriptsDir);
    addResolved(locked, paths.scriptsDir);
  }
  if (paths.sandboxRecord) {
    addResolved(exact, paths.sandboxRecord);
    addResolved(locked, paths.sandboxRecord);
  }
  if (paths.scanTermsDir) {
    addResolved(locked, paths.scanTermsDir);
    addResolved(lockedReadable, paths.scanTermsDir);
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
    ...(lockedReadable.size ? { lockedReadable } : {}),
    ...(dynamicDegraded ? { dynamicDegraded: true } : {}),
  };
}
