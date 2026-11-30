import { resolveUserDataDir } from '../../lib/paths.ts';
import { loadEnvFile } from '../../lib/secrets/load-env.ts';

/**
 * The CLI's environment as the shell handed it over, captured when this module
 * is first evaluated (before `loadCliEnv` or any command loads a secrets file).
 * `robin claude` builds Claude Code's env from this, never from `process.env`.
 */
export const ORIGINAL_ENV: Readonly<NodeJS.ProcessEnv> = Object.freeze({ ...process.env });

/**
 * Commands that must not get Robin's secrets in `process.env`: the daemon loads
 * (and logs) its own; `secret` checks the caller's real environment and `exec`
 * must not hand the whole `.env` to its child; `claude` spawns Claude Code.
 */
// quota reads the operator's own CLI logins; Robin's keys would only mislead them.
const NO_CLI_ENV = new Set(['daemon', 'secret', 'claude', 'quota']);

export function loadsCliEnv(cmd: string | undefined): boolean {
  return !NO_CLI_ENV.has(cmd ?? '');
}

/**
 * Load the instance's secrets (`.env`, and the VM's `daemon.env`) once, before
 * any CLI command dispatches, so every command — `robin agent`, `robin
 * biographer`, … — runs through the credential chain rather than the ambient
 * login. Never overrides an already-set key; per-command loads stay harmless.
 * A missing or unresolvable user-data dir never breaks a command (`init`,
 * `--help`).
 */
export function loadCliEnv(
  deps: { resolve?: () => string; load?: (userDataDir: string) => unknown } = {},
): void {
  try {
    const dir = (deps.resolve ?? resolveUserDataDir)();
    (deps.load ?? loadEnvFile)(dir);
  } catch {
    // no instance yet — commands that need one report it themselves
  }
}
