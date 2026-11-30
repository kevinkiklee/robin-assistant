import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { PowerAutoMonitor } from './monitor.ts';
import { SingleFlightProbe } from './reachability.ts';

/** Every monitor test injects the probe: no test touches the real network. */
const reachable = async () => true;

function freshUserData(thresholdPct: number) {
  const dir = mkdtempSync(join(tmpdir(), 'robin-pwr-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(
    join(dir, 'config', 'policies.yaml'),
    `power:
  state: active
  auto:
    on_battery_below_pct: ${thresholdPct}
    auto_resume_on_ac: true
capture:
  enabled: true
network:
  mode: online
`,
  );
  process.env.ROBIN_USER_DATA_DIR = dir;
  return dir;
}

test('power-auto: pauses when battery low and unplugged', async () => {
  const dir = freshUserData(30);
  const m = new PowerAutoMonitor({
    probeReachable: reachable,
    readBattery: async () => ({ available: true, charging: false, percent: 20 }),
  });
  await m.tick();
  const after = parseYaml(readFileSync(join(dir, 'config', 'policies.yaml'), 'utf8'));
  assert.equal(after.power.state, 'paused');
});

test('power-auto: does NOT pause when plugged in', async () => {
  const dir = freshUserData(30);
  const m = new PowerAutoMonitor({
    probeReachable: reachable,
    readBattery: async () => ({ available: true, charging: true, percent: 20 }),
  });
  await m.tick();
  const after = parseYaml(readFileSync(join(dir, 'config', 'policies.yaml'), 'utf8'));
  assert.equal(after.power.state, 'active');
});

test('power-auto: auto-resumes when AC reconnected after auto-pause', async () => {
  const dir = freshUserData(30);
  const m = new PowerAutoMonitor({
    probeReachable: reachable,
    readBattery: async () => ({ available: true, charging: false, percent: 20 }),
  });
  await m.tick(); // pauses
  // Simulate AC connect by swapping the readBattery override on the private opts field.
  // biome-ignore lint/suspicious/noExplicitAny: test reaches into private opts to swap the battery reader
  (m as any).opts.readBattery = async () => ({ available: true, charging: true, percent: 22 });
  await m.tick(); // should resume
  const after = parseYaml(readFileSync(join(dir, 'config', 'policies.yaml'), 'utf8'));
  assert.equal(after.power.state, 'active');
});

// Writes a policies.yaml with an explicit pre-existing pause + provenance, simulating
// state persisted by a *previous* daemon process. Each test then uses a FRESH monitor
// (no in-memory carryover) — this is the exact restart scenario the old in-memory
// `lastAuto` flag could not handle, which stranded Robin paused for ~22h.
function userDataPaused(setBy: 'auto' | 'user', opts: { threshold?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'robin-pwr-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  const thresholdLine =
    opts.threshold === undefined ? '' : `    on_battery_below_pct: ${opts.threshold}\n`;
  writeFileSync(
    join(dir, 'config', 'policies.yaml'),
    `power:
  state: paused
  set_by: ${setBy}
  since: '2026-05-28T11:00:00.000Z'
  auto:
${thresholdLine}    auto_resume_on_ac: true
capture:
  enabled: true
network:
  mode: online
`,
  );
  process.env.ROBIN_USER_DATA_DIR = dir;
  return dir;
}

test('power-auto: auto-resumes an auto-pause across a restart (fresh monitor, persisted provenance)', async () => {
  const dir = userDataPaused('auto', { threshold: 30 });
  const m = new PowerAutoMonitor({
    probeReachable: reachable,
    readBattery: async () => ({ available: true, charging: true, percent: 80 }),
  });
  await m.tick();
  const after = parseYaml(readFileSync(join(dir, 'config', 'policies.yaml'), 'utf8'));
  assert.equal(after.power.state, 'active');
});

test('power-auto: does NOT auto-resume a manual pause on AC', async () => {
  const dir = userDataPaused('user', { threshold: 30 });
  const m = new PowerAutoMonitor({
    probeReachable: reachable,
    readBattery: async () => ({ available: true, charging: true, percent: 80 }),
  });
  await m.tick();
  const after = parseYaml(readFileSync(join(dir, 'config', 'policies.yaml'), 'utf8'));
  assert.equal(after.power.state, 'paused');
});

test('power-auto: auto-resume works even without a battery threshold configured', async () => {
  const dir = userDataPaused('auto'); // no on_battery_below_pct
  const m = new PowerAutoMonitor({
    probeReachable: reachable,
    readBattery: async () => ({ available: true, charging: true, percent: 80 }),
  });
  await m.tick();
  const after = parseYaml(readFileSync(join(dir, 'config', 'policies.yaml'), 'utf8'));
  assert.equal(after.power.state, 'active');
});

test('monitor probes every tick and writes the patch', async () => {
  const dir = freshUserData(5);
  const policiesPath = join(dir, 'config', 'policies.yaml');
  let up = false;
  let probes = 0;
  let clock = new Date('2030-03-15T12:00:00.000Z');
  const m = new PowerAutoMonitor({
    readBattery: async () => ({ available: true, charging: true, percent: 90 }),
    probeReachable: async () => {
      probes++;
      return up;
    },
    now: () => clock,
  });
  await m.tick();
  assert.equal(probes, 1);
  assert.equal(parseYaml(readFileSync(policiesPath, 'utf8')).network.mode, 'online', 'debounced');

  clock = new Date('2030-03-15T12:00:30.000Z');
  await m.tick();
  assert.equal(probes, 2);
  const off = parseYaml(readFileSync(policiesPath, 'utf8')).network;
  assert.equal(off.mode, 'local-only');
  assert.equal(off.reason, 'unreachable');
  assert.equal(off.set_by, 'auto');
  assert.equal(off.prior_mode, 'online');

  up = true;
  clock = new Date('2030-03-15T12:01:00.000Z');
  await m.tick();
  assert.equal(probes, 3);
  const back = parseYaml(readFileSync(policiesPath, 'utf8')).network;
  assert.equal(back.mode, 'online');
  assert.equal(back.reason, undefined);
  assert.equal(back.since, '2030-03-15T12:01:00.000Z');
});

function userDataNetwork(networkYaml: string) {
  const dir = mkdtempSync(join(tmpdir(), 'robin-pwr-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(
    join(dir, 'config', 'policies.yaml'),
    `power:\n  state: active\n  auto:\n    auto_resume_on_ac: true\ncapture:\n  enabled: true\nnetwork:\n${networkYaml}`,
  );
  process.env.ROBIN_USER_DATA_DIR = dir;
  return join(dir, 'config', 'policies.yaml');
}

const onAcPower = async () => ({ available: true, charging: true, percent: 90 });
const T0 = Date.parse('2030-03-15T12:00:00.000Z');

test('restart mid-outage: the first tick keeps local-only (tracker seeded from policy)', async () => {
  const path = userDataNetwork(
    "  mode: local-only\n  set_by: auto\n  reason: unreachable\n  prior_mode: online\n  since: '2030-03-15T11:00:00.000Z'\n",
  );
  const before = readFileSync(path, 'utf8');
  const m = new PowerAutoMonitor({
    readBattery: onAcPower,
    probeReachable: async () => false,
    now: () => new Date(T0),
  });
  const logged: string[] = [];
  const capture = (_o: unknown, msg: string) => logged.push(msg);
  // biome-ignore lint/suspicious/noExplicitAny: test swaps the private logger to observe flips
  (m as any).log = { info: capture, warn: capture };
  await m.tick();
  assert.equal(readFileSync(path, 'utf8'), before, 'no write: mode stays local-only');
  assert.deepEqual(logged, [], 'no flip logged');
  // One success still clears it on the next tick.
  // biome-ignore lint/suspicious/noExplicitAny: test swaps the probe on the private opts
  (m as any).opts.probeReachable = async () => true;
  await m.tick();
  const net = parseYaml(readFileSync(path, 'utf8')).network;
  assert.equal(net.mode, 'online');
  assert.equal(net.unreachable_cleared_at, new Date(T0).toISOString());
});

test('no probe under a manual non-online mode', async () => {
  userDataNetwork("  mode: offline\n  set_by: user\n  since: '2030-03-15T11:00:00.000Z'\n");
  let probes = 0;
  const m = new PowerAutoMonitor({
    readBattery: onAcPower,
    probeReachable: async () => {
      probes++;
      return false;
    },
    now: () => new Date(T0),
  });
  await m.tick();
  await m.tick();
  assert.equal(probes, 0);
});

test('metered and reachable: probe every 5 min, not every tick', async () => {
  userDataNetwork('  mode: online\n');
  let probes = 0;
  let clock = T0;
  const m = new PowerAutoMonitor({
    readBattery: onAcPower,
    readNetworkPath: async () => ({ available: true, metered: true }),
    probeReachable: async () => {
      probes++;
      return true;
    },
    now: () => new Date(clock),
  });
  await m.tick(); // first tick always probes
  clock += 30_000;
  await m.tick();
  clock += 4 * 60_000;
  await m.tick();
  assert.equal(probes, 1, 'held off for 5 min on a metered path');
  clock = T0 + 5 * 60_000;
  await m.tick();
  assert.equal(probes, 2);
});

test('not metered: probe every tick', async () => {
  userDataNetwork('  mode: online\n');
  let probes = 0;
  let clock = T0;
  const m = new PowerAutoMonitor({
    readBattery: onAcPower,
    readNetworkPath: async () => ({ available: true, metered: false }),
    probeReachable: async () => {
      probes++;
      return true;
    },
    now: () => new Date(clock),
  });
  for (let i = 0; i < 3; i++) {
    await m.tick();
    clock += 30_000;
  }
  assert.equal(probes, 3);
});

test('steady reachable, not metered, no on_metered rule: the path subprocess runs at most every 5 min', async () => {
  userDataNetwork('  mode: online\n');
  let reads = 0;
  let probes = 0;
  let clock = T0;
  const m = new PowerAutoMonitor({
    readBattery: onAcPower,
    readNetworkPath: async () => {
      reads++;
      return { available: true, metered: false };
    },
    probeReachable: async () => {
      probes++;
      return true;
    },
    now: () => new Date(clock),
  });
  for (let i = 0; i < 10; i++) {
    await m.tick(); // t = 0 … 270 s
    clock += 30_000;
  }
  assert.equal(probes, 10, 'still probes every tick (not metered)');
  assert.equal(reads, 1, 'one path read, reused for the next 5 min');
  clock = T0 + 30_000 + 5 * 60_000;
  await m.tick();
  assert.equal(reads, 2, 'refreshed once the cache expired');
});

test('with an on_metered rule the path is read every tick (the rule needs it), once per tick', async () => {
  userDataNetwork('  mode: online\n  on_metered: local-only\n');
  let reads = 0;
  let clock = T0;
  const m = new PowerAutoMonitor({
    readBattery: onAcPower,
    readNetworkPath: async () => {
      reads++;
      return { available: true, metered: false };
    },
    probeReachable: async () => true,
    now: () => new Date(clock),
  });
  for (let i = 0; i < 4; i++) {
    await m.tick();
    clock += 30_000;
  }
  assert.equal(reads, 4);
});

test('metered but failing: probe every tick so the outage and recovery are seen fast', async () => {
  const path = userDataNetwork('  mode: online\n');
  let probes = 0;
  let up = true;
  let clock = T0;
  const m = new PowerAutoMonitor({
    readBattery: onAcPower,
    readNetworkPath: async () => ({ available: true, metered: true }),
    probeReachable: async () => {
      probes++;
      return up;
    },
    now: () => new Date(clock),
  });
  await m.tick(); // ok
  up = false;
  clock += 5 * 60_000;
  await m.tick(); // first failure
  clock += 30_000;
  await m.tick(); // second failure → unreachable
  assert.equal(probes, 3);
  assert.equal(parseYaml(readFileSync(path, 'utf8')).network.reason, 'unreachable');
  up = true;
  clock += 30_000;
  await m.tick(); // recovery seen on the next tick
  assert.equal(probes, 4);
  assert.equal(parseYaml(readFileSync(path, 'utf8')).network.mode, 'online');
});

test('single-flight: a hung lookup is not stacked on the next tick', async () => {
  userDataNetwork('  mode: online\n');
  let lookups = 0;
  const probe = new SingleFlightProbe({
    timeoutMs: 20,
    host: 'probe.test',
    lookup: () => {
      lookups++;
      return new Promise<never>(() => {});
    },
    fetch: async () => new Response(null),
  });
  let clock = T0;
  const m = new PowerAutoMonitor({
    readBattery: onAcPower,
    probeReachable: () => probe.run(),
    now: () => new Date(clock),
  });
  await m.tick(); // lookup hangs; verdict false at 20 ms
  clock += 30_000;
  await m.tick(); // still pending: skipped, not observed
  assert.equal(lookups, 1);
  // biome-ignore lint/suspicious/noExplicitAny: test reads the private tracker
  assert.equal((m as any).reachability.unreachable, false, 'a skipped tick is no second failure');
});
