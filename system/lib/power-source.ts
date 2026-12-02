import { execFileSync } from 'node:child_process';

const DEFAULT_CACHE_MS = 60_000;
const PMSET_TIMEOUT_MS = 2000;

export interface PowerSourceOptions {
  /** Cache TTL in ms (default 60_000; 0 disables cache). */
  cacheMs?: number;
  /** Optional `pmset -g batt` output provider for testing. */
  probe?: () => string;
  /** Platform override for testing (default: `process.platform`, or `'darwin'` when `probe` is given). */
  platform?: string;
  /** Clock override in ms for testing cache expiry (default: `Date.now()`). */
  now?: number;
}

interface BatteryCacheEntry {
  value: boolean;
  at: number;
  probe: (() => string) | undefined;
  platform: string;
}

let cached: BatteryCacheEntry | null = null;

function defaultProbe(): string {
  return execFileSync('pmset', ['-g', 'batt'], {
    encoding: 'utf8',
    timeout: PMSET_TIMEOUT_MS,
  });
}

/**
 * Check whether this Mac is currently running on battery power (`pmset -g batt`).
 * Cached for `cacheMs` (default 60 s). Returns `false` off macOS or on probe error.
 */
export function isOnBattery(opts?: PowerSourceOptions): boolean {
  const plat = opts?.platform ?? (opts?.probe ? 'darwin' : process.platform);
  if (plat !== 'darwin') return false;

  const cacheMs = opts?.cacheMs ?? DEFAULT_CACHE_MS;
  const now = opts?.now ?? Date.now();
  const probeFn = opts?.probe;

  if (
    cacheMs > 0 &&
    cached !== null &&
    cached.probe === probeFn &&
    cached.platform === plat &&
    now - cached.at < cacheMs
  ) {
    return cached.value;
  }

  let onBattery = false;
  try {
    const out = (probeFn ?? defaultProbe)();
    onBattery = /Battery Power/i.test(out);
  } catch {
    return false;
  }

  if (cacheMs > 0) {
    cached = { value: onBattery, at: now, probe: probeFn, platform: plat };
  }
  return onBattery;
}
