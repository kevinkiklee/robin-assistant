import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agyPluginDir } from '../../lib/agy-plugin/install.ts';
import {
  HOOK_SIGNATURE,
  HOOK_SIGNATURE_SESSION_START,
  HOOK_SIGNATURE_USER_PROMPT_SUBMIT,
} from '../../lib/claude-hooks/install.ts';
import {
  parseClientFlag,
  parsePortFlag,
  runHooksCommand,
  runMcpInstall,
} from './client-install.ts';
import { ensureAgyLocalRuleLink, runInit } from './init.ts';

function setupCliFixture() {
  const root = mkdtempSync(join(tmpdir(), 'robin-cli-client-'));
  const home = join(root, 'home');
  const userData = join(root, 'user-data');
  const distRoot = join(root, 'dist');
  const sysCli = join(root, 'system', 'surfaces', 'cli', 'index.ts');
  const distCli = join(distRoot, 'surfaces', 'cli', 'index.js');
  const hooksDir = join(distRoot, 'lib', 'secrets', 'hooks');

  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'system', 'surfaces', 'cli'), { recursive: true });
  mkdirSync(join(distRoot, 'surfaces', 'cli'), { recursive: true });
  mkdirSync(hooksDir, { recursive: true });

  writeFileSync(sysCli, '');
  writeFileSync(distCli, '#!/usr/bin/env node\n');
  writeFileSync(join(hooksDir, 'guard.js'), '');
  writeFileSync(join(hooksDir, 'post-tool.js'), '');

  return { root, home, userData, distRoot, sysCli, distCli };
}

test('parseClientFlag supports --client <val>, --client=<val>, omitted, and rejects empty/missing', () => {
  assert.equal(parseClientFlag(['install']), undefined);
  assert.equal(parseClientFlag(['install', '--client', 'agy']), 'agy');
  assert.equal(parseClientFlag(['install', '--client=claude']), 'claude');
  assert.equal(parseClientFlag(['install', '--port=41273', '--client=all']), 'all');
  assert.throws(() => parseClientFlag(['install', '--client']), /--client/);
  assert.throws(() => parseClientFlag(['install', '--client', '--yes']), /--client/);
  assert.throws(() => parseClientFlag(['install', '--client=']), /--client/);
});

test('parsePortFlag validates integer range 1..65535', () => {
  assert.equal(parsePortFlag(['install']), undefined);
  assert.equal(parsePortFlag(['install', '--port', '41273']), 41273);
  assert.equal(parsePortFlag(['install', '--port=1']), 1);
  assert.equal(parsePortFlag(['install', '--port=65535']), 65535);
  for (const bad of [
    ['install', '--port', '0'],
    ['install', '--port=0'],
    ['install', '--port', '70000'],
    ['install', '--port=70000'],
    ['install', '--port', '-1'],
    ['install', '--port=abc'],
    ['install', '--port='],
    ['install', '--port'],
  ]) {
    assert.throws(() => parsePortFlag(bad), /--port/, JSON.stringify(bad));
  }
});

test('runMcpInstall dispatches --client agy, claude, and all without mutating the other client', () => {
  const fAgy = setupCliFixture();
  runMcpInstall(['--client', 'agy'], {
    home: fAgy.home,
    command: fAgy.sysCli,
    userDataDir: fAgy.userData,
    nodeBin: process.execPath,
  });
  assert.equal(existsSync(join(fAgy.home, '.claude.json')), false);
  assert.equal(existsSync(join(agyPluginDir(fAgy.home), 'mcp_config.json')), true);

  const fClaude = setupCliFixture();
  mkdirSync(join(fClaude.home, '.gemini'), { recursive: true });
  runMcpInstall(['--client=claude'], {
    home: fClaude.home,
    command: fClaude.sysCli,
    userDataDir: fClaude.userData,
    nodeBin: process.execPath,
  });
  assert.equal(existsSync(join(fClaude.home, '.claude.json')), true);
  assert.equal(existsSync(join(agyPluginDir(fClaude.home), 'mcp_config.json')), false);

  const fAll = setupCliFixture();
  runMcpInstall(['--client', 'all'], {
    home: fAll.home,
    command: fAll.sysCli,
    userDataDir: fAll.userData,
    nodeBin: process.execPath,
  });
  assert.equal(existsSync(join(fAll.home, '.claude.json')), true);
  assert.equal(existsSync(join(agyPluginDir(fAll.home), 'mcp_config.json')), true);
});

test('runMcpInstall puts the operator marker on the claude robin-extension entry only', () => {
  const f = setupCliFixture();
  mkdirSync(join(f.home, '.gemini'), { recursive: true });
  runMcpInstall(['--client', 'all'], {
    home: f.home,
    command: f.sysCli,
    userDataDir: f.userData,
    nodeBin: process.execPath,
  });
  const claude = JSON.parse(readFileSync(join(f.home, '.claude.json'), 'utf8'));
  assert.equal(claude.mcpServers['robin-extension'].env.ROBIN_OPERATOR_SESSION, '1');
  assert.equal('ROBIN_OPERATOR_SESSION' in (claude.mcpServers.robin.env ?? {}), false);
  const agy = readFileSync(join(agyPluginDir(f.home), 'mcp_config.json'), 'utf8');
  assert.equal(agy.includes('ROBIN_OPERATOR_SESSION'), false);
});

test('runHooksCommand install and uninstall respect --client without mutating the other client', () => {
  const fAgy = setupCliFixture();
  runHooksCommand(['install', '--client', 'agy'], { home: fAgy.home });
  assert.equal(existsSync(join(fAgy.home, '.claude', 'settings.json')), false);
  const agyHooks = JSON.parse(readFileSync(join(agyPluginDir(fAgy.home), 'hooks.json'), 'utf8'));
  assert.ok(agyHooks['robin-lifecycle']);

  runHooksCommand(['uninstall', '--client=agy'], { home: fAgy.home });
  const agyHooksAfter = JSON.parse(
    readFileSync(join(agyPluginDir(fAgy.home), 'hooks.json'), 'utf8'),
  );
  assert.equal(agyHooksAfter['robin-lifecycle'], undefined);
  assert.equal(existsSync(join(fAgy.home, '.claude', 'settings.json')), false);

  // Fresh temp home without ~/.claude directory should still install all 3 Claude hooks.
  const fClaude = setupCliFixture();
  mkdirSync(join(fClaude.home, '.gemini'), { recursive: true });
  assert.equal(runHooksCommand(['install', '--client=claude'], { home: fClaude.home }), 0);
  const settingsPath = join(fClaude.home, '.claude', 'settings.json');
  assert.equal(existsSync(settingsPath), true);
  assert.equal(existsSync(join(agyPluginDir(fClaude.home), 'hooks.json')), false);
  const installed = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.ok(
    installed.hooks.SessionEnd[0].hooks[0].command.includes(HOOK_SIGNATURE),
    'SessionEnd hook installed',
  );
  assert.ok(
    installed.hooks.SessionStart[0].hooks[0].command.includes(HOOK_SIGNATURE_SESSION_START),
    'SessionStart hook installed',
  );
  assert.ok(
    installed.hooks.UserPromptSubmit[0].hooks[0].command.includes(
      HOOK_SIGNATURE_USER_PROMPT_SUBMIT,
    ),
    'UserPromptSubmit hook installed',
  );

  assert.equal(runHooksCommand(['uninstall', '--client=claude'], { home: fClaude.home }), 0);
  const afterUninstall = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(afterUninstall.hooks.SessionEnd, undefined);
  assert.equal(afterUninstall.hooks.SessionStart, undefined);
  assert.equal(afterUninstall.hooks.UserPromptSubmit, undefined);
});

test('runInit --yes --client agy installs agy only and never touches ~/.claude', async () => {
  const f = setupCliFixture();
  writeFileSync(join(f.root, 'CLAUDE.local.md'), '# local rules\n');
  await runInit({
    yes: true,
    noLaunchd: true,
    client: 'agy',
    home: f.home,
    userDataDir: f.userData,
    mcpCommand: f.sysCli,
    nodeBin: process.execPath,
    distRoot: f.distRoot,
    repoRoot: f.root,
  });
  assert.equal(existsSync(join(f.home, '.claude')), false);
  assert.equal(existsSync(join(f.home, '.claude.json')), false);
  assert.equal(existsSync(join(agyPluginDir(f.home), 'plugin.json')), true);
  assert.equal(existsSync(join(agyPluginDir(f.home), 'mcp_config.json')), true);
  assert.equal(existsSync(join(agyPluginDir(f.home), 'hooks.json')), true);
  assert.equal(existsSync(join(agyPluginDir(f.home), 'rules', 'AGENTS.md')), true);
  const hooks = JSON.parse(readFileSync(join(agyPluginDir(f.home), 'hooks.json'), 'utf8'));
  assert.ok(hooks['robin-lifecycle']);
  assert.ok(hooks['robin-secrets']);
  const localLink = join(f.root, '.agents', 'rules', 'local.md');
  assert.equal(readlinkSync(localLink), '../../CLAUDE.local.md');
});

test('runInit --yes --client claude installs Claude only and --client all installs both', async () => {
  const fClaude = setupCliFixture();
  mkdirSync(join(fClaude.home, '.claude'), { recursive: true });
  mkdirSync(join(fClaude.home, '.gemini'), { recursive: true });
  writeFileSync(join(fClaude.root, 'CLAUDE.local.md'), '# local rules\n');
  await runInit({
    yes: true,
    noLaunchd: true,
    client: 'claude',
    home: fClaude.home,
    userDataDir: fClaude.userData,
    mcpCommand: fClaude.sysCli,
    nodeBin: process.execPath,
    distRoot: fClaude.distRoot,
    repoRoot: fClaude.root,
  });
  assert.equal(existsSync(join(fClaude.home, '.claude', 'settings.json')), true);
  assert.equal(existsSync(join(fClaude.home, '.claude', 'rules', 'secrets.md')), true);
  assert.equal(existsSync(join(fClaude.home, '.claude.json')), true);
  assert.equal(existsSync(agyPluginDir(fClaude.home)), false);
  assert.equal(existsSync(join(fClaude.root, '.agents', 'rules', 'local.md')), false);

  const fAll = setupCliFixture();
  mkdirSync(join(fAll.home, '.claude'), { recursive: true });
  writeFileSync(join(fAll.root, 'CLAUDE.local.md'), '# local rules\n');
  await runInit({
    yes: true,
    noLaunchd: true,
    client: 'all',
    home: fAll.home,
    userDataDir: fAll.userData,
    mcpCommand: fAll.sysCli,
    nodeBin: process.execPath,
    distRoot: fAll.distRoot,
    repoRoot: fAll.root,
  });
  assert.equal(existsSync(join(fAll.home, '.claude', 'settings.json')), true);
  assert.equal(existsSync(join(fAll.home, '.claude', 'rules', 'secrets.md')), true);
  assert.equal(existsSync(join(fAll.home, '.claude.json')), true);
  assert.equal(existsSync(join(agyPluginDir(fAll.home), 'mcp_config.json')), true);
  assert.equal(existsSync(join(agyPluginDir(fAll.home), 'hooks.json')), true);
  assert.equal(existsSync(join(agyPluginDir(fAll.home), 'rules', 'AGENTS.md')), true);
  assert.equal(
    readlinkSync(join(fAll.root, '.agents', 'rules', 'local.md')),
    '../../CLAUDE.local.md',
  );
});

test('ensureAgyLocalRuleLink links CLAUDE.local.md when present and skips when absent or existing', () => {
  // Absent CLAUDE.local.md -> skip cleanly
  const emptyRepo = mkdtempSync(join(tmpdir(), 'robin-local-rule-empty-'));
  const absentRes = ensureAgyLocalRuleLink(emptyRepo);
  assert.deepEqual(absentRes, {
    created: false,
    path: join(emptyRepo, '.agents', 'rules', 'local.md'),
  });
  assert.equal(existsSync(absentRes.path), false);

  // Present CLAUDE.local.md -> create relative symlink
  const repo = mkdtempSync(join(tmpdir(), 'robin-local-rule-'));
  writeFileSync(join(repo, 'CLAUDE.local.md'), '# private local instructions\n');
  const createdRes = ensureAgyLocalRuleLink(repo);
  assert.deepEqual(createdRes, {
    created: true,
    path: join(repo, '.agents', 'rules', 'local.md'),
  });
  assert.equal(readlinkSync(createdRes.path), '../../CLAUDE.local.md');
  assert.equal(readFileSync(createdRes.path, 'utf8'), '# private local instructions\n');

  // Re-running does not clobber existing symlink
  const secondRes = ensureAgyLocalRuleLink(repo);
  assert.deepEqual(secondRes, { created: false, path: createdRes.path });
  assert.equal(readlinkSync(createdRes.path), '../../CLAUDE.local.md');

  // Existing regular file is never clobbered
  const customRepo = mkdtempSync(join(tmpdir(), 'robin-local-rule-file-'));
  writeFileSync(join(customRepo, 'CLAUDE.local.md'), '# from claude\n');
  mkdirSync(join(customRepo, '.agents', 'rules'), { recursive: true });
  const customRule = join(customRepo, '.agents', 'rules', 'local.md');
  writeFileSync(customRule, '# custom agy rule\n');
  const fileRes = ensureAgyLocalRuleLink(customRepo);
  assert.deepEqual(fileRes, { created: false, path: customRule });
  assert.equal(readFileSync(customRule, 'utf8'), '# custom agy rule\n');

  // Existing symlink (even dangling) is never clobbered
  const symlinkRepo = mkdtempSync(join(tmpdir(), 'robin-local-rule-sym-'));
  writeFileSync(join(symlinkRepo, 'CLAUDE.local.md'), '# from claude\n');
  mkdirSync(join(symlinkRepo, '.agents', 'rules'), { recursive: true });
  const symRule = join(symlinkRepo, '.agents', 'rules', 'local.md');
  symlinkSync('../../OTHER.md', symRule);
  const symRes = ensureAgyLocalRuleLink(symlinkRepo);
  assert.deepEqual(symRes, { created: false, path: symRule });
  assert.equal(readlinkSync(symRule), '../../OTHER.md');
});
