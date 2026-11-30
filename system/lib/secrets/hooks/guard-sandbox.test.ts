// The text guard relaxes only for Claude with a verified OS sandbox install.
// Temp HOME and temp user-data only; every value here is fake.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  claudeUserSettingsPath,
  installSecretHooks,
  installSecretSandbox,
  OPEN_DENY_WRITE,
  uninstallSecretHooks,
  uninstallSecretSandbox,
  verifiedSecretSandbox,
} from '../install.ts';
import { secretsPaths } from '../store.ts';
import { loadProtectedPaths } from './guard-paths.ts';
import { isProtectedAccess, type OsSandbox, PS_ENV_REASON } from './guard-policy.ts';
import type { HookInput } from './io.ts';

const GUARD = join(import.meta.dirname, 'guard.ts');

interface Fx {
  root: string;
  home: string;
  userData: string;
  repo: string;
  settingsPath: string;
  /** A managed-settings dir for the test (absent until written). */
  managed: string;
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
  return {
    root,
    home,
    userData,
    repo,
    settingsPath: join(home, '.claude', 'settings.json'),
    managed: join(root, 'managed'),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: settings JSON
const readSettings = (f: Fx): any => JSON.parse(readFileSync(f.settingsPath, 'utf8'));
// biome-ignore lint/suspicious/noExplicitAny: settings JSON
const writeSettings = (f: Fx, s: any): void => writeFileSync(f.settingsPath, JSON.stringify(s));

const verify = (f: Fx, projectDirs: string[] = []): OsSandbox | null =>
  verifiedSecretSandbox({
    home: f.home,
    userData: f.userData,
    projectDirs,
    managedDir: f.managed,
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
      'fail-if-unavailable unset',
      (f) => {
        const s = readSettings(f);
        delete s.sandbox.failIfUnavailable;
        writeSettings(f, s);
      },
    ],
    [
      'fail-if-unavailable off',
      (f) => {
        const s = readSettings(f);
        s.sandbox.failIfUnavailable = false;
        writeSettings(f, s);
      },
    ],
    [
      'one denyWrite protected path missing',
      (f) => {
        const s = readSettings(f);
        const dir = join(f.userData, 'config', 'secrets');
        s.sandbox.filesystem.denyWrite = s.sandbox.filesystem.denyWrite.filter(
          (p: string) => p !== dir,
        );
        writeSettings(f, s);
      },
    ],
    [
      'an open-mode startup-file denyWrite missing',
      (f) => {
        const s = readSettings(f);
        s.sandbox.filesystem.denyWrite = s.sandbox.filesystem.denyWrite.filter(
          (p: string) => p !== '~/.ssh',
        );
        writeSettings(f, s);
      },
    ],
    [
      'the host-cache dir denyWrite missing',
      (f) => {
        const s = readSettings(f);
        const dir = secretsPaths(f.userData).scanTermsDir;
        s.sandbox.filesystem.denyWrite = s.sandbox.filesystem.denyWrite.filter(
          (p: string) => p !== dir,
        );
        writeSettings(f, s);
      },
    ],
    [
      'no denyWrite list',
      (f) => {
        const s = readSettings(f);
        delete s.sandbox.filesystem.denyWrite;
        writeSettings(f, s);
      },
    ],
    [
      'user allowRead re-opens a protected file',
      (f) => {
        const s = readSettings(f);
        s.sandbox.filesystem.allowRead = [join(f.userData, 'config', 'secrets', '.env')];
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
  // Managed settings that switch the sandbox off win too.
  mkdirSync(f.managed, { recursive: true });
  writeFileSync(
    join(f.managed, 'managed-settings.json'),
    JSON.stringify({ sandbox: { enabled: false } }),
  );
  assert.equal(verify(f), null);
});

/** Settings bodies that weaken the sandbox for the protected paths of `f`. */
function weakening(f: Fx): Array<[string, unknown]> {
  const secrets = join(f.userData, 'config', 'secrets');
  const cacheDir = secretsPaths(f.userData).scanTermsDir;
  return [
    ['sandbox off', { sandbox: { enabled: false } }],
    ['unsandboxed retry on', { sandbox: { allowUnsandboxedCommands: true } }],
    ['fail-if-unavailable off', { sandbox: { failIfUnavailable: false } }],
    ['filesystem isolation off', { sandbox: { filesystem: { disabled: true } } }],
    ['allowRead equals a protected dir', { sandbox: { filesystem: { allowRead: [secrets] } } }],
    ['allowRead, trailing slash', { sandbox: { filesystem: { allowRead: [`${secrets}/`] } } }],
    ['allowRead contains a protected dir', { sandbox: { filesystem: { allowRead: [f.root] } } }],
    [
      'allowRead under a protected dir',
      { sandbox: { filesystem: { allowRead: [join(secrets, '.env')] } } },
    ],
    [
      'allowRead glob over a protected dir',
      { sandbox: { filesystem: { allowRead: [`${f.userData}/**`] } } },
    ],
    ['allowWrite equals a protected dir', { sandbox: { filesystem: { allowWrite: [secrets] } } }],
    ['allowWrite over the host cache', { sandbox: { filesystem: { allowWrite: [cacheDir] } } }],
    ['allowWrite contains a protected dir', { sandbox: { filesystem: { allowWrite: ['/'] } } }],
    ['allowRead not a list', { sandbox: { filesystem: { allowRead: secrets } } }],
    ['excludes another command', { sandbox: { excludedCommands: ['docker *'] } }],
    ['excludedCommands not a list', { sandbox: { excludedCommands: 'robin *' } }],
    ['top level not an object', []],
  ];
}

test('verifiedSecretSandbox: a project, local or managed source that weakens means strict', () => {
  const f = fixture();
  const proj = join(f.repo, '.claude');
  mkdirSync(proj, { recursive: true });
  const dropIns = join(f.managed, 'managed-settings.d');
  mkdirSync(dropIns, { recursive: true });
  const files = [
    join(proj, 'settings.json'),
    join(proj, 'settings.local.json'),
    join(f.managed, 'managed-settings.json'),
    join(dropIns, '20-policy.json'),
  ];
  for (const file of files) {
    for (const [label, body] of weakening(f)) {
      writeFileSync(file, JSON.stringify(body));
      assert.equal(verify(f, [f.repo]), null, `${file}: ${label}`);
      rmSync(file);
      assert.notEqual(verify(f, [f.repo]), null, `${file}: ${label} removed`);
    }
    writeFileSync(file, '{not json');
    assert.equal(verify(f, [f.repo]), null, `${file}: not JSON`);
    rmSync(file);
  }
});

test('verifiedSecretSandbox: harmless other sources keep it verified', () => {
  const f = fixture();
  const proj = join(f.repo, '.claude');
  mkdirSync(proj, { recursive: true });
  writeFileSync(
    join(proj, 'settings.json'),
    JSON.stringify({
      permissions: { allow: ['Bash(ls)'] },
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        excludedCommands: ['robin *'],
        filesystem: { allowRead: [join(f.repo, 'docs')], allowWrite: ['./build', '~/scratch'] },
      },
    }),
  );
  const dropIns = join(f.managed, 'managed-settings.d');
  mkdirSync(dropIns, { recursive: true });
  // Claude Code skips hidden files and files not ending in .json.
  writeFileSync(join(dropIns, '.hidden.json'), '{not json');
  writeFileSync(join(dropIns, 'notes.txt'), '{not json');
  writeFileSync(join(dropIns, '10-ok.json'), JSON.stringify({ model: 'x' }));
  assert.deepEqual(verify(f, [f.repo]), { excludedCommands: ['robin *'] });
});

test('verifiedSecretSandbox: a relative allowRead resolves at the project root', () => {
  const f = fixture();
  const proj = join(f.repo, '.claude');
  mkdirSync(proj, { recursive: true });
  // repo and ud are siblings: `../ud/config` from the repo holds the secrets dir.
  writeFileSync(
    join(proj, 'settings.json'),
    JSON.stringify({ sandbox: { filesystem: { allowRead: ['../ud/config'] } } }),
  );
  assert.equal(verify(f, [join(f.repo, 'sub')]), null);
});

test('verifiedSecretSandbox: an allowRead with ~/ resolves in HOME', () => {
  const f = fixture();
  const proj = join(f.repo, '.claude');
  mkdirSync(proj, { recursive: true });
  // Protect a file under HOME, then re-open it with a ~/ entry.
  const key = join(f.home, 'keys', 'id.pem');
  mkdirSync(join(f.home, 'keys'), { recursive: true });
  writeFileSync(key, 'fake-pem-0503');
  writeFileSync(secretsPaths(f.userData).redactFiles, `${key}\n`);
  installSecretSandbox({ home: f.home, userData: f.userData });
  assert.notEqual(verify(f, [f.repo]), null);
  writeFileSync(
    join(proj, 'settings.local.json'),
    JSON.stringify({ sandbox: { filesystem: { allowRead: ['~/keys'] } } }),
  );
  assert.equal(verify(f, [f.repo]), null);
});

test('verifiedSecretSandbox: an unreadable source means strict', () => {
  const f = fixture();
  const proj = join(f.repo, '.claude');
  mkdirSync(proj, { recursive: true });
  const file = join(proj, 'settings.local.json');
  writeFileSync(file, '{}');
  chmodSync(file, 0o000);
  assert.equal(verify(f, [f.repo]), null, 'unreadable project file');
  chmodSync(file, 0o600);
  assert.notEqual(verify(f, [f.repo]), null);
  const dropIns = join(f.managed, 'managed-settings.d');
  mkdirSync(dropIns, { recursive: true });
  chmodSync(dropIns, 0o000);
  assert.equal(verify(f, [f.repo]), null, 'unreadable drop-in dir');
  chmodSync(dropIns, 0o700);
  assert.notEqual(verify(f, [f.repo]), null);
});

test('verifiedSecretSandbox: a linked worktree reads the main checkout settings too', () => {
  const f = fixture();
  // Main checkout at <root>/main, a linked worktree outside it at <root>/wt.
  const main = join(f.root, 'main');
  const wt = join(f.root, 'wt');
  const gitdir = join(main, '.git', 'worktrees', 'wt');
  mkdirSync(gitdir, { recursive: true });
  mkdirSync(join(wt, 'src'), { recursive: true });
  writeFileSync(join(gitdir, 'commondir'), '../..\n');
  writeFileSync(join(wt, '.git'), `gitdir: ${gitdir}\n`);
  assert.notEqual(verify(f, [join(wt, 'src')]), null);
  mkdirSync(join(main, '.claude'), { recursive: true });
  writeFileSync(
    join(main, '.claude', 'settings.local.json'),
    JSON.stringify({ sandbox: { allowUnsandboxedCommands: true } }),
  );
  assert.equal(verify(f, [join(wt, 'src')]), null);
});

/** Runs `fn` with CLAUDE_CONFIG_DIR set (or unset), restoring it after. */
function withConfigDir<T>(dir: string | undefined, fn: () => T): T {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  if (dir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
}

test('claudeUserSettingsPath honours CLAUDE_CONFIG_DIR', () => {
  assert.equal(claudeUserSettingsPath('/h', {}), '/h/.claude/settings.json');
  assert.equal(claudeUserSettingsPath('/h', { CLAUDE_CONFIG_DIR: '' }), '/h/.claude/settings.json');
  assert.equal(
    claudeUserSettingsPath('/h', { CLAUDE_CONFIG_DIR: '/cfg/work/' }),
    '/cfg/work/settings.json',
  );
  assert.throws(() => claudeUserSettingsPath('/h', { CLAUDE_CONFIG_DIR: 'rel/dir' }));
});

test('CLAUDE_CONFIG_DIR: install, verify and uninstall use the same settings file', () => {
  const f = fixture();
  const cfg = join(f.root, 'cfg');
  const cfgSettings = join(cfg, 'settings.json');
  // Installed for ~/.claude: another config dir means strict.
  assert.equal(
    withConfigDir(cfg, () => verify(f)),
    null,
  );
  // The same dir named through the variable is still verified.
  assert.notEqual(
    withConfigDir(join(f.home, '.claude'), () => verify(f)),
    null,
  );
  withConfigDir(cfg, () => installSecretSandbox({ home: f.home, userData: f.userData }));
  assert.ok(existsSync(cfgSettings), 'sandbox written to the config dir');
  // biome-ignore lint/suspicious/noExplicitAny: settings JSON
  const s: any = JSON.parse(readFileSync(cfgSettings, 'utf8'));
  assert.ok(s.sandbox.filesystem.denyWrite.includes(cfg), 'the config dir is write-denied');
  assert.notEqual(
    withConfigDir(cfg, () => verify(f)),
    null,
  );
  assert.equal(
    withConfigDir(undefined, () => verify(f)),
    null,
    'the record is for the config dir now',
  );
  assert.equal(
    withConfigDir('relative/cfg', () => verify(f)),
    null,
  );
  // The hooks use the same resolver.
  const distRoot = join(f.root, 'dist');
  mkdirSync(join(distRoot, 'lib', 'secrets', 'hooks'), { recursive: true });
  writeFileSync(join(distRoot, 'lib', 'secrets', 'hooks', 'guard.js'), '');
  writeFileSync(join(distRoot, 'lib', 'secrets', 'hooks', 'post-tool.js'), '');
  const hooks = withConfigDir(cfg, () =>
    installSecretHooks({ home: f.home, userData: f.userData, distRoot, nodeBin: '/usr/bin/false' }),
  );
  assert.equal(hooks.path, cfgSettings);
  assert.equal(withConfigDir(cfg, () => uninstallSecretHooks({ home: f.home })).replaced, true);
  const un = withConfigDir(cfg, () =>
    uninstallSecretSandbox({ home: f.home, userData: f.userData }),
  );
  assert.equal(un.path, cfgSettings);
  assert.equal(un.removed, true);
  assert.equal(JSON.parse(readFileSync(cfgSettings, 'utf8')).sandbox, undefined);
});

test('open mode denyWrite covers every startup path', () => {
  const f = fixture();
  const dw = readSettings(f).sandbox.filesystem.denyWrite;
  for (const p of OPEN_DENY_WRITE) assert.ok(dw.includes(p), p);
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
    // Basenames, case (APFS is case-insensitive) and wrappers.
    '/usr/bin/../../bin/ps eww',
    'PS eww',
    '/bin/Ps -E',
    'env ps eww',
    '/usr/bin/env ps eww',
    'command ps eww',
    'exec ps eww',
    'nice -n 5 ps eww',
    // Arguments the guard can't see: from stdin, or computed.
    'echo eww | xargs ps',
    'xargs ps < flags.txt',
    'ps $(echo eww)',
    'ps "$FLAGS"',
    // A computed command name with a ps token in the text.
    '$(echo ps) eww',
    '`echo ps` eww',
    '"$P" eww; P=ps',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell text
    '${CMD:-ps} eww',
    "env -S 'ps eww'",
    'bash -c "$(echo ps) eww"',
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
    'ps -o pid= -p "$PID"',
    // A computed name without a ps token, and ps that is not a word.
    '$(which node) --version',
    '"$EDITOR" notes.ps',
    'ls apps steps',
  ]) {
    assert.equal(check(f, bash(cmd, f.repo), os), null, cmd);
    assert.equal(check(f, bash(cmd, f.repo), null), null, `strict: ${cmd}`);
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
  // Project env files: kept out of context even with a healthy sandbox.
  writeFileSync(join(f.repo, '.env.local'), 'FAKE_KEY=fake-value-0502\n');
  for (const envCall of [
    bash('cat .env.local', f.repo),
    { session_id: 's1', tool_name: 'Read', tool_input: { file_path: '.env.local' }, cwd: f.repo },
  ]) {
    const out = JSON.parse(runGuard(f, envCall));
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /robin secret check/);
  }
  assert.equal(runGuard(f, bash('ls -la .env.local', f.repo)), '', 'naming it is fine');
  // One missing denyRead entry: strict again.
  const s = readSettings(f);
  s.sandbox.filesystem.denyRead.pop();
  writeSettings(f, s);
  const strict = JSON.parse(runGuard(f, call));
  assert.equal(strict.hookSpecificOutput.permissionDecision, 'deny');
});
