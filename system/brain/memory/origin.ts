/**
 * Where a memory write came from. `local` is the operator's own session or
 * CLI; `agent` is an autonomous agent run; `remote` is the OAuth MCP surface.
 * Only `local` may promote an operator-held belief candidate.
 */
export type WriteOrigin = 'local' | 'agent' | 'remote';

/** Explicit origin wins; else `agent` when `ROBIN_AGENT_RUN=1`; else `local`. */
export function resolveOrigin(
  explicit?: WriteOrigin,
  env: NodeJS.ProcessEnv = process.env,
): WriteOrigin {
  if (explicit) return explicit;
  return env.ROBIN_AGENT_RUN === '1' ? 'agent' : 'local';
}

/**
 * Origin of a CLI command, fail closed. An agent with a shell tool can run `robin`
 * in an untagged subprocess, so the env flag alone is not enough: `local` needs
 * both stdin and stdout to be an interactive terminal. Anything else is `agent`.
 *
 * The TTY check is a hint and defence in depth, not a trust boundary: a process
 * with a shell can allocate a pseudo-terminal. The boundary for shell-capable
 * agents is the OS sandbox that confines their writes.
 */
export function resolveCliOrigin(
  io: { env?: NodeJS.ProcessEnv; stdinIsTTY?: boolean; stdoutIsTTY?: boolean } = {},
): WriteOrigin {
  const env = io.env ?? process.env;
  if (env.ROBIN_AGENT_RUN === '1') return 'agent';
  const stdinIsTTY = 'stdinIsTTY' in io ? io.stdinIsTTY : process.stdin.isTTY;
  const stdoutIsTTY = 'stdoutIsTTY' in io ? io.stdoutIsTTY : process.stdout.isTTY;
  return stdinIsTTY === true && stdoutIsTTY === true ? 'local' : 'agent';
}
