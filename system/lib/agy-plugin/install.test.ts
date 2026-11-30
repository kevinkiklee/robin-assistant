import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DIST_MISSING_MESSAGE } from '../secrets/install.ts';
import {
  AGY_DEFAULT_SECRET_PRETOOL_MATCHER,
  AGY_NARROW_SECRET_PRETOOL_MATCHER,
  AGY_PLUGIN_NAME,
  agyPluginDir,
  agySecretGuardCommand,
  agySecretPostToolCommand,
  installAgyLifecycleHooks,
  installAgyMcp,
  installAgySecretHooks,
  resolveClients,
  uninstallAgyLifecycleHooks,
  uninstallAgySecretHooks,
} from './install.ts';

function fakeHome(): string {
  return mkdtempSync(join(tmpdir(), 'robin-agy-plugin-'));
}

function builtDist(distRoot: string): void {
  const dir = join(distRoot, 'lib', 'secrets', 'hooks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'guard.js'), '');
  writeFileSync(join(dir, 'post-tool.js'), '');
}

function stubHookScript(
  distRoot: string,
  script: 'guard.js' | 'post-tool.js',
  body: string,
): string {
  const dir = join(distRoot, 'lib', 'secrets', 'hooks');
  mkdirSync(dir, { recursive: true });
  const marker = join(distRoot, `ran-${script}`);
  writeFileSync(join(dir, script), body.replace('MARKER', JSON.stringify(marker)));
  return marker;
}

const ECHO_GUARD_STUB = `
import('node:fs').then((fs) => {
  fs.writeFileSync(
    MARKER,
    JSON.stringify({
      userData: process.env.ROBIN_USER_DATA_DIR ?? '',
      passthrough: process.env.ROBIN_AGY_PRETOOL_PASSTHROUGH ?? '',
    }),
  );
  process.stdout.write(fs.readFileSync(0));
});
`;

test('constants and agyPluginDir match expected values', () => {
  assert.equal(AGY_PLUGIN_NAME, 'robin');
  assert.equal(AGY_DEFAULT_SECRET_PRETOOL_MATCHER, '*');
  assert.equal(
    AGY_NARROW_SECRET_PRETOOL_MATCHER,
    'run_command|write_file|edit_file|.*chrome-devtools.*|.*claude-in-chrome.*|call_mcp_tool',
  );
  const home = '/tmp/example-home';
  assert.equal(agyPluginDir(home), join(home, '.gemini', 'config', 'plugins', 'robin'));
});

test('resolveClients handles omitted, explicit, and invalid values', () => {
  const homeWithoutGemini = fakeHome();
  const homeWithGemini = fakeHome();
  mkdirSync(join(homeWithGemini, '.gemini'), { recursive: true });

  assert.deepEqual(resolveClients(undefined, homeWithoutGemini), { claude: true, agy: false });
  assert.deepEqual(resolveClients(undefined, homeWithGemini), { claude: true, agy: true });
  assert.deepEqual(resolveClients('claude', homeWithGemini), { claude: true, agy: false });
  assert.deepEqual(resolveClients('agy', homeWithoutGemini), { claude: false, agy: true });
  assert.deepEqual(resolveClients('all', homeWithoutGemini), { claude: true, agy: true });

  assert.throws(() => resolveClients('invalid', homeWithGemini));
  assert.throws(() => resolveClients('', homeWithGemini));
});

test('installAgyMcp writes plugin.json and mcp_config.json without type field', () => {
  const home = fakeHome();
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-cli-'));
  const sysCli = join(root, 'system', 'surfaces', 'cli', 'index.ts');
  const distCli = join(root, 'dist', 'surfaces', 'cli', 'index.js');
  mkdirSync(join(root, 'system', 'surfaces', 'cli'), { recursive: true });
  mkdirSync(join(root, 'dist', 'surfaces', 'cli'), { recursive: true });
  writeFileSync(sysCli, '');
  writeFileSync(distCli, '#!/usr/bin/env node\n');

  const userDataDir = join(root, 'user-data');
  const nodeBin = '/custom/bin/node';

  const first = installAgyMcp({ home, command: sysCli, userDataDir, nodeBin });
  assert.equal(first.path, join(agyPluginDir(home), 'mcp_config.json'));
  assert.equal(first.replaced, false);

  const manifest = JSON.parse(readFileSync(join(agyPluginDir(home), 'plugin.json'), 'utf8'));
  assert.deepEqual(manifest, { name: 'robin' });

  const mcpConfig = JSON.parse(readFileSync(first.path, 'utf8'));
  assert.deepEqual(mcpConfig.mcpServers.core, {
    command: nodeBin,
    args: [distCli, 'mcp', 'core'],
    env: { ROBIN_USER_DATA_DIR: userDataDir },
  });
  assert.deepEqual(mcpConfig.mcpServers.extension, {
    command: nodeBin,
    args: [distCli, 'mcp', 'extension'],
    env: { ROBIN_USER_DATA_DIR: userDataDir },
  });
  assert.equal('robin' in mcpConfig.mcpServers, false);
  assert.equal('robin-extension' in mcpConfig.mcpServers, false);
  assert.equal('type' in mcpConfig.mcpServers.core, false);
  assert.equal('type' in mcpConfig.mcpServers.extension, false);

  const second = installAgyMcp({ home, command: sysCli, userDataDir, nodeBin });
  assert.equal(second.replaced, true);

  // Preserves unrelated mcpServers entries and cleans up legacy robin/robin-extension keys
  const cfgWithOther = JSON.parse(readFileSync(first.path, 'utf8'));
  cfgWithOther.mcpServers.other = { command: 'other-mcp', args: [] };
  cfgWithOther.mcpServers.robin = { command: 'old', args: [] };
  cfgWithOther.mcpServers['robin-extension'] = { command: 'old', args: [] };
  writeFileSync(first.path, JSON.stringify(cfgWithOther, null, 2));
  installAgyMcp({ home, command: sysCli, userDataDir, nodeBin });
  const afterOther = JSON.parse(readFileSync(first.path, 'utf8'));
  assert.deepEqual(afterOther.mcpServers.other, { command: 'other-mcp', args: [] });
  assert.equal('robin' in afterOther.mcpServers, false);
  assert.equal('robin-extension' in afterOther.mcpServers, false);
});

test('installAgyMcp throws when .ts entrypoint has no compiled dist sibling', () => {
  const home = fakeHome();
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-unbuilt-'));
  const sysCli = join(root, 'system', 'surfaces', 'cli', 'index.ts');
  mkdirSync(join(root, 'system', 'surfaces', 'cli'), { recursive: true });
  writeFileSync(sysCli, '');

  assert.throws(
    () => installAgyMcp({ home, command: sysCli, userDataDir: join(root, 'u') }),
    /pnpm build/,
  );
  assert.equal(existsSync(join(agyPluginDir(home), 'mcp_config.json')), false);
});

test('installAgyLifecycleHooks writes flat SessionStart, PreInvocation, Stop entries', () => {
  const home = fakeHome();
  const first = installAgyLifecycleHooks({ home, port: 49999 });
  assert.equal(first.path, join(agyPluginDir(home), 'hooks.json'));
  assert.equal(first.replaced, false);

  const manifest = JSON.parse(readFileSync(join(agyPluginDir(home), 'plugin.json'), 'utf8'));
  assert.deepEqual(manifest, { name: 'robin' });

  const hooks = JSON.parse(readFileSync(first.path, 'utf8'));
  const lifecycle = hooks['robin-lifecycle'];
  assert.ok(lifecycle);
  for (const [event, route] of [
    ['SessionStart', 'session_start'],
    ['PreInvocation', 'pre_invocation'],
    ['Stop', 'stop'],
  ] as const) {
    assert.ok(Array.isArray(lifecycle[event]));
    assert.equal(lifecycle[event].length, 1);
    const entry = lifecycle[event][0];
    assert.equal(entry.type, 'command');
    assert.equal('matcher' in entry, false);
    assert.ok(entry.command.startsWith('[ -z "$ROBIN_INTERNAL_SDK" ] || exit 0; '));
    assert.ok(entry.command.includes(`http://127.0.0.1:49999/hooks/agy/${route}`));
    assert.ok(entry.command.includes('--max-time 5'));
    assert.ok(entry.command.endsWith('|| true'));
  }

  const second = installAgyLifecycleHooks({ home });
  assert.equal(second.replaced, true);
  const updated = JSON.parse(readFileSync(second.path, 'utf8'));
  assert.ok(updated['robin-lifecycle'].SessionStart[0].command.includes('127.0.0.1:41273'));
});

test('installAgySecretHooks skips when compiled dist scripts are missing', () => {
  for (const missing of ['guard.js', 'post-tool.js']) {
    const home = fakeHome();
    const distRoot = mkdtempSync(join(tmpdir(), 'robin-agy-dist-'));
    builtDist(distRoot);
    rmSync(join(distRoot, 'lib', 'secrets', 'hooks', missing));

    const r = installAgySecretHooks({
      home,
      distRoot,
      userData: join(home, 'u'),
      nodeBin: '/usr/bin/false',
    });
    assert.equal(r.skipped, 'dist-missing');
    assert.equal(r.replaced, false);
    assert.equal(r.message, DIST_MISSING_MESSAGE);
    assert.equal(existsSync(join(agyPluginDir(home), 'hooks.json')), false);
  }
});

test('installAgySecretHooks and uninstallAgyLifecycleHooks preserve sibling sections', () => {
  const home = fakeHome();
  const distRoot = mkdtempSync(join(tmpdir(), 'robin-agy-dist-'));
  const userData = join(home, 'user-data');
  builtDist(distRoot);

  installAgyLifecycleHooks({ home });
  const r = installAgySecretHooks({
    home,
    distRoot,
    userData,
    nodeBin: '/usr/bin/false',
    matcher: AGY_NARROW_SECRET_PRETOOL_MATCHER,
    passthrough: 'ask',
  });
  assert.equal(r.replaced, false);
  assert.equal(r.skipped, undefined);

  const hooks = JSON.parse(readFileSync(r.path, 'utf8'));
  assert.ok(hooks['robin-lifecycle'], 'existing robin-lifecycle must be preserved');
  const secrets = hooks['robin-secrets'];
  assert.equal(secrets.PreToolUse.length, 1);
  assert.equal(secrets.PreToolUse[0].matcher, AGY_NARROW_SECRET_PRETOOL_MATCHER);
  assert.equal(secrets.PreToolUse[0].hooks[0].timeout, 10);
  assert.equal('onFailure' in secrets.PreToolUse[0].hooks[0], false);
  assert.ok(secrets.PreToolUse[0].hooks[0].command.includes('ROBIN_AGY_PRETOOL_PASSTHROUGH=ask'));
  assert.equal(secrets.PostToolUse.length, 1);
  assert.equal(secrets.PostToolUse[0].matcher, '*');
  assert.equal(secrets.PostToolUse[0].hooks[0].timeout, 10);

  const r2 = installAgySecretHooks({ home, distRoot, userData, nodeBin: '/usr/bin/false' });
  assert.equal(r2.replaced, true);
  const hooks2 = JSON.parse(readFileSync(r2.path, 'utf8'));
  assert.equal(hooks2['robin-secrets'].PreToolUse[0].matcher, '*');

  const unLife = uninstallAgyLifecycleHooks({ home });
  assert.equal(unLife.replaced, true);
  const afterUnLife = JSON.parse(readFileSync(unLife.path, 'utf8'));
  assert.equal(afterUnLife['robin-lifecycle'], undefined);
  assert.ok(afterUnLife['robin-secrets'], 'robin-secrets must survive lifecycle uninstall');

  const unSec = uninstallAgySecretHooks({ home });
  assert.equal(unSec.replaced, true);
  assert.equal(uninstallAgySecretHooks({ home }).replaced, false);
});

test('uninstallAgySecretHooks returns unreadable when hooks.json is corrupt', () => {
  const home = fakeHome();
  mkdirSync(agyPluginDir(home), { recursive: true });
  const hooksPath = join(agyPluginDir(home), 'hooks.json');
  writeFileSync(hooksPath, '{ not valid json');

  const r = uninstallAgySecretHooks({ home });
  assert.equal(r.unreadable, true);
  assert.equal(r.replaced, false);
  assert.equal(readFileSync(hooksPath, 'utf8'), '{ not valid json');
});

test('installAgySecretHooks refuses paths containing quote, newline, or $', () => {
  const home = fakeHome();
  const distRoot = mkdtempSync(join(tmpdir(), 'robin-agy-badpath-'));
  builtDist(distRoot);
  for (const bad of ["/tmp/it's", '/tmp/a\nb', '/tmp/$HOME']) {
    assert.throws(() =>
      installAgySecretHooks({ home, distRoot, userData: bad, nodeBin: '/usr/bin/false' }),
    );
    assert.throws(() =>
      installAgySecretHooks({ home, distRoot, userData: join(home, 'u'), nodeBin: bad }),
    );
  }
  assert.equal(existsSync(join(agyPluginDir(home), 'hooks.json')), false);
});

test('agySecretGuardCommand fast-path and passthrough behavior', () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-cmd-'));
  const distRoot = join(root, 'dist');
  const userData = join(root, 'user-data');
  mkdirSync(join(userData, 'state', 'runtime'), { recursive: true });
  const marker = stubHookScript(distRoot, 'guard.js', ECHO_GUARD_STUB);
  const paths = { nodeBin: process.execPath, distRoot, userData };
  const lsPayload = JSON.stringify({
    toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'ls' } },
  });

  // empty passthrough: fast-path exits 0 with empty stdout and skips node
  const rEmpty = spawnSync('/bin/sh', ['-c', agySecretGuardCommand(paths)], {
    input: lsPayload,
    encoding: 'utf8',
  });
  assert.equal(rEmpty.status, 0);
  assert.equal(rEmpty.stdout, '');
  assert.equal(existsSync(marker), false);

  // ask passthrough: fast-path prints {"decision":"ask"} and exits 0 without running node
  const rAsk = spawnSync('/bin/sh', ['-c', agySecretGuardCommand(paths, { passthrough: 'ask' })], {
    input: lsPayload,
    encoding: 'utf8',
  });
  assert.equal(rAsk.status, 0);
  assert.deepEqual(JSON.parse(rAsk.stdout), { decision: 'ask' });
  assert.equal(existsSync(marker), false);

  // arm call reaches node with ROBIN_AGY_PRETOOL_PASSTHROUGH=ask when passthrough='ask'
  const armPayload = JSON.stringify({
    toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'robin secret arm --tab 1' } },
  });
  const rArm = spawnSync('/bin/sh', ['-c', agySecretGuardCommand(paths, { passthrough: 'ask' })], {
    input: armPayload,
    encoding: 'utf8',
  });
  assert.equal(rArm.status, 0);
  assert.equal(rArm.stdout, armPayload);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), {
    userData,
    passthrough: 'ask',
  });

  // ROBIN_INTERNAL_SDK=1 skips node even when a window exists
  rmSync(marker);
  writeFileSync(join(userData, 'state', 'runtime', 'secret-window.json'), '{}');
  const rSdk = spawnSync('/bin/sh', ['-c', agySecretGuardCommand(paths)], {
    input: lsPayload,
    encoding: 'utf8',
    env: { ...process.env, ROBIN_INTERNAL_SDK: '1' },
  });
  assert.equal(rSdk.status, 0);
  assert.equal(rSdk.stdout, '');
  assert.equal(existsSync(marker), false);

  // node failure while window open prints {"decision":"deny",...} and exits 0
  stubHookScript(distRoot, 'guard.js', 'process.exit(1);');
  const rFail = spawnSync('/bin/sh', ['-c', agySecretGuardCommand(paths)], {
    input: lsPayload,
    encoding: 'utf8',
    env: { ...process.env, ROBIN_INTERNAL_SDK: '' },
  });
  assert.equal(rFail.status, 0);
  const parsedDeny = JSON.parse(rFail.stdout);
  assert.equal(parsedDeny.decision, 'deny');
  assert.match(parsedDeny.reason, /secret guard failed/i);
});

test('agySecretPostToolCommand skips on ROBIN_INTERNAL_SDK=1 and emits {}', () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-post-'));
  const distRoot = join(root, 'dist');
  const userData = join(root, 'user-data');
  const marker = stubHookScript(
    distRoot,
    'post-tool.js',
    `import('node:fs').then((fs) => { fs.writeFileSync(MARKER, 'ran'); process.stdout.write('{}'); });`,
  );
  const cmd = agySecretPostToolCommand({ nodeBin: process.execPath, distRoot, userData });

  const rSdk = spawnSync('/bin/sh', ['-c', cmd], {
    input: '{}',
    encoding: 'utf8',
    env: { ...process.env, ROBIN_INTERNAL_SDK: '1' },
  });
  assert.equal(rSdk.status, 0);
  assert.deepEqual(JSON.parse(rSdk.stdout), {});
  assert.equal(existsSync(marker), false);

  const rNormal = spawnSync('/bin/sh', ['-c', cmd], {
    input: '{}',
    encoding: 'utf8',
    env: { ...process.env, ROBIN_INTERNAL_SDK: '' },
  });
  assert.equal(rNormal.status, 0);
  assert.deepEqual(JSON.parse(rNormal.stdout), {});
  assert.equal(existsSync(marker), true);
});

test('ensurePluginManifest repairs plugin.json when name !== robin', () => {
  const home = fakeHome();
  mkdirSync(agyPluginDir(home), { recursive: true });
  const manifestPath = join(agyPluginDir(home), 'plugin.json');
  writeFileSync(manifestPath, JSON.stringify({ name: 'wrong-name' }));

  installAgyLifecycleHooks({ home });
  const repaired = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name: string };
  assert.equal(repaired.name, 'robin');
});

test('installAgyMcp output never carries the operator-session marker', () => {
  const home = fakeHome();
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-marker-'));
  const sysCli = join(root, 'system', 'surfaces', 'cli', 'index.ts');
  mkdirSync(join(root, 'system', 'surfaces', 'cli'), { recursive: true });
  mkdirSync(join(root, 'dist', 'surfaces', 'cli'), { recursive: true });
  writeFileSync(sysCli, '');
  writeFileSync(join(root, 'dist', 'surfaces', 'cli', 'index.js'), '#!/usr/bin/env node\n');
  const r = installAgyMcp({ home, command: sysCli, userDataDir: join(root, 'ud'), nodeBin: '/n' });
  assert.equal(readFileSync(r.path, 'utf8').includes('ROBIN_OPERATOR_SESSION'), false);
});
