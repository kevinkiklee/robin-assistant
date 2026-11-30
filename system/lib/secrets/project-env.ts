// Project env files (`.env`, `.env.local`, …) hold real keys that dev tools
// load (`next dev`, prisma, dotenv). The secrets guard keeps Claude from
// reading them into its context by accident; the tools still read them. This
// is accidental-leak protection, not a boundary: a script that opens the file
// itself gets past it, by design.

import { basename } from 'node:path';

// APFS (and HFS+) are case-insensitive by default, so `.ENV.LOCAL` opens
// `.env.local`. Same fold as the guard (`guard-policy.ts`).
const CASE_FOLD = process.platform === 'darwin';

/** Words that make an env-shaped name a template (`.env.example`, `.env.local.sample`). */
const TEMPLATE_WORDS = new Set(['example', 'sample', 'template', 'defaults', 'schema']);

/**
 * True for a project env file by basename: `.env`, or `.env.<word>[.<word>…]`
 * (`.env.local`, `.env.production`, `.env.development.local`, `.env.staging`).
 * Templates are not: a first or last word of `example`, `sample`, `template`,
 * `defaults` or `schema` (`.env.example`, `.env.local.example`). Case-folded
 * on darwin.
 */
export function isProjectEnvFile(path: string): boolean {
  const raw = basename(path.replace(/\/+$/, ''));
  const name = CASE_FOLD ? raw.toLowerCase() : raw;
  if (name === '.env') return true;
  if (!name.startsWith('.env.')) return false;
  const words = name.slice('.env.'.length).split('.');
  if (words.some((w) => w === '')) return false;
  return !TEMPLATE_WORDS.has(words[0]) && !TEMPLATE_WORDS.has(words[words.length - 1]);
}

/**
 * Env file names a glob is tried against when the guard can't list the folder
 * it would expand in. Not every possible name: a pattern that matches none of
 * these but names a rarer `.env.<word>` is also tried against its own literal
 * prefix (see the guard).
 */
export const ENV_NAME_SAMPLES: readonly string[] = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
  '.env.test',
  '.env.development.local',
  '.env.production.local',
  '.env.test.local',
];

/**
 * Robin-owned `permissions.deny` rules (`robin secret install --sandbox`), so
 * Claude Code's own Read, Grep and Glob skip project env files anywhere under
 * home. Gitignore syntax, `~/` anchored: "`~/path` | Path from home directory"
 * and "`**` matches across directories" (code.claude.com/docs/en/permissions).
 * Templates can't be carved back out of a `~/` rule ("Claude Code reads a `!`
 * pattern relative to the current directory even when `/`, `~/`, or `//`
 * follows the `!`"), so the common names are listed one by one instead of
 * `.env.*`; rarer `.env.<word>` files rely on the PreToolUse guard.
 */
export const PROJECT_ENV_READ_DENY: readonly string[] = [
  'Read(~/**/.env)',
  'Read(~/**/.env.local)',
  'Read(~/**/.env.*.local)',
  'Read(~/**/.env.development)',
  'Read(~/**/.env.production)',
  'Read(~/**/.env.test)',
];
