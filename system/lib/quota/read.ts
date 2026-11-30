import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename } from 'node:path';
import { CREDENTIAL_SOURCE_VARS } from '../../agent/credentials/config.ts';
import { resolveAgyBin } from '../../brain/llm/agy.ts';

/**
 * Subscription-quota meters for the two coding CLIs on this machine.
 *
 * Neither vendor exposes a quota in tokens; each shows how much of a rolling
 * window is used. Both CLIs answer a zero-turn slash command in print mode —
 * no model call, no quota spent:
 *   claude -p /usage  → text, whole percents ("Current week (all models): 86% used · resets …")
 *   agy -p /quota --output-format json → structured remaining_fraction per bucket
 * These are reads of the operator's own login, not agentic runs, so they sit
 * outside runAgent (which never shells out to `claude -p` with a prompt).
 */

export type QuotaProvider = 'claude' | 'agy';

export interface QuotaBucket {
  provider: QuotaProvider;
  /** Model group sharing one limit: 'all models', 'Fable', 'Gemini Models', … */
  group: string;
  /** '5h' or 'weekly'. */
  window: string;
  usedPct: number;
  /** Vendor's reset marker, as given. A change between readings means the window rolled. */
  resets?: string;
  /** Smallest change the meter can show, in percentage points. */
  stepPct: number;
}

export interface QuotaReading {
  provider: QuotaProvider;
  buckets: QuotaBucket[];
  error?: string;
}

export type Exec = (
  cmd: string,
  args: string[],
  env: Record<string, string | undefined>,
) => Promise<{ stdout: string; code: number; missing?: boolean }>;

/**
 * Keys that would switch either CLI off the operator's subscription login onto
 * a metered key or one of Robin's own tokens. `robin` loads secrets/.env into
 * the CLI's env (GEMINI_API_KEY for embeddings among them), so strip them all:
 * agy on a GEMINI_API_KEY has no account quota and `/quota` exits 2.
 */
const AUTH_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  ...CREDENTIAL_SOURCE_VARS,
];

export function loginEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const k of AUTH_VARS) delete out[k];
  return out;
}

const CLAUDE_LINE =
  /^Current (session|week)(?: \(([^)]+)\))?: (\d+(?:\.\d+)?)% used(?: · resets (.+))?$/;

/** Parse the header lines of `claude -p /usage`. Unknown lines are ignored. */
export function parseClaudeUsage(text: string): QuotaBucket[] {
  const out: QuotaBucket[] = [];
  for (const raw of text.split('\n')) {
    const m = CLAUDE_LINE.exec(raw.trim());
    if (!m) continue;
    out.push({
      provider: 'claude',
      group: m[2] ?? 'all models',
      window: m[1] === 'session' ? '5h' : 'weekly',
      usedPct: Number(m[3]),
      ...(m[4] ? { resets: m[4].trim() } : {}),
      stepPct: 1,
    });
  }
  return out;
}

interface AgyBucket {
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

/** Parse `agy -p /quota --output-format json`. Throws on a shape it doesn't know. */
export function parseAgyQuota(json: string): QuotaBucket[] {
  const groups = (JSON.parse(json) as { command?: { data?: { groups?: unknown } } })?.command?.data
    ?.groups;
  if (!Array.isArray(groups)) throw new Error('agy /quota: no groups in output');
  const out: QuotaBucket[] = [];
  for (const g of groups as Array<{ name?: string; buckets?: AgyBucket[] }>) {
    for (const b of g.buckets ?? []) {
      if (typeof b.remaining_fraction !== 'number' || !b.window) continue;
      // An untouched window reports the epoch as its reset time.
      const resets = b.reset_time && !b.reset_time.startsWith('1970') ? b.reset_time : undefined;
      out.push({
        provider: 'agy',
        group: g.name ?? 'unknown',
        window: b.window,
        usedPct: Math.round((1 - b.remaining_fraction) * 10_000) / 100,
        ...(resets ? { resets } : {}),
        stepPct: 0.01,
      });
    }
  }
  return out;
}

const execDefault: Exec = (cmd, args, env) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { env: env as NodeJS.ProcessEnv, cwd: tmpdir(), timeout: 60_000, maxBuffer: 4 << 20 },
      (err, stdout) => {
        const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
        if (e?.code === 'ENOENT') return resolve({ stdout: '', code: 127, missing: true });
        resolve({
          stdout: String(stdout ?? ''),
          code: typeof e?.code === 'number' ? e.code : e ? 1 : 0,
        });
      },
    );
  });

export async function readClaude(
  env: Record<string, string | undefined>,
  exec: Exec = execDefault,
): Promise<QuotaReading> {
  const r = await exec(
    'claude',
    [
      '-p',
      '/usage',
      '--output-format',
      'json',
      '--no-session-persistence',
      // Hooks would see `/usage` as a prompt (Robin's session capture among them).
      // Not --bare: it drops the subscription login and /usage shows API cost instead.
      '--settings',
      '{"disableAllHooks":true}',
    ],
    loginEnv(env),
  );
  if (r.missing) return { provider: 'claude', buckets: [], error: 'claude CLI not found' };
  let result = '';
  try {
    result = String((JSON.parse(r.stdout) as { result?: unknown }).result ?? '');
  } catch {
    return { provider: 'claude', buckets: [], error: `claude /usage failed (exit ${r.code})` };
  }
  const buckets = parseClaudeUsage(result);
  if (buckets.length === 0) {
    return {
      provider: 'claude',
      buckets,
      error: /subscription/i.test(result)
        ? 'claude /usage: no quota lines (format changed?)'
        : 'claude is not on a subscription login',
    };
  }
  return { provider: 'claude', buckets };
}

export async function readAgy(
  env: Record<string, string | undefined>,
  exec: Exec = execDefault,
): Promise<QuotaReading> {
  const bin = resolveAgyBin({ env, ...(env.HOME ? { home: env.HOME } : {}) });
  const r = await exec(bin, ['-p', '/quota', '--output-format', 'json'], {
    ...loginEnv(env),
    ROBIN_INTERNAL_SDK: '1',
  });
  if (r.missing) return { provider: 'agy', buckets: [], error: 'agy CLI not found' };
  if (r.code === 2) {
    return { provider: 'agy', buckets: [], error: 'agy is on an API key; no account quota' };
  }
  try {
    return { provider: 'agy', buckets: parseAgyQuota(r.stdout) };
  } catch (err) {
    return {
      provider: 'agy',
      buckets: [],
      error: `agy /quota failed (exit ${r.code}): ${(err as Error).message}`,
    };
  }
}

/** Running CLI processes by name. The meters are account-wide, so others count. */
export function countProcesses(psComm: string): Record<QuotaProvider, number> {
  const out: Record<QuotaProvider, number> = { claude: 0, agy: 0 };
  for (const line of psComm.split('\n')) {
    const name = basename(line.trim());
    if (name === 'claude' || name === 'agy') out[name]++;
  }
  return out;
}

export async function runningProcesses(
  exec: Exec = execDefault,
): Promise<Record<QuotaProvider, number>> {
  const r = await exec('ps', ['-axo', 'comm='], process.env);
  return countProcesses(r.stdout);
}
