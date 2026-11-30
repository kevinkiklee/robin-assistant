// `robin secret install --sandbox`: merge, re-install, uninstall, dry run and
// drift. Temp HOME and temp user-data only; every value here is fake.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { secretsHygieneInvariant } from '../../kernel/invariants/builtins/secrets-hygiene.ts';
import { runSecretCommand } from '../../surfaces/cli/secret.ts';
import {
  installSecretHooks,
  installSecretSandbox,
  refreshSecretSandbox,
  SANDBOX_FIX_HINT,
  sandboxSidecarPath,
  secretSandboxProblems,
  uninstallSecretSandbox,
} from './install.ts';
import { installRuleFile } from './rule-file.ts';
import { secretsPaths } from './store.ts';

const VAULT_VALUE = 'spk_fake_vault_value_0001';
const DELIVERED_VALUE = 'spk_fake_delivered_0002';
const LISTED_VALUE = 'fake-pem-body-0003';
const ENV_VALUE = 'settings_env_value_0004';

/** A user's settings with their own deny rules and sandbox entries. */
const USER_SETTINGS = {
  model: 'x',
  env: { FAKE_FLAG: ENV_VALUE },
  hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'true', timeout: 5 }] }] },
  permissions: { allow: ['Bash(ls *)'], deny: ['Read(~/.ssh/**)'] },
  sandbox: {
    network: { allowedDomains: ['example.org'] },
    filesystem: { denyRead: ['~/.aws/credentials'], allowWrite: ['/tmp/build'] },
    excludedCommands: ['docker *'],
  },
};

interface Fx {
  root: string;
  home: string;
  userData: string;
  distRoot: string;
  settingsPath: string;
  secretsDir: string;
  listedFile: string;
  listedDir: string;
  envLocal: string;
  original: string;
}

function fixture(settings: unknown = USER_SETTINGS): Fx {
  const root = mkdtempSync(join(tmpdir(), 'robin-sandbox-'));
  const home = join(root, 'home');
  const userData = join(root, 'ud');
  const distRoot = join(root, 'repo', 'dist');
  mkdirSync(join(home, '.claude'), { recursive: true });
  const sp = secretsPaths(userData);
  const secretsDir = join(userData, 'config', 'secrets');
  mkdirSync(secretsDir, { recursive: true });
  mkdirSync(join(userData, 'state', 'runtime'), { recursive: true });
  writeFileSync(sp.vault, `SPK_FAKE_TOKEN=${VAULT_VALUE}\n`, { mode: 0o600 });
  const listedFile = join(root, 'other', 'key.pem');
  const listedDir = join(root, 'keys');
  mkdirSync(join(root, 'other'), { recursive: true });
  mkdirSync(listedDir, { recursive: true });
  writeFileSync(listedFile, LISTED_VALUE);
  writeFileSync(join(listedDir, 'a.pem'), LISTED_VALUE);
  writeFileSync(sp.redactFiles, `${listedFile}\n${listedDir}\n`);
  const envLocal = join(root, 'proj', '.env.local');
  mkdirSync(join(root, 'proj'), { recursive: true });
  writeFileSync(envLocal, `APP_KEY=${DELIVERED_VALUE}\n`, { mode: 0o600 });
  writeDeliveries(userData, [envLocal]);
  const settingsPath = join(home, '.claude', 'settings.json');
  const original = JSON.stringify(settings, null, 2);
  if (settings !== undefined) writeFileSync(settingsPath, original);
  return {
    root,
    home,
    userData,
    distRoot,
    settingsPath,
    secretsDir,
    listedFile,
    listedDir,
    envLocal,
    original,
  };
}

function writeDeliveries(userData: string, envLocals: string[]): void {
  writeFileSync(
    secretsPaths(userData).deliveries,
    JSON.stringify({
      SPK_FAKE_TOKEN: envLocals.map((path) => ({ kind: 'env-local', path, var: 'APP_KEY' })),
    }),
  );
}

const opts = (f: Fx) => ({ home: f.home, userData: f.userData, distRoot: f.distRoot });

// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary settings JSON
const read = (f: Fx): any => JSON.parse(readFileSync(f.settingsPath, 'utf8'));

test('install --sandbox: merges, keeps every other key and the user entries as they were', () => {
  const f = fixture();
  installSecretSandbox(opts(f));
  const s = read(f);
  const before = JSON.parse(f.original);
  for (const k of ['model', 'env', 'hooks']) assert.deepEqual(s[k], before[k]);
  assert.deepEqual(s.permissions.allow, before.permissions.allow);
  assert.equal(s.permissions.deny[0], 'Read(~/.ssh/**)');
  assert.deepEqual(s.sandbox.network, before.sandbox.network);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, ['/tmp/build']);
  assert.equal(s.sandbox.filesystem.denyRead[0], '~/.aws/credentials');
  assert.equal(s.sandbox.excludedCommands[0], 'docker *');
  assert.equal(s.sandbox.enabled, true);
  assert.equal(s.sandbox.allowUnsandboxedCommands, false);
  assert.equal(s.sandbox.failIfUnavailable, true);

  const denyRead: string[] = s.sandbox.filesystem.denyRead;
  const sp = secretsPaths(f.userData);
  for (const p of [
    f.secretsDir,
    f.listedFile,
    f.listedDir,
    f.envLocal,
    sp.deliveries,
    sp.window,
    sp.armSession,
    sp.op,
    sp.scriptsDir,
  ]) {
    assert.ok(denyRead.includes(resolve(p)), `denyRead covers ${p}`);
  }
  // The secrets dir covers its files; no separate vault entry.
  assert.equal(denyRead.includes(sp.vault), false);
  assert.equal(new Set(denyRead).size, denyRead.length, 'no duplicates');
  assert.ok(s.permissions.deny.includes(`Read(/${f.secretsDir}/**)`));
  assert.ok(s.permissions.deny.includes(`Read(/${f.envLocal})`));
  assert.ok(existsSync(sandboxSidecarPath(f.userData)));
});

test('install --sandbox: excludedCommands lists Robin CLI forms', () => {
  const f = fixture();
  installSecretSandbox(opts(f));
  const ex: string[] = read(f).sandbox.excludedCommands;
  assert.ok(ex.includes('robin *'));
  assert.ok(ex.includes(`node ${f.distRoot}/surfaces/cli/index.js *`));
});

test('re-install with a changed protected set replaces only Robin entries', () => {
  const f = fixture();
  installSecretSandbox(opts(f));
  const first = read(f);
  // A new delivery, and the single file dropped from the redact list.
  const newEnv = join(f.root, 'proj2', '.env.local');
  mkdirSync(join(f.root, 'proj2'));
  writeFileSync(newEnv, `APP_KEY=${DELIVERED_VALUE}\n`);
  writeDeliveries(f.userData, [f.envLocal, newEnv]);
  writeFileSync(secretsPaths(f.userData).redactFiles, `${f.listedDir}\n`);
  installSecretSandbox(opts(f));
  const s = read(f);
  const denyRead: string[] = s.sandbox.filesystem.denyRead;
  assert.ok(denyRead.includes(newEnv));
  assert.equal(denyRead.includes(f.listedFile), false);
  assert.ok(denyRead.includes(f.listedDir));
  assert.equal(denyRead[0], '~/.aws/credentials');
  assert.equal(s.permissions.deny[0], 'Read(~/.ssh/**)');
  assert.equal(s.permissions.deny.includes(`Read(/${f.listedFile})`), false);
  assert.ok(s.permissions.deny.includes(`Read(/${newEnv})`));
  assert.equal(s.sandbox.excludedCommands.length, first.sandbox.excludedCommands.length);
  // Idempotent: a third run writes the same bytes.
  const bytes = readFileSync(f.settingsPath, 'utf8');
  installSecretSandbox(opts(f));
  assert.equal(readFileSync(f.settingsPath, 'utf8'), bytes);
});

test('uninstall --sandbox restores the user prior state exactly', () => {
  const f = fixture();
  installSecretSandbox(opts(f));
  installSecretSandbox(opts(f));
  const r = uninstallSecretSandbox({ home: f.home, userData: f.userData });
  assert.equal(r.removed, true);
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
  assert.equal(existsSync(sandboxSidecarPath(f.userData)), false);
  assert.equal(uninstallSecretSandbox({ home: f.home, userData: f.userData }).removed, false);
});

test('uninstall --sandbox: no prior sandbox or permissions leaves only the other keys', () => {
  const f = fixture({ model: 'x' });
  installSecretSandbox(opts(f));
  uninstallSecretSandbox({ home: f.home, userData: f.userData });
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
});

test('uninstall --sandbox: a user entry Robin also wanted stays, and prior booleans come back', () => {
  const settings = {
    sandbox: { enabled: false, allowUnsandboxedCommands: true, filesystem: { denyRead: [] } },
  };
  const f = fixture(settings);
  // The user already denies the delivered file themselves.
  const mine = JSON.parse(f.original);
  mine.sandbox.filesystem.denyRead.push(f.envLocal);
  const original = JSON.stringify(mine, null, 2);
  writeFileSync(f.settingsPath, original);
  installSecretSandbox(opts(f));
  const s = read(f);
  assert.equal(s.sandbox.filesystem.denyRead.filter((p: string) => p === f.envLocal).length, 1);
  uninstallSecretSandbox({ home: f.home, userData: f.userData });
  assert.equal(readFileSync(f.settingsPath, 'utf8'), original);
});

test('uninstall --sandbox: sandbox config the user added after install keeps enabled on', () => {
  const f = fixture({ model: 'x' });
  installSecretSandbox(opts(f));
  const s = read(f);
  s.sandbox.network = { allowedDomains: ['example.net'] };
  writeFileSync(f.settingsPath, JSON.stringify(s, null, 2));
  uninstallSecretSandbox({ home: f.home, userData: f.userData });
  const after = read(f);
  assert.equal(after.sandbox.enabled, true);
  assert.deepEqual(after.sandbox.network, { allowedDomains: ['example.net'] });
  assert.equal('allowUnsandboxedCommands' in after.sandbox, false);
  assert.equal('filesystem' in after.sandbox, false);
  assert.equal('permissions' in after, false);
});

test('install --sandbox --dry-run (CLI) writes nothing and prints paths, never contents', async () => {
  const f = fixture();
  const lines: string[] = [];
  const code = await runSecretCommand(['install', '--sandbox', '--dry-run'], {
    home: f.home,
    userData: f.userData,
    distRoot: f.distRoot,
    out: (s) => lines.push(s),
  });
  const out = lines.join('\n');
  assert.equal(code, 0);
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
  assert.equal(existsSync(sandboxSidecarPath(f.userData)), false);
  assert.match(out, /dry run: nothing written/);
  assert.match(out, /~ sandbox\.enabled: \(unset\) -> true/);
  assert.ok(out.includes(JSON.stringify(f.envLocal)));
  assert.ok(out.includes('"robin *"'));
  for (const v of [VAULT_VALUE, DELIVERED_VALUE, LISTED_VALUE, ENV_VALUE, 'FAKE_FLAG']) {
    assert.equal(out.includes(v), false, `no ${v} in the printout`);
  }
  // The user's own entries aren't shown: only the keys Robin changes.
  assert.equal(out.includes('~/.aws/credentials'), false);
  assert.equal(out.includes('docker *'), false);
});

test('--dry-run without --sandbox is a usage error', async () => {
  const f = fixture();
  const code = await runSecretCommand(['install', '--dry-run'], {
    home: f.home,
    userData: f.userData,
    distRoot: f.distRoot,
    out: () => {},
  });
  assert.equal(code, 2);
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
});

test('install --sandbox: a corrupt settings.json throws, unchanged, without quoting it', () => {
  const f = fixture();
  const corrupt = `{ "env": { "FAKE_FLAG": "${ENV_VALUE}" `;
  writeFileSync(f.settingsPath, corrupt);
  assert.throws(
    () => installSecretSandbox(opts(f)),
    (e: Error) => /not valid JSON/.test(e.message) && !e.message.includes(ENV_VALUE),
  );
  assert.equal(readFileSync(f.settingsPath, 'utf8'), corrupt);
  assert.equal(existsSync(sandboxSidecarPath(f.userData)), false);
});

test('install --sandbox: a non-array denyRead is refused, not clobbered', () => {
  const f = fixture({ sandbox: { filesystem: { denyRead: '~/.aws' } } });
  assert.throws(() => installSecretSandbox(opts(f)), /not an array/);
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
});

test('refresh after a new delivery: only when --sandbox is installed, only on change', () => {
  const f = fixture();
  assert.equal(refreshSecretSandbox({ home: f.home, userData: f.userData }), null);
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
  installSecretSandbox(opts(f));
  const bytes = readFileSync(f.settingsPath, 'utf8');
  assert.equal(refreshSecretSandbox({ home: f.home, userData: f.userData })?.dryRun, true);
  assert.equal(readFileSync(f.settingsPath, 'utf8'), bytes);
  const newEnv = join(f.root, 'proj', 'other.env.local');
  writeDeliveries(f.userData, [f.envLocal, newEnv]);
  const r = refreshSecretSandbox({ home: f.home, userData: f.userData });
  assert.equal(r?.dryRun, false);
  assert.ok(read(f).sandbox.filesystem.denyRead.includes(newEnv));
  // The recorded dist root is kept, not replaced by the caller's.
  assert.ok(
    read(f).sandbox.excludedCommands.includes(`node ${f.distRoot}/surfaces/cli/index.js *`),
  );
});

test('set --to (CLI) refreshes an installed --sandbox for the new file', async () => {
  const f = fixture();
  installSecretSandbox(opts(f));
  const target = join(f.root, 'proj3', '.env.local');
  mkdirSync(join(f.root, 'proj3'));
  const lines: string[] = [];
  const code = await runSecretCommand(['set', 'SPK_FAKE_TOKEN', '--to', target], {
    home: f.home,
    userData: f.userData,
    distRoot: f.distRoot,
    env: {},
    launchctlGetenv: () => undefined,
    git: () => ({ status: 128, stdout: '', stderr: 'fatal: not a git repository' }),
    restartDaemon: async () => true,
    out: (s) => lines.push(s),
  });
  assert.equal(code, 0, lines.join('\n'));
  assert.match(lines.join('\n'), /sandbox: read-deny rules refreshed/);
  assert.ok(read(f).sandbox.filesystem.denyRead.includes(target));
});

test('doctor (secrets.hygiene) flags sandbox drift and repair fixes it', async () => {
  const f = fixture();
  installSecretHooks({ ...opts(f), nodeBin: process.execPath, distRoot: builtDist(f) });
  installRuleFile(f.home);
  const inv = secretsHygieneInvariant({
    userData: f.userData,
    home: f.home,
    env: {},
    nodeBin: process.execPath,
    distRoot: join(f.root, 'built'),
  });
  assert.equal(secretSandboxProblems({ home: f.home, userData: f.userData }), null);
  installSecretSandbox(opts(f));
  assert.deepEqual(secretSandboxProblems({ home: f.home, userData: f.userData }), []);
  assert.equal((await inv.check()).ok, true);
  // A delivery recorded behind install's back.
  writeDeliveries(f.userData, [f.envLocal, join(f.root, 'proj', 'late.env.local')]);
  const r = await inv.check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /[1-9]\d* missing, 0 stale/);
  assert.ok((r.message ?? '').includes(SANDBOX_FIX_HINT));
  await inv.repair?.();
  assert.equal((await inv.check()).ok, true);
});

function builtDist(f: Fx): string {
  const dist = join(f.root, 'built');
  const dir = join(dist, 'lib', 'secrets', 'hooks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'guard.js'), '');
  writeFileSync(join(dir, 'post-tool.js'), '');
  return dist;
}
