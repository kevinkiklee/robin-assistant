// `robin secret install --sandbox`: merge, re-install, uninstall, dry run and
// drift. Temp HOME and temp user-data only; every value here is fake.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { secretsHygieneInvariant } from '../../kernel/invariants/builtins/secrets-hygiene.ts';
import { runSecretCommand } from '../../surfaces/cli/secret.ts';
import { loadProtectedPaths } from './hooks/guard-paths.ts';
import { isProtectedAccess, SCRIPTS_WRITE_REASON } from './hooks/guard-policy.ts';
import {
  formatSandboxChanges,
  installSecretHooks,
  installSecretSandbox,
  OPEN_DENY_WRITE,
  refreshSecretSandbox,
  SANDBOX_FIX_HINT,
  sandboxSidecarPath,
  secretSandboxProblems,
  uninstallSecretSandbox,
} from './install.ts';
import { PROJECT_ENV_READ_DENY } from './project-env.ts';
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

const opts = (f: Fx) => ({ home: f.home, userData: f.userData });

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
  assert.deepEqual(s.sandbox.network.allowedDomains, before.sandbox.network.allowedDomains);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, ['/tmp/build', '~/']);
  assert.equal(s.sandbox.network.allowLocalBinding, true);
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
    sp.sandboxRecord,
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

test("install --sandbox: excludes robin only, and removes an older install's exclusions", () => {
  const f = fixture();
  installSecretSandbox(opts(f));
  assert.deepEqual(read(f).sandbox.excludedCommands, ['docker *', 'robin *']);
  // An earlier install recorded git and node exclusions.
  const s = read(f);
  const legacy = [
    'git push *',
    'git pull *',
    'git fetch *',
    `node ${f.distRoot}/surfaces/cli/index.js *`,
  ];
  s.sandbox.excludedCommands.push(...legacy);
  writeFileSync(f.settingsPath, JSON.stringify(s, null, 2));
  const rec = JSON.parse(readFileSync(sandboxSidecarPath(f.userData), 'utf8'));
  rec.added.excludedCommands = [...rec.added.excludedCommands, ...legacy];
  writeFileSync(sandboxSidecarPath(f.userData), JSON.stringify(rec));
  installSecretSandbox(opts(f));
  assert.deepEqual(read(f).sandbox.excludedCommands, ['docker *', 'robin *']);
});

test('re-install and uninstall remove a denyWrite path an older install wrote, so enabled goes back', () => {
  const f = fixture({ model: 'x' });
  installSecretSandbox(opts(f));
  // An earlier install wrote `~/.ssh/config`; a later one denies all of `~/.ssh`.
  const s = read(f);
  s.sandbox.filesystem.denyWrite.push('~/.ssh/config');
  writeFileSync(f.settingsPath, JSON.stringify(s, null, 2));
  const rec = JSON.parse(readFileSync(sandboxSidecarPath(f.userData), 'utf8'));
  rec.added.denyWrite = [...rec.added.denyWrite, '~/.ssh/config'];
  writeFileSync(sandboxSidecarPath(f.userData), JSON.stringify(rec));
  // Uninstall straight from that record.
  uninstallSecretSandbox({ home: f.home, userData: f.userData });
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
  // And via a re-install first, which must not orphan it.
  installSecretSandbox(opts(f));
  const s2 = read(f);
  s2.sandbox.filesystem.denyWrite.push('~/.ssh/config');
  writeFileSync(f.settingsPath, JSON.stringify(s2, null, 2));
  const rec2 = JSON.parse(readFileSync(sandboxSidecarPath(f.userData), 'utf8'));
  rec2.added.denyWrite = [...rec2.added.denyWrite, '~/.ssh/config'];
  writeFileSync(sandboxSidecarPath(f.userData), JSON.stringify(rec2));
  installSecretSandbox(opts(f));
  assert.equal(read(f).sandbox.filesystem.denyWrite.includes('~/.ssh/config'), false);
  uninstallSecretSandbox({ home: f.home, userData: f.userData });
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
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
  // The dropped file is outside user-data, so it isn't of Robin's removable
  // shape: it stays denied (fail-safe) and is reported as kept.
  assert.ok(denyRead.includes(f.listedFile));
  assert.ok(denyRead.includes(f.listedDir));
  assert.equal(denyRead[0], '~/.aws/credentials');
  assert.equal(s.permissions.deny[0], 'Read(~/.ssh/**)');
  assert.ok(s.permissions.deny.includes(`Read(/${f.listedFile})`));
  assert.ok(s.permissions.deny.includes(`Read(/${newEnv})`));
  assert.deepEqual(s.sandbox.excludedCommands, first.sandbox.excludedCommands);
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

test('install --sandbox: writes no project env Read() rules (they would feed the sandbox read-deny)', () => {
  const settings = { permissions: { deny: ['Read(~/.ssh/**)', 'Read(~/**/.env)'] } };
  const f = fixture(settings);
  installSecretSandbox(opts(f));
  const deny: string[] = read(f).permissions.deny;
  for (const r of PROJECT_ENV_READ_DENY) {
    if (r === 'Read(~/**/.env)') continue;
    assert.ok(!deny.includes(r), `no ${r}`);
  }
  assert.equal(deny[1], 'Read(~/**/.env)', 'the user rule stays where it was');
  const denyRead: string[] = read(f).sandbox.filesystem.denyRead;
  assert.ok(!denyRead.some((p) => /\*\*\/\.env/.test(p)));
  assert.deepEqual(secretSandboxProblems(opts(f)), []);
});

test('install --sandbox: a re-install removes env Read() rules an earlier version added', () => {
  const settings = { permissions: { deny: ['Read(~/.ssh/**)', 'Read(~/**/.env)'] } };
  const f = fixture(settings);
  installSecretSandbox(opts(f));
  // Simulate the earlier version: its env rules in settings and recorded as Robin's.
  const s = read(f);
  const legacy = PROJECT_ENV_READ_DENY.filter((r) => r !== 'Read(~/**/.env)');
  s.permissions.deny.push(...legacy);
  writeFileSync(f.settingsPath, JSON.stringify(s));
  const sidecarPath = sandboxSidecarPath(f.userData);
  const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  sidecar.added.deny.push(...legacy);
  writeFileSync(sidecarPath, JSON.stringify(sidecar));
  installSecretSandbox(opts(f));
  const deny: string[] = read(f).permissions.deny;
  for (const r of legacy) assert.ok(!deny.includes(r), `removed ${r}`);
  assert.ok(deny.includes('Read(~/**/.env)'), "the user's own rule stays");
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

test('the private-scan host cache is write-protected but stays readable', () => {
  const f = fixture();
  const sp = secretsPaths(f.userData);
  mkdirSync(sp.scanTermsDir, { recursive: true });
  writeFileSync(sp.scanTerms, '{"version":1,"hosts":[]}\n');
  const pp = loadProtectedPaths(sp);
  const dir = resolve(sp.scanTermsDir);
  const cache = resolve(sp.scanTerms);
  assert.equal(dirname(cache), dir, 'the cache lives in its own dir');
  assert.ok(pp.locked?.has(dir), 'locked');
  assert.ok(pp.lockedReadable?.has(dir), 'marked readable');
  assert.ok(!pp.exact.has(cache) && !pp.dirs.has(dir), 'not read-protected');
  // Guard: every write tool and a shell write into the dir (the cache, or a
  // planted temp file or symlink) are refused; the Read tool is not.
  for (const tool_input of [
    { file_path: sp.scanTerms, content: '{}' },
    { file_path: sp.scanTerms, old_string: '[]', new_string: '["x"]' },
    { file_path: join(dir, '.private-scan-terms.json.tmp-1'), content: '' },
  ]) {
    for (const tool_name of ['Write', 'Edit']) {
      assert.equal(
        isProtectedAccess({ session_id: 's1', tool_name, tool_input }, pp),
        SCRIPTS_WRITE_REASON,
        tool_name,
      );
    }
  }
  for (const command of [`: > ${cache}`, `ln -s /etc/hosts ${dir}/.x.tmp-1`]) {
    const bash = { session_id: 's1', tool_name: 'Bash', tool_input: { command } };
    assert.equal(isProtectedAccess(bash, pp), SCRIPTS_WRITE_REASON, command);
  }
  const readCall = { session_id: 's1', tool_name: 'Read', tool_input: { file_path: cache } };
  assert.equal(isProtectedAccess(readCall, pp), null);

  // Sandbox: the dir (cache and temp files) gets denyWrite only — no denyRead
  // entry and no Read() rule.
  installSecretSandbox(opts(f));
  const s = read(f);
  assert.ok(s.sandbox.filesystem.denyWrite.includes(dir));
  assert.ok(!s.sandbox.filesystem.denyRead.some((p: string) => p.includes('scan-terms')));
  assert.ok(!s.permissions.deny.some((r: string) => r.includes('private-scan-terms')));
  // And it never counts as drift.
  assert.deepEqual(secretSandboxProblems({ home: f.home, userData: f.userData }), []);
});

test('the sidecar is protected: guard (exact + locked), denyRead, denyWrite, Read rule', () => {
  const f = fixture();
  const sp = secretsPaths(f.userData);
  const pp = loadProtectedPaths(sp);
  assert.ok(pp.exact.has(resolve(sp.sandboxRecord)));
  assert.ok(pp.locked?.has(resolve(sp.sandboxRecord)));
  const write = {
    session_id: 's1',
    tool_name: 'Write',
    tool_input: { file_path: sp.sandboxRecord, content: '{}' },
  };
  assert.equal(isProtectedAccess(write, pp), SCRIPTS_WRITE_REASON);

  installSecretSandbox(opts(f));
  const s = read(f);
  assert.ok(s.sandbox.filesystem.denyRead.includes(sp.sandboxRecord));
  assert.ok(s.permissions.deny.includes(`Read(/${sp.sandboxRecord})`));
  // denyWrite: the same set as denyRead, delivered files and listed files included.
  const denyWrite: string[] = s.sandbox.filesystem.denyWrite;
  for (const p of [
    f.secretsDir,
    sp.sandboxRecord,
    sp.deliveries,
    sp.scriptsDir,
    f.envLocal,
    f.listedFile,
  ]) {
    assert.ok(denyWrite.includes(resolve(p)), `denyWrite covers ${p}`);
  }
  const robinDenyRead = s.sandbox.filesystem.denyRead.filter(
    (p: string) => p !== '~/.aws/credentials',
  );
  // Open mode adds the startup and trust-anchor paths on top of the protected
  // set; the write-only host cache is the one entry with no denyRead twin.
  assert.deepEqual(
    denyWrite
      .filter((p) => !OPEN_DENY_WRITE.includes(p) && !p.endsWith('/state/runtime/scan-terms'))
      .sort(),
    robinDenyRead.sort(),
  );
  for (const p of OPEN_DENY_WRITE) assert.ok(denyWrite.includes(p), p);
});

test('a tampered sidecar naming the user entries removes none of them', () => {
  const f = fixture();
  installSecretSandbox(opts(f));
  const rec = JSON.parse(readFileSync(sandboxSidecarPath(f.userData), 'utf8'));
  rec.added.denyRead.push('~/.aws/credentials', '/etc/hosts');
  rec.added.deny.push('Read(~/.ssh/**)', 'Read(//etc/hosts)');
  rec.added.excludedCommands = ['docker *'];
  writeFileSync(sandboxSidecarPath(f.userData), JSON.stringify(rec));
  // The user also has the absolute ones.
  const s = read(f);
  s.sandbox.filesystem.denyRead.push('/etc/hosts');
  s.permissions.deny.push('Read(//etc/hosts)');
  writeFileSync(f.settingsPath, JSON.stringify(s, null, 2));

  const r = installSecretSandbox(opts(f));
  const after = read(f);
  for (const e of ['~/.aws/credentials', '/etc/hosts']) {
    assert.ok(after.sandbox.filesystem.denyRead.includes(e), e);
  }
  for (const e of ['Read(~/.ssh/**)', 'Read(//etc/hosts)']) {
    assert.ok(after.permissions.deny.includes(e), e);
  }
  assert.ok(after.sandbox.excludedCommands.includes('docker *'));
  assert.ok(r.kept.includes('/etc/hosts'));

  // Uninstall with the same tampering: the user's entries survive too.
  const rec2 = JSON.parse(readFileSync(sandboxSidecarPath(f.userData), 'utf8'));
  rec2.added.denyRead.push('~/.aws/credentials', '/etc/hosts');
  rec2.added.deny.push('Read(~/.ssh/**)');
  writeFileSync(sandboxSidecarPath(f.userData), JSON.stringify(rec2));
  uninstallSecretSandbox({ home: f.home, userData: f.userData });
  const un = read(f);
  assert.ok(un.sandbox.filesystem.denyRead.includes('~/.aws/credentials'));
  assert.ok(un.sandbox.filesystem.denyRead.includes('/etc/hosts'));
  assert.ok(un.permissions.deny.includes('Read(~/.ssh/**)'));
  assert.ok(un.sandbox.excludedCommands.includes('docker *'));
  assert.deepEqual(un.sandbox.filesystem.allowWrite, ['/tmp/build']);
});

test('a sidecar that is not a record of string lists is refused', () => {
  const f = fixture();
  installSecretSandbox(opts(f));
  const rec = JSON.parse(readFileSync(sandboxSidecarPath(f.userData), 'utf8'));
  rec.added.denyRead = [{ path: '/x' }];
  writeFileSync(sandboxSidecarPath(f.userData), JSON.stringify(rec));
  const bytes = readFileSync(f.settingsPath, 'utf8');
  assert.throws(() => installSecretSandbox(opts(f)), /not a sandbox record/);
  assert.equal(readFileSync(f.settingsPath, 'utf8'), bytes);
});

test('paths with glob or escape characters stay denied and are FLAGGED, in install output and doctor', () => {
  const f = fixture();
  const odd = join(f.root, 'odd');
  mkdirSync(odd);
  const star = join(odd, 'k*y.pem');
  const bang = join(odd, 'a!b.pem');
  const brace = join(odd, '{x}.pem');
  const bracket = join(odd, '[slug].pem');
  for (const p of [star, bang, brace, bracket]) writeFileSync(p, LISTED_VALUE);
  writeFileSync(
    secretsPaths(f.userData).redactFiles,
    `${f.listedFile}\n${star}\n${bang}\n${brace}\n${bracket}\n`,
  );
  const r = installSecretSandbox(opts(f));
  const s = read(f);
  const denyRead: string[] = s.sandbox.filesystem.denyRead;
  const denyWrite: string[] = s.sandbox.filesystem.denyWrite;
  const deny: string[] = s.permissions.deny;
  for (const p of [star, bang, brace, bracket]) {
    // Never dropped: the sandbox entries are written as given.
    assert.ok(denyRead.includes(p), p);
    assert.ok(denyWrite.includes(p), p);
    // No Read() rule: the rule syntax would read the characters as a pattern.
    assert.equal(
      deny.some((d) => d.includes(p)),
      false,
      p,
    );
  }
  assert.deepEqual(r.flagged.slice().sort(), r.flagged.filter((x) => /[*!{[]/.test(x)).sort());
  const out = formatSandboxChanges(r).join('\n');
  for (const p of [star, bang, brace, bracket]) {
    const line = out.split('\n').find((l) => l.startsWith(`FLAGGED: ${JSON.stringify(p)}`)) ?? '';
    assert.match(line, /may also deny other paths; no Read\(\) rule/, p);
    assert.match(line, /rename it/);
  }
  assert.equal(out.includes('UNPROTECTED'), false);
  assert.equal(out.includes('still covers'), false);
  // The plain path has its rule.
  assert.ok(deny.includes(`Read(/${f.listedFile})`));

  const problems = secretSandboxProblems({ home: f.home, userData: f.userData }) ?? [];
  for (const p of [star, bang, brace, bracket]) {
    assert.ok(
      problems.some((l) => l.startsWith(`FLAGGED: ${JSON.stringify(p)}`)),
      p,
    );
  }
});

test('--strict-sandbox omits the home writes and local binding; switching modes cleans up', () => {
  const f = fixture({ sandbox: { network: { allowLocalBinding: false } } });
  installSecretSandbox({ ...opts(f), mode: 'strict' });
  let s = read(f);
  assert.equal('allowWrite' in s.sandbox.filesystem, false);
  assert.equal(s.sandbox.network.allowLocalBinding, false);
  // Strict: no exclusions and no startup-file denies.
  assert.equal('excludedCommands' in s.sandbox, false);
  assert.ok(s.sandbox.filesystem.denyWrite.length > 0);
  assert.equal(s.sandbox.filesystem.denyWrite.includes('~/.zshrc'), false);

  // Strict → open (the CLI's plain --sandbox): both appear.
  installSecretSandbox({ ...opts(f), mode: 'open' });
  s = read(f);
  assert.deepEqual(s.sandbox.filesystem.allowWrite, ['~/']);
  assert.equal(s.sandbox.network.allowLocalBinding, true);
  assert.deepEqual(s.sandbox.excludedCommands, ['robin *']);
  assert.ok(s.sandbox.filesystem.denyWrite.includes('~/.local/bin'));
  for (const p of ['~/.ssh', '~/.npmrc', '~/.config/pnpm', '~/.oh-my-zsh', '~/.p10k.zsh']) {
    assert.ok(s.sandbox.filesystem.denyWrite.includes(p), p);
  }

  // A refresh keeps the recorded mode.
  writeDeliveries(f.userData, [f.envLocal, join(f.root, 'proj', 'later.env.local')]);
  assert.equal(refreshSecretSandbox({ home: f.home, userData: f.userData })?.mode, 'open');

  // Open → strict: the home write goes and the user's prior binding value comes back.
  const r = installSecretSandbox({ ...opts(f), mode: 'strict' });
  s = read(f);
  assert.equal('allowWrite' in s.sandbox.filesystem, false);
  assert.equal(s.sandbox.network.allowLocalBinding, false);
  assert.equal('excludedCommands' in s.sandbox, false);
  assert.equal(s.sandbox.filesystem.denyWrite.includes('~/.local/bin'), false);
  assert.ok(
    r.flags.some((c) => c.key === 'sandbox.network.allowLocalBinding' && c.after === false),
  );

  uninstallSecretSandbox({ home: f.home, userData: f.userData });
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
});

test('dry run shows the open-mode keys', () => {
  const f = fixture({ model: 'x' });
  const out = formatSandboxChanges(installSecretSandbox({ ...opts(f), dryRun: true })).join('\n');
  assert.match(out, /mode: open/);
  assert.match(out, /~ sandbox\.network\.allowLocalBinding: \(unset\) -> true/);
  assert.match(out, /sandbox\.filesystem\.allowWrite:\n\+ {3}"~\/"/);
  assert.ok(out.includes('"robin *"'));
  assert.equal(out.includes('git push'), false);
  for (const p of [
    '~/.zshrc',
    '~/Library/LaunchAgents',
    '~/.claude',
    '~/.gitconfig',
    '~/.config/git',
    '~/.local/bin',
  ]) {
    assert.ok(out.includes(JSON.stringify(p)), p);
  }
  assert.equal(readFileSync(f.settingsPath, 'utf8'), f.original);
});

function builtDist(f: Fx): string {
  const dist = join(f.root, 'built');
  const dir = join(dist, 'lib', 'secrets', 'hooks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'guard.js'), '');
  writeFileSync(join(dir, 'post-tool.js'), '');
  return dist;
}
