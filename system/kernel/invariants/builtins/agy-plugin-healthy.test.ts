import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  agyPluginDir,
  installAgyLifecycleHooks,
  installAgyMcp,
  installAgySecretHooks,
} from '../../../lib/agy-plugin/install.ts';
import { policiesSchema } from '../../config/schema.ts';
import { agyPluginHealthyInvariant, policiesUsesAgyAgent } from './agy-plugin-healthy.ts';

function setupAgyFixture() {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-healthy-'));
  const home = join(root, 'home');
  const userData = join(root, 'user-data');
  const distRoot = join(root, 'dist');
  const sysCli = join(root, 'system', 'surfaces', 'cli', 'index.ts');
  const distCli = join(distRoot, 'surfaces', 'cli', 'index.js');
  const hooksDir = join(distRoot, 'lib', 'secrets', 'hooks');

  mkdirSync(join(root, 'system', 'surfaces', 'cli'), { recursive: true });
  mkdirSync(join(distRoot, 'surfaces', 'cli'), { recursive: true });
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(userData, { recursive: true });

  writeFileSync(sysCli, '');
  writeFileSync(distCli, '#!/usr/bin/env node\n');
  writeFileSync(join(hooksDir, 'guard.js'), '');
  writeFileSync(join(hooksDir, 'post-tool.js'), '');

  const nodeBin = process.execPath;
  installAgyMcp({ home, command: sysCli, userDataDir: userData, nodeBin });
  installAgyLifecycleHooks({ home });
  installAgySecretHooks({ home, distRoot, userData, nodeBin });

  const inv = (override?: {
    userData?: string;
    home?: string;
    distRoot?: string;
    required?: () => boolean;
    env?: NodeJS.ProcessEnv;
    isExecutable?: (p: string) => boolean;
  }) =>
    agyPluginHealthyInvariant({
      userData: override?.userData ?? userData,
      home: override?.home ?? home,
      distRoot: override?.distRoot ?? distRoot,
      required: override?.required,
      env: override?.env,
      isExecutable: override?.isExecutable,
    });

  return { root, home, userData, distRoot, sysCli, distCli, hooksDir, inv };
}

test('agy.plugin_healthy: returns ok when agy plugin is not installed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-absent-'));
  const inv = agyPluginHealthyInvariant({
    userData: join(root, 'user-data'),
    home: join(root, 'home'),
  });
  assert.equal(inv.name, 'agy.plugin_healthy');
  const r = await inv.check();
  assert.deepEqual(r, { ok: true, message: 'agy plugin not installed' });
});

test('agy.plugin_healthy: passes when plugin.json, mcp_config.json, and hooks.json are valid', async () => {
  const f = setupAgyFixture();
  const r = await f.inv().check();
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('agy.plugin_healthy: fails with remediation when mcp_config.json references missing dist file', async () => {
  const f = setupAgyFixture();
  rmSync(f.distCli);
  const r = await f.inv().check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /index\.js/);
  assert.match(r.remediation ?? '', /pnpm build/);
  assert.match(r.remediation ?? '', /robin init --yes --client agy/);
});

test('agy.plugin_healthy: fails with remediation when hooks.json references missing dist hook', async () => {
  const f = setupAgyFixture();
  rmSync(join(f.hooksDir, 'guard.js'));
  const r = await f.inv().check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /guard\.js/);
  assert.match(r.remediation ?? '', /pnpm build/);
  assert.match(r.remediation ?? '', /robin init --yes --client agy/);
});

test('agy.plugin_healthy: fails when mcp_config.json or hooks.json is corrupt JSON', async () => {
  const f1 = setupAgyFixture();
  writeFileSync(join(agyPluginDir(f1.home), 'mcp_config.json'), '{not json');
  const r1 = await f1.inv().check();
  assert.equal(r1.ok, false);
  assert.match(r1.message ?? '', /mcp_config\.json/);
  assert.match(r1.remediation ?? '', /robin init --yes --client agy/);

  const f2 = setupAgyFixture();
  writeFileSync(join(agyPluginDir(f2.home), 'hooks.json'), '{not json');
  const r2 = await f2.inv().check();
  assert.equal(r2.ok, false);
  assert.match(r2.message ?? '', /hooks\.json/);
  assert.match(r2.remediation ?? '', /robin init --yes --client agy/);
});

test('agy.plugin_healthy: fails when ROBIN_USER_DATA_DIR mismatches in mcp_config.json or hooks.json', async () => {
  const f1 = setupAgyFixture();
  const mcpPath = join(agyPluginDir(f1.home), 'mcp_config.json');
  const mcp = JSON.parse(
    JSON.stringify({
      mcpServers: {
        core: {
          command: process.execPath,
          args: [f1.distCli, 'mcp', 'core'],
          env: { ROBIN_USER_DATA_DIR: '/some/other/user-data' },
        },
        extension: {
          command: process.execPath,
          args: [f1.distCli, 'mcp', 'extension'],
          env: { ROBIN_USER_DATA_DIR: f1.userData },
        },
      },
    }),
  );
  writeFileSync(mcpPath, JSON.stringify(mcp));
  const r1 = await f1.inv().check();
  assert.equal(r1.ok, false);
  assert.match(r1.message ?? '', /ROBIN_USER_DATA_DIR/);
  assert.match(r1.remediation ?? '', /robin init --yes --client agy/);

  const f2 = setupAgyFixture();
  const otherUserData = join(f2.root, 'other-ud');
  mkdirSync(otherUserData, { recursive: true });
  const r2 = await f2.inv({ userData: otherUserData }).check();
  assert.equal(r2.ok, false);
  assert.match(r2.message ?? '', /ROBIN_USER_DATA_DIR/);
});

test('agy.plugin_healthy: flags legacy robin / robin-extension keys in mcp_config.json', async () => {
  const f = setupAgyFixture();
  const mcpPath = join(agyPluginDir(f.home), 'mcp_config.json');
  writeFileSync(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        robin: {
          command: process.execPath,
          args: [f.distCli, 'mcp', 'core'],
          env: { ROBIN_USER_DATA_DIR: f.userData },
        },
        'robin-extension': {
          command: process.execPath,
          args: [f.distCli, 'mcp', 'extension'],
          env: { ROBIN_USER_DATA_DIR: f.userData },
        },
      },
    }),
  );
  const r = await f.inv().check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /legacy mcpServers\.robin/);
  assert.match(r.remediation ?? '', /robin init --yes --client agy/);
});

test('agy.plugin_healthy: fails when opts.distRoot does not contain referenced secret hook scripts', async () => {
  const f = setupAgyFixture();
  const otherDist = join(f.root, 'other-dist');
  mkdirSync(otherDist, { recursive: true });
  const r = await f.inv({ distRoot: otherDist }).check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /outside distRoot/);
});

test('policiesUsesAgyAgent: returns false on defaults and true for any agy agent target', () => {
  assert.equal(policiesUsesAgyAgent(policiesSchema.parse({})), false);
  assert.equal(policiesUsesAgyAgent(policiesSchema.parse({ agent: { backend: 'agy' } })), true);
  assert.equal(
    policiesUsesAgyAgent(policiesSchema.parse({ agent: { fallback_backend: 'agy' } })),
    true,
  );
  assert.equal(
    policiesUsesAgyAgent(policiesSchema.parse({ agent: { handlers: { K: { backend: 'agy' } } } })),
    true,
  );
  assert.equal(
    policiesUsesAgyAgent(
      policiesSchema.parse({ agent: { handlers: { K: { fallback_backend: 'agy' } } } }),
    ),
    true,
  );
  assert.equal(
    policiesUsesAgyAgent(
      policiesSchema.parse({ agent: { handlers: { K: { backend: 'claude' } } } }),
    ),
    false,
  );
});

test('agy.plugin_healthy: absent plugin dir passes when required is false and fails when required is true', async () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-required-absent-'));
  try {
    const notRequired = agyPluginHealthyInvariant({
      userData: join(root, 'user-data'),
      home: join(root, 'home'),
      required: () => false,
    });
    assert.deepEqual(await notRequired.check(), { ok: true, message: 'agy plugin not installed' });

    const requiredInv = agyPluginHealthyInvariant({
      userData: join(root, 'user-data'),
      home: join(root, 'home'),
      required: () => true,
    });
    const r = await requiredInv.check();
    assert.equal(r.ok, false);
    assert.match(r.remediation ?? '', /robin init --yes --client agy/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy.plugin_healthy: checks agy binary executability when required is true', async () => {
  const f = setupAgyFixture();
  try {
    const badBin = await f
      .inv({
        required: () => true,
        env: { PATH: '' },
        isExecutable: () => false,
      })
      .check();
    assert.equal(badBin.ok, false);
    assert.match(badBin.message ?? '', /not executable/);

    const goodBin = await f
      .inv({
        required: () => true,
        env: { ROBIN_AGY_BIN: '/opt/bin/agy' },
        isExecutable: (p) => p === '/opt/bin/agy',
      })
      .check();
    assert.equal(goodBin.ok, true, JSON.stringify(goodBin));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
