// Deployment hostnames for private-scan, and the non-secret cache of them.
//
// The scan reads the operator's secrets `.env` for its URL hosts (hosts only,
// never values). Inside Claude Code's OS sandbox that file is read-denied, so
// code that runs outside the sandbox (the daemon at startup, `robin secret
// set|mint|deliver|install|restart|import`) writes just the derived hosts to
// `state/runtime/private-scan-terms.json`, and the scan falls back to it.
// Plain JS with no deps: the git hooks run it under any Node, and the TS side
// loads it at runtime (lib/secrets/scan-terms.ts), so there is one copy of
// the derivation.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

/** `<ud>/state/runtime/private-scan-terms.json` (mirrored by secretsPaths().scanTerms). */
export function scanTermsCachePath(ud) {
  return join(ud, 'state', 'runtime', 'private-scan-terms.json');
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

/** The cached hosts, or null when the cache is missing, unreadable or not a cache. */
export function readScanTermsCache(ud) {
  try {
    const parsed = JSON.parse(readFileSync(scanTermsCachePath(ud), 'utf8'));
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
  }
}

/**
 * Rewrites the cache from the secrets `.env` (atomic rename). Throws when the
 * `.env` exists but can't be read, so a sandboxed caller never replaces a good
 * cache with an empty one.
 */
export function writeScanTermsCache(ud) {
  const hosts = readEnvHosts(ud);
  const path = scanTermsCachePath(ud);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ version: SCAN_TERMS_VERSION, updatedAt: new Date().toISOString(), hosts }, null, 2)}\n`,
    { mode: 0o644 },
  );
  renameSync(tmp, path);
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
      `the secrets .env is not readable here (${e.code}; the OS sandbox denies it) and the host cache ${scanTermsCachePath(ud)} is missing or unreadable — ${SCAN_TERMS_FIX}`,
    );
  }
}
