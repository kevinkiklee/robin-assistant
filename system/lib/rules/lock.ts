import { randomBytes } from 'node:crypto';
import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';

/**
 * Small sync helpers for the rules files: an exclusive `<file>.lock` (O_EXCL, `wx`) held
 * around a read-modify-write, and an atomic write through a unique tmp name. Robin's CLI
 * and daemon may touch these files at once; neither may lose the other's change.
 */

/** A lock older than this is from a crashed holder and may be broken. */
export const STALE_LOCK_MS = 60_000;
const WAIT_MS = 5_000;
const POLL_MS = 25;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** Create the lock holding `token`; false when it already exists. */
function tryAcquire(lockPath: string, token: string): boolean {
  try {
    const fd = openSync(lockPath, 'wx');
    try {
      writeFileSync(fd, token);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if (errCode(err) === 'EEXIST') return false;
    throw err;
  }
}

/**
 * Break the lock if it is older than STALE_LOCK_MS. It is renamed aside first, so of two
 * waiters only one moves it; if what was moved turns out fresh (someone re-took the lock
 * in between), it is put back with an exclusive link. True = retry the acquire now.
 */
function breakIfStale(lockPath: string, now: number): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (err) {
    return errCode(err) === 'ENOENT'; // released meanwhile: retry; anything else: wait
  }
  if (now - mtimeMs < STALE_LOCK_MS) return false;
  const aside = `${lockPath}.stale.${randomBytes(6).toString('hex')}`;
  try {
    renameSync(lockPath, aside);
  } catch (err) {
    return errCode(err) === 'ENOENT'; // another waiter broke it first
  }
  try {
    if (Date.now() - statSync(aside).mtimeMs < STALE_LOCK_MS) linkSync(aside, lockPath);
  } catch {
    /* restoring is best-effort: a new holder already exists, or it is gone */
  } finally {
    try {
      unlinkSync(aside);
    } catch {
      /* already gone */
    }
  }
  return true;
}

/** Remove the lock only if it still holds our token. */
function release(lockPath: string, token: string): void {
  try {
    if (readFileSync(lockPath, 'utf8') === token) unlinkSync(lockPath);
  } catch {
    /* already gone */
  }
}

/**
 * Run `fn` while holding `<path>.lock`. The lock file holds `<pid>:<random token>`, and
 * only the holder of that token removes it. Waits up to `waitMs`, then throws.
 */
export function withFileLock<T>(path: string, fn: () => T, waitMs: number = WAIT_MS): T {
  const lockPath = `${path}.lock`;
  const token = `${process.pid}:${randomBytes(12).toString('hex')}`;
  const deadline = Date.now() + waitMs;
  while (!tryAcquire(lockPath, token)) {
    if (Date.now() >= deadline) throw new Error(`lock busy: ${lockPath}`);
    if (breakIfStale(lockPath, Date.now())) continue;
    sleepSync(POLL_MS);
  }
  try {
    return fn();
  } finally {
    release(lockPath, token);
  }
}

/** Write `data` to `path` via a pid + random tmp name and rename. */
export function writeFileAtomic(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, data, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* never written */
    }
    throw err;
  }
}
