// The text guard relaxes only for Claude with a verified OS sandbox install.
// Temp HOME and temp user-data only; every value here is fake.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installSecretSandbox, verifiedSecretSandbox } from '../install.ts';
import { secretsPaths } from '../store.ts';
import { loadProtectedPaths } from './guard-paths.ts';
import { isProtectedAccess, type OsSandbox, PS_ENV_REASON } from './guard-policy.ts';
import type { HookInput } from './io.ts';

const GUARD = join(import.meta.dirname, 'guard.ts');

interface Fx {
  home: string;
  userData: string;
  repo: string;
  settingsPath: string;
}

/** HOME with Robin's sandbox installed; user-data with a secrets dir; a plain repo. */
function fixture(): Fx {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'robin-guard-sbx-')));
  const home = join(root, 'home');
  const userData = join(root, 'ud');
  const repo = join(root, 'repo');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(userData, 'config', 'secrets'), { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(userData, 'config', 'secrets', '.env'), 'FAKE_KEY=fake-value-0501\n');
  writeFileSync(join(repo, '.env.example'), 'FAKE_KEY=\n');
  installSecretSandbox({ home, userData });
  return { home, userData, repo, settingsPath: join(home, '.claude', 'settings.json') };
}

// biome-ignore lint/suspicious/noExplicitAny: settings JSON
const readSettings = (f: Fx): any => JSON.parse(readFileSync(f.settingsPath, 'utf8'));
// biome-ignore lint/suspicious/noExplicitAny: settings JSON
const writeSettings = (f: Fx, s: any): void => writeFileSync(f.settingsPath, JSON.stringify(s));

const verify = (f: Fx, projectDirs: string[] = [], managed: string[] = []): OsSandbox | null =>
  verifiedSecretSandbox({
    home: f.home,
    userData: f.userData,
    projectDirs,
    managedSettings: managed,
  });

const bash = (command: string, cwd: string, client?: 'claude' | 'agy'): HookInput => ({
  ...(client ? { client } : {}),
  session_id: 's1',
  tool_name: 'Bash',
  tool_input: { command },
  cwd,
});

function check(f: Fx, input: HookInput, os: OsSandbox | null): string | null {
  const pp = loadProtectedPaths(secretsPaths(f.userData));
  return isProtectedAccess(input, pp, undefined, os ?? undefined);
}

test('verifiedSecretSandbox: a fresh install is verified; robin * is the unsandboxed command', () => {
  const f = fixture();
  assert.deepEqual(verify(f), { excludedCommands: ['robin *'] });
});

test('verifiedSecretSandbox: any doubt means strict', () => {
  const cases: Array<[string, (f: Fx) => void]> = [
    ['no sidecar', (f) => rmSync(secretsPaths(f.userData).sandboxRecord)],
    ['sidecar not JSON', (f) => writeFileSync(secretsPaths(f.userData).sandboxRecord, 'x')],
    ['sidecar not a record', (f) => writeFileSync(secretsPaths(f.userData).sandboxRecord, '{}')],
    [
      'sidecar for another HOME',
      (f) => {
        const p = secretsPaths(f.userData).sandboxRecord;
        const rec = JSON.parse(readFileSync(p, 'utf8'));
        rec.settingsPath = '/elsewhere/.claude/settings.json';
        writeFileSync(p, JSON.stringify(rec));
      },
    ],
    ['no settings', (f) => rmSync(f.settingsPath)],
    ['settings not JSON', (f) => writeFileSync(f.settingsPath, '{not json')],
    [
      'sandbox off',
      (f) => {
        const s = readSettings(f);
        s.sandbox.enabled = false;
        writeSettings(f, s);
      },
    ],
    [
      'unsandboxed retry allowed',
      (f) => {
        const s = readSettings(f);
        s.sandbox.allowUnsandboxedCommands = true;
        writeSettings(f, s);
      },
    ],
    [
      'unsandboxed retry unset',
      (f) => {
        const s = readSettings(f);
        delete s.sandbox.allowUnsandboxedCommands;
        writeSettings(f, s);
      },
    ],
    [
      'one denyRead path missing',
      (f) => {
        const s = readSettings(f);
        const dir = join(f.userData, 'config', 'secrets');
        s.sandbox.filesystem.denyRead = s.sandbox.filesystem.denyRead.filter(
          (p: string) => p !== dir,
        );
        writeSettings(f, s);
      },
    ],
    [
      'a new delivered file not yet denied',
      (f) => {
        const target = join(f.repo, '.env.local');
        writeFileSync(target, 'FAKE_KEY=fake-value-0502\n');
        writeFileSync(
          secretsPaths(f.userData).deliveries,
          JSON.stringify({ FAKE_KEY: [{ kind: 'env-local', path: target, var: 'FAKE_KEY' }] }),
        );
      },
    ],
    [
      'unreadable delivery list',
      (f) => writeFileSync(secretsPaths(f.userData).deliveries, '{not json'),
    ],
  ];
  for (const [label, breakIt] of cases) {
    const f = fixture();
    assert.notEqual(verify(f), null, `${label}: verified before`);
    breakIt(f);
    assert.equal(verify(f), null, label);
  }
});

test('verifiedSecretSandbox: project settings that turn the sandbox off mean strict', () => {
  const f = fixture();
  const proj = join(f.repo, '.claude');
  mkdirSync(proj, { recursive: true });
  for (const [file, body] of [
    ['settings.json', { sandbox: { enabled: false } }],
    ['settings.local.json', { sandbox: { allowUnsandboxedCommands: true } }],
    ['settings.json', '{not json'],
  ] as const) {
    writeFileSync(join(proj, file), typeof body === 'string' ? body : JSON.stringify(body));
    assert.equal(verify(f, [f.repo]), null, `${file}: ${JSON.stringify(body)}`);
    assert.equal(verify(f, [join(f.repo, 'sub', 'dir')]), null, 'ancestors count too');
    writeFileSync(join(proj, file), '{}');
  }
  // Extra excluded commands from a project are merged: they run unsandboxed too.
  writeFileSync(
    join(proj, 'settings.json'),
    JSON.stringify({ sandbox: { excludedCommands: ['docker *'] } }),
  );
  assert.deepEqual(verify(f, [f.repo]), { excludedCommands: ['robin *', 'docker *'] });
  // Managed settings that switch the sandbox off win too.
  const managed = join(f.repo, 'managed-settings.json');
  writeFileSync(managed, JSON.stringify({ sandbox: { enabled: false } }));
  assert.equal(verify(f, [], [managed]), null);
});

test('healthy: commands that merely name .env are allowed; strict denies them', () => {
  const f = fixture();
  const os = verify(f);
  assert.ok(os);
  for (const cmd of [
    'cp .env.example .env',
    'git commit -m "mention .env"',
    'echo vault.env daemon.env .env.local',
  ]) {
    assert.equal(check(f, bash(cmd, f.repo), os), null, `healthy: ${cmd}`);
    assert.notEqual(check(f, bash(cmd, f.repo), null), null, `strict: ${cmd}`);
  }
});

test('healthy: searches at a root holding protected dirs are allowed; strict denies them', () => {
  const f = fixture();
  const os = verify(f);
  for (const cmd of ['rg foo', 'grep -r foo .', 'grep -R foo .', 'find -L . -name x', 'ls -R']) {
    assert.equal(check(f, bash(cmd, f.userData), os), null, `healthy: ${cmd}`);
    assert.notEqual(check(f, bash(cmd, f.userData), null), null, `strict: ${cmd}`);
  }
});

test('kept in both modes: file tools, Grep/Glob, robin secret gating, locked writes', () => {
  const f = fixture();
  const os = verify(f);
  const sp = secretsPaths(f.userData);
  const secret = join(f.userData, 'config', 'secrets', '.env');
  const calls: Array<[string, HookInput]> = [
    ['Read', { session_id: 's1', tool_name: 'Read', tool_input: { file_path: secret } }],
    [
      'Write',
      { session_id: 's1', tool_name: 'Write', tool_input: { file_path: secret, content: '' } },
    ],
    [
      'NotebookEdit',
      {
        session_id: 's1',
        tool_name: 'NotebookEdit',
        tool_input: { notebook_path: sp.sandboxRecord, new_source: '' },
      },
    ],
    [
      'Grep no path',
      { session_id: 's1', tool_name: 'Grep', tool_input: { pattern: 'x' }, cwd: f.userData },
    ],
    [
      'Glob',
      { session_id: 's1', tool_name: 'Glob', tool_input: { pattern: '**/*' }, cwd: f.userData },
    ],
    ['exec env dump', bash('robin secret exec FAKE_KEY -- printenv', f.repo)],
    ['printenv', bash('printenv', f.repo)],
    ['pbpaste', bash('pbpaste', f.repo)],
    ['locked write', bash(`echo x > ${sp.sandboxRecord}`, f.repo)],
    ['cache write', bash(`: > ${sp.scanTerms}`, f.repo)],
    ['reader on a protected path', bash(`cat ${secret}`, f.repo)],
    // `robin *` runs outside the sandbox, so the whole text guard applies to it.
    ['unsandboxed robin', bash('robin publish --source config/secrets/.env', f.userData)],
    ['wrapped robin', bash('env X=1 robin ingest vault.env', f.userData)],
  ];
  for (const [label, input] of calls) {
    assert.notEqual(check(f, input, os), null, `healthy: ${label}`);
    assert.notEqual(check(f, input, null), null, `strict: ${label}`);
  }
});

test('ps that prints environments is denied in every mode; plain ps is not', () => {
  const f = fixture();
  const os = verify(f);
  for (const cmd of [
    'ps eww',
    'ps e',
    'ps auxe',
    'ps -E',
    'ps -axE',
    '/bin/ps -wwE -p 1',
    'sudo ps eww 1',
    'ps -o pid,etime e',
    'true && ps eww | head',
  ]) {
    assert.equal(check(f, bash(cmd, f.repo), os), PS_ENV_REASON, `healthy: ${cmd}`);
    assert.equal(check(f, bash(cmd, f.repo), null), PS_ENV_REASON, `strict: ${cmd}`);
  }
  for (const cmd of [
    'ps aux',
    'ps -ef',
    'ps -o pid,etime -p 1',
    'ps -axo pid,etime',
    'ps -p $PID',
  ]) {
    assert.equal(check(f, bash(cmd, f.repo), os), null, cmd);
  }
});

test('agy is always strict, even with a verified sandbox', () => {
  const f = fixture();
  const os = verify(f);
  assert.notEqual(check(f, bash('cp .env.example .env', f.repo, 'agy'), os), null);
  assert.notEqual(check(f, bash('rg foo', f.userData, 'agy'), os), null);
});

// End to end through the hook entry point (spawned with node, never pnpm).
function runGuard(f: Fx, input: unknown): string {
  const r = spawnSync(process.execPath, ['--import', 'tsx', GUARD], {
    env: {
      ...process.env,
      HOME: f.home,
      ROBIN_USER_DATA_DIR: f.userData,
      CLAUDE_PROJECT_DIR: f.repo,
    },
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('guard hook: relaxes for Claude with a verified sandbox, not otherwise', () => {
  const f = fixture();
  const call = bash('cp .env.example .env', f.repo);
  assert.equal(runGuard(f, call), '', 'healthy: allowed');
  const search = bash('rg foo', f.userData);
  assert.equal(runGuard(f, search), '', 'healthy: search allowed');
  const ps = JSON.parse(runGuard(f, bash('ps eww', f.repo)));
  assert.equal(ps.hookSpecificOutput.permissionDecision, 'deny');
  const read = JSON.parse(
    runGuard(f, {
      session_id: 's1',
      tool_name: 'Read',
      tool_input: { file_path: join(f.userData, 'config', 'secrets', '.env') },
    }),
  );
  assert.equal(read.hookSpecificOutput.permissionDecision, 'deny');
  const agy = JSON.parse(
    runGuard(f, {
      conversationId: 'c1',
      cwd: f.repo,
      toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'cp .env.example .env' } },
    }),
  );
  assert.equal(agy.decision, 'deny', 'agy stays strict');
  // One missing denyRead entry: strict again.
  const s = readSettings(f);
  s.sandbox.filesystem.denyRead.pop();
  writeSettings(f, s);
  const strict = JSON.parse(runGuard(f, call));
  assert.equal(strict.hookSpecificOutput.permissionDecision, 'deny');
});
