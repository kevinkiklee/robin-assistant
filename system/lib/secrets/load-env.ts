import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LoadEnvResult {
  path: string;
  loaded: number;
  overwritten: number;
  /** Keys taken from `daemon.env`. */
  daemonEnvLoaded: number;
}

export const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

export function unquote(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      const inner = raw.slice(1, -1);
      // Only honor escape sequences inside double quotes (POSIX shell convention)
      return first === '"' ? inner.replace(/\\([nrt"\\$])/g, (_, c) => unescapeEnvChar(c)) : inner;
    }
  }
  return raw;
}

function unescapeEnvChar(ch: string): string {
  switch (ch) {
    case 'n':
      return '\n';
    case 'r':
      return '\r';
    case 't':
      return '\t';
    default:
      return ch;
  }
}

/** Keys a secrets file may never set: the operator-session marker must come from the process launcher. */
const FILE_DENYLIST: ReadonlySet<string> = new Set(['ROBIN_OPERATOR_SESSION']);

function applyFile(path: string, env: NodeJS.ProcessEnv): { loaded: number; overwritten: number } {
  let loaded = 0;
  let overwritten = 0;
  if (!existsSync(path)) return { loaded, overwritten };
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = LINE.exec(line);
    if (!m) continue;
    const key = m[1];
    if (FILE_DENYLIST.has(key)) continue;
    const value = unquote(m[2]);
    if (env[key] !== undefined) {
      overwritten++;
      continue;
    }
    env[key] = value;
    loaded++;
  }
  return { loaded, overwritten };
}

/**
 * Read `<userDataDir>/config/secrets/daemon.env` (the VM's credential file,
 * never exported in a shell), then `.env`, and populate `process.env` for any
 * key not already set. The shell wins over `daemon.env`, which wins over
 * `.env` — the same order the VM daemon sees, since systemd sets `daemon.env`
 * before the daemon reads `.env`. Absent files are no-ops — secrets may also
 * come from launchd, the shell, or 1Password. `path`/`loaded`/`overwritten`
 * describe `.env`; `daemonEnvLoaded` counts keys taken from `daemon.env`.
 *
 * Format: standard KEY=VALUE lines, `#` comments, optional `export `, optional
 * matched single- or double-quote wrapping. Multiline values are not supported.
 */
export function loadEnvFile(
  userDataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): LoadEnvResult {
  const dir = join(userDataDir, 'config', 'secrets');
  const path = join(dir, '.env');
  const daemon = applyFile(join(dir, 'daemon.env'), env);
  const main = applyFile(path, env);
  return { path, ...main, daemonEnvLoaded: daemon.loaded };
}
