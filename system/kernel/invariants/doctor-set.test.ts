import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { buildDoctorInvariants, listScheduledIntegrations } from './doctor-set.ts';

function setup(entries: Record<string, string>): string {
  const ud = mkdtempSync(join(tmpdir(), 'robin-doctorset-'));
  for (const [name, platformsYaml] of Object.entries(entries)) {
    const dir = join(ud, 'extensions', 'integrations', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'integration.yaml'),
      `name: ${name}\nversion: 1.0.0\nschedule: "0 * * * *"\n${platformsYaml}`,
    );
  }
  return ud;
}

const names = (ud: string, platform: string) =>
  listScheduledIntegrations(ud, platform)
    .map((i) => i.name)
    .filter((n) => n.startsWith('zz-'))
    .sort();

test('doctor path: malformed platforms are ignored (listed everywhere), never throw', () => {
  const ud = setup({
    'zz-str': 'platforms: windows\n',
    'zz-unknown': 'platforms: [windows]\n',
    'zz-obj': 'platforms: {a: 1}\n',
    'zz-num': 'platforms: 7\n',
  });
  for (const platform of ['linux', 'darwin']) {
    assert.deepEqual(names(ud, platform), ['zz-num', 'zz-obj', 'zz-str', 'zz-unknown'], platform);
  }
  for (const i of listScheduledIntegrations(ud)) {
    if (i.name.startsWith('zz-')) assert.equal(i.platforms, undefined);
  }
});

test('doctor path: valid darwin-only is dropped on linux, kept on darwin', () => {
  const ud = setup({ 'zz-mac': 'platforms: [darwin]\n', 'zz-any': '' });
  assert.deepEqual(names(ud, 'linux'), ['zz-any']);
  assert.deepEqual(names(ud, 'darwin'), ['zz-any', 'zz-mac']);
});

test('doctor set: integrations.healthy and streams_healthy are wired to the network mode', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-doctorset-net-'));
  mkdirSync(join(ud, 'config'), { recursive: true });
  const db = openDb(join(ud, 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  const at = new Date().toISOString();
  const put = db.prepare(
    `INSERT INTO integration_state (integration_name, key, value, updated_at) VALUES (?, ?, ?, ?)`,
  );
  put.run('acme', 'consecutive_errors', '7', at);
  put.run('acme', 'degraded:feed', '4', at);
  const verdicts = async () => {
    const invs = buildDoctorInvariants(db, ud, ud);
    const pick = (n: string) => invs.find((i) => i.name === n);
    return [
      (await pick('integrations.healthy')?.check())?.ok,
      (await pick('integrations.streams_healthy')?.check())?.ok,
    ];
  };
  writeFileSync(join(ud, 'config', 'policies.yaml'), 'network:\n  mode: online\n');
  assert.deepEqual(await verdicts(), [false, false], 'online: both alert');
  writeFileSync(
    join(ud, 'config', 'policies.yaml'),
    'network:\n  mode: local-only\n  set_by: auto\n  reason: unreachable\n',
  );
  assert.deepEqual(await verdicts(), [true, true], 'held: both quiet');
  closeDb(db);
});

test('doctor set: a malformed models.yaml reads as no embed-local role, not a throw', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-doctorset-models-'));
  mkdirSync(join(ud, 'config'), { recursive: true });
  writeFileSync(join(ud, 'config', 'models.yaml'), 'roles: [embed-local: {provider: \n');
  const db = openDb(join(ud, 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
    '2030-01-01T00:00:00Z',
    'a sourdough starter note',
  );
  const inv = buildDoctorInvariants(db, ud, ud).find((i) => i.name === 'vec.local_index_synced');
  assert.ok(inv);
  assert.deepEqual(await inv.check(), { ok: true });
  const llmInv = buildDoctorInvariants(db, ud, ud).find((i) => i.name === 'llm.providers_healthy');
  assert.ok(llmInv, 'llm.providers_healthy must be registered in buildDoctorInvariants');
  assert.equal(
    (await llmInv.check()).ok,
    false,
    'malformed models.yaml surfaces via llm.providers_healthy',
  );
  closeDb(db);
});

test('doctor set: agy.plugin_healthy wires required to loadPolicies(userData) and handles malformed policies.yaml', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-doctorset-agy-'));
  const isolatedHome = join(ud, 'home');
  mkdirSync(join(ud, 'config'), { recursive: true });
  mkdirSync(isolatedHome, { recursive: true });
  const db = openDb(join(ud, 'robin.sqlite'));
  applyMigrations(db, allMigrations);

  const prevHome = process.env.HOME;
  process.env.HOME = isolatedHome;
  try {
    const checkAgy = async () => {
      const inv = buildDoctorInvariants(db, ud, ud).find((i) => i.name === 'agy.plugin_healthy');
      assert.ok(inv, 'agy.plugin_healthy must be registered in buildDoctorInvariants');
      return inv.check();
    };

    // Default policies -> claude backend -> plugin not required
    assert.deepEqual(await checkAgy(), { ok: true, message: 'agy plugin not installed' });

    // agent.backend: agy -> plugin required -> fails when missing
    writeFileSync(join(ud, 'config', 'policies.yaml'), 'agent:\n  backend: agy\n');
    const rBackend = await checkAgy();
    assert.equal(rBackend.ok, false);
    assert.match(rBackend.remediation ?? '', /robin init --yes --client agy/);

    // handler fallback_backend: agy -> plugin required -> fails when missing
    writeFileSync(
      join(ud, 'config', 'policies.yaml'),
      'agent:\n  handlers:\n    K:\n      fallback_backend: agy\n',
    );
    const rHandler = await checkAgy();
    assert.equal(rHandler.ok, false);

    // Malformed policies.yaml -> fails gracefully to required=false without throwing
    writeFileSync(join(ud, 'config', 'policies.yaml'), 'agent: [broken\n');
    assert.deepEqual(await checkAgy(), { ok: true, message: 'agy plugin not installed' });
  } finally {
    if (prevHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    closeDb(db);
    rmSync(ud, { recursive: true, force: true });
  }
});
