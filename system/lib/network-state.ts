import { lstatSync } from 'node:fs';
import type { Policies } from '../kernel/config/schema.ts';

export type NetworkPolicy = Policies['network'];

/** Fixed working directory for offline Claude Code sessions (outside the repo, shared path). */
export const OFFLINE_CWD = '/Users/Shared/robin-offline';

/** True when the network policy says there is no usable internet: offline mode, or an auto `unreachable` rule. */
export function isOfflineNetwork(net: NetworkPolicy): boolean {
  return net.mode === 'offline' || (net.reason?.split('+').includes('unreachable') ?? false);
}

/**
 * The offline cwd sits in a shared directory, so trust it only when it is a real
 * directory (not a symlink), owned by this user and not group/world writable.
 */
export function checkOfflineCwd(
  path: string = OFFLINE_CWD,
): { ok: true } | { ok: false; reason: string } {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return { ok: false, reason: `${path} does not exist` };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: `${path} is a symlink` };
  if (!st.isDirectory()) return { ok: false, reason: `${path} is not a directory` };
  if (typeof process.getuid === 'function' && st.uid !== process.getuid())
    return { ok: false, reason: `${path} is not owned by the current user` };
  if ((st.mode & 0o022) !== 0)
    return { ok: false, reason: `${path} is group- or world-writable (run: chmod 700 ${path})` };
  return { ok: true };
}
