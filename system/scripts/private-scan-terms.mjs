// Deployment hostnames for private-scan, and the non-secret cache of them.
//
// The scan reads the operator's secrets `.env` for its URL hosts (hosts only,
// never values). Inside Claude Code's OS sandbox that file is read-denied, so
// code that runs outside the sandbox (the daemon at startup, `robin secret
// set|mint|deliver|install|restart|import`) writes just the derived hosts to
// `state/runtime/scan-terms/private-scan-terms.json`, and the scan falls back
// to it.
// Plain JS with no deps: the git hooks run it under any Node, and the TS side
// loads it at runtime (lib/secrets/scan-terms.ts), so there is one copy of
// the derivation.

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const SCAN_TERMS_VERSION = 1;

/** The fix the scan prints when it has neither the `.env` nor the cache. */
export const SCAN_TERMS_FIX =
  'run `robin secret restart` (outside the sandbox it rewrites the cache)';

// Only subdomain hosts count (a bare apex like a public product domain is fine
// to mention), minus loopback and well-known provider APIs.
const PUBLIC_HOST_SUFFIXES = [
  'anthropic.com',
  'openai.com',
  'googleapis.com',
  'google.com',
  'github.com',
  'githubusercontent.com',
  'discord.com',
  'vercel.com',
  'cloudflare.com',
  'amazonaws.com',
  'example.com',
];

/** `<ud>/config/secrets/.env`. */
export function secretsEnvPath(ud) {
  return join(ud, 'config', 'secrets', '.env');
}

/**
 * `<ud>/state/runtime/scan-terms/private-scan-terms.json` (mirrored by
 * secretsPaths().scanTerms). Its own dir holds the temp files too, so one
 * sandbox denyWrite covers both.
 */
export function scanTermsCachePath(ud) {
  return join(ud, 'state', 'runtime', 'scan-terms', 'private-scan-terms.json');
}

/** Hosts of the `KEY=https://…` lines in an env file's text. Never returns a value. */
export function hostsFromEnvText(text) {
  const hosts = [];
  for (const line of text.split('\n')) {
    const m = /^\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*["']?(https?:\/\/[^\s"']+)/.exec(line);
    if (!m) continue;
    let host;
    try {
      host = new URL(m[1]).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (host === 'localhost' || /^[\d.]+$/.test(host) || host.includes(':')) continue;
    if (host.split('.').length < 3) continue;
    if (PUBLIC_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) continue;
    hosts.push(host);
  }
  return [...new Set(hosts)];
}

/**
 * Hosts from the secrets `.env`; `[]` when it doesn't exist. Any other read
 * error (EPERM under the sandbox, EACCES) is thrown for the caller to judge.
 */
export function readEnvHosts(ud) {
  let text;
  try {
    text = readFileSync(secretsEnvPath(ud), 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return [];
    throw e;
  }
  return hostsFromEnvText(text);
}

/** True when `p` exists and `lstat` says it is a real directory (not a symlink to one). */
function isRealDir(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The cached hosts, or null when the cache is missing, unreadable, not a
 * cache, or not a regular file in a real directory (a symlink anywhere at the
 * last two steps could point the scan at a list someone else wrote).
 */
export function readScanTermsCache(ud) {
  const path = scanTermsCachePath(ud);
  if (!isRealDir(dirname(path))) return null;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return null;
    const parsed = JSON.parse(readFileSync(fd, 'utf8'));
    if (
      parsed?.version !== SCAN_TERMS_VERSION ||
      !Array.isArray(parsed.hosts) ||
      !parsed.hosts.every((h) => typeof h === 'string')
    ) {
      return null;
    }
    return parsed.hosts;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Rewrites the cache from the secrets `.env` (atomic rename). Throws when the
 * `.env` exists but can't be read, so a sandboxed caller never replaces a good
 * cache with an empty one.
 *
 * The writer runs unsandboxed, so it never follows a link a sandboxed command
 * could have planted: the cache dir must be a real directory (created here if
 * absent), the temp file is created exclusively with O_NOFOLLOW under a random
 * name inside it (the sandbox denies writes to that dir), and the rename only
 * replaces a regular file.
 */
export function writeScanTermsCache(ud) {
  const hosts = readEnvHosts(ud);
  const path = scanTermsCachePath(ud);
  const dir = dirname(path);
  mkdirSync(dirname(dir), { recursive: true });
  try {
    mkdirSync(dir, { mode: 0o755 });
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
  }
  if (!isRealDir(dir)) throw new Error(`${dir} is not a directory (a symlink?); refusing to write`);
  const tmp = join(dir, `.private-scan-terms.json.tmp-${randomBytes(12).toString('hex')}`);
  const body = `${JSON.stringify({ version: SCAN_TERMS_VERSION, updatedAt: new Date().toISOString(), hosts }, null, 2)}\n`;
  const fd = openSync(
    tmp,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o644,
  );
  try {
    try {
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
    let dest;
    try {
      dest = lstatSync(path);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }
    if (dest && !dest.isFile()) {
      throw new Error(`${path} is not a regular file (a symlink?); refusing to replace it`);
    }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { path, hosts: hosts.length };
}

/**
 * Hosts for the scan: the `.env` when readable, else (EPERM / EACCES) the
 * cache. Neither: throws, so the scan fails closed.
 */
export function deploymentHosts(ud) {
  try {
    return readEnvHosts(ud);
  } catch (e) {
    if (e?.code !== 'EPERM' && e?.code !== 'EACCES') throw e;
    const cached = readScanTermsCache(ud);
    if (cached) return cached;
    throw new Error(
      `the secrets .env is not readable here (${e.code}; the OS sandbox denies it) and the host cache ${scanTermsCachePath(ud)} is missing, unreadable or not a regular file — ${SCAN_TERMS_FIX}`,
    );
  }
}
