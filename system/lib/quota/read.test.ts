import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  countProcesses,
  type Exec,
  loginEnv,
  parseAgyQuota,
  parseClaudeUsage,
  readAgy,
  readClaude,
} from './read.ts';

const CLAUDE_TEXT = [
  'You are currently using your subscription to power your Claude Code usage',
  '',
  'Current session: 12% used · resets 3pm (Europe/Lisbon)',
  'Current week (all models): 40% used · resets Dec 4 at 12am (Europe/Lisbon)',
  'Current week (Fable): 7% used · resets Dec 4 at 12am (Europe/Lisbon)',
  '',
  "What's contributing to your usage?",
  '  81%  Start fresh when you switch tasks · run /clear',
].join('\n');

const AGY_JSON = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-10T08:00:00Z' },
            { window: '5h', remaining_fraction: 0.4012, reset_time: '2026-12-04T13:00:00Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
});

test('parseClaudeUsage: session + weekly lines, ignores the contributor list', () => {
  assert.deepEqual(parseClaudeUsage(CLAUDE_TEXT), [
    {
      provider: 'claude',
      group: 'all models',
      window: '5h',
      usedPct: 12,
      resets: '3pm (Europe/Lisbon)',
      stepPct: 1,
    },
    {
      provider: 'claude',
      group: 'all models',
      window: 'weekly',
      usedPct: 40,
      resets: 'Dec 4 at 12am (Europe/Lisbon)',
      stepPct: 1,
    },
    {
      provider: 'claude',
      group: 'Fable',
      window: 'weekly',
      usedPct: 7,
      resets: 'Dec 4 at 12am (Europe/Lisbon)',
      stepPct: 1,
    },
  ]);
});

test('parseAgyQuota: used = 1 - remaining, epoch reset dropped', () => {
  const b = parseAgyQuota(AGY_JSON);
  assert.equal(b.length, 3);
  assert.deepEqual(b[0], {
    provider: 'agy',
    group: 'Gemini Models',
    window: 'weekly',
    usedPct: 25,
    resets: '2026-12-10T08:00:00Z',
    stepPct: 0.01,
  });
  assert.equal(b[1].usedPct, 59.88);
  assert.equal(b[2].usedPct, 0);
  assert.equal(b[2].resets, undefined);
});

test('parseAgyQuota: unknown shape throws', () => {
  assert.throws(() => parseAgyQuota('{"status":"SUCCESS"}'), /no groups/);
});

test('loginEnv strips every key that would move a CLI off the login', () => {
  const env = loginEnv({
    PATH: '/bin',
    GEMINI_API_KEY: 'fake',
    ANTHROPIC_API_KEY: 'fake',
    CLAUDE_CODE_OAUTH_TOKEN: 'fake',
    CLAUDE_TOKEN_ROBIN: 'fake',
  });
  assert.deepEqual(env, { PATH: '/bin' });
});

test('readClaude: passes a login env and disables hooks', async () => {
  let seen: { args: string[]; env: Record<string, string | undefined> } | undefined;
  const exec: Exec = async (_cmd, args, env) => {
    seen = { args, env };
    return { stdout: JSON.stringify({ result: CLAUDE_TEXT }), code: 0 };
  };
  const r = await readClaude({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'fake' }, exec);
  assert.equal(r.error, undefined);
  assert.equal(r.buckets.length, 3);
  assert.ok(seen?.args.includes('{"disableAllHooks":true}'));
  assert.ok(!seen?.args.includes('--bare'));
  assert.equal(seen?.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test('readClaude: API-key output reports not-a-subscription', async () => {
  const exec: Exec = async () => ({
    stdout: JSON.stringify({ result: 'Estimated cost: $0.0000' }),
    code: 0,
  });
  const r = await readClaude({}, exec);
  assert.match(r.error ?? '', /not on a subscription/);
});

test('readAgy: exit 2 = API key, missing binary = not found, honors ROBIN_AGY_BIN and env.HOME', async () => {
  assert.match((await readAgy({}, async () => ({ stdout: '', code: 2 }))).error ?? '', /API key/);
  assert.match(
    (await readAgy({}, async () => ({ stdout: '', code: 127, missing: true }))).error ?? '',
    /not found/,
  );
  let seenCmd = '';
  const ok = await readAgy({ ROBIN_AGY_BIN: '/opt/custom/agy' }, async (cmd) => {
    seenCmd = cmd;
    return { stdout: AGY_JSON, code: 0 };
  });
  assert.equal(seenCmd, '/opt/custom/agy');
  assert.equal(ok.buckets.length, 3);

  const fakeHome = mkdtempSync(join(tmpdir(), 'robin-quota-home-'));
  try {
    const fakeBin = join(fakeHome, '.local', 'bin', 'agy');
    mkdirSync(join(fakeHome, '.local', 'bin'), { recursive: true });
    writeFileSync(fakeBin, '#!/bin/sh\n', 'utf8');
    chmodSync(fakeBin, 0o755);
    let homeCmd = '';
    await readAgy({ HOME: fakeHome }, async (cmd) => {
      homeCmd = cmd;
      return { stdout: AGY_JSON, code: 0 };
    });
    assert.equal(homeCmd, fakeBin);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('countProcesses matches by basename only', () => {
  const ps = ['claude', '/opt/tools/agy', 'agy', 'claude-helper', 'node', ' claude '].join('\n');
  assert.deepEqual(countProcesses(ps), { claude: 2, agy: 2 });
});
