import assert from 'node:assert/strict';
import type { spawn as spawnStreamFn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ClipboardIO } from '../../lib/secrets/clipboard.ts';
import { readDeliveries } from '../../lib/secrets/deliveries.ts';
import { readEnvFile } from '../../lib/secrets/env-file.ts';
import { cloudflare } from '../../lib/secrets/recipes/cloudflare.ts';
import { linear } from '../../lib/secrets/recipes/linear.ts';
import { getMaster, secretsPaths, setMaster } from '../../lib/secrets/store.ts';
import {
  readOp,
  readWindow,
  writeArmSession,
  writeOp,
  writeWindow,
} from '../../lib/secrets/window.ts';
import {
  appleScriptString,
  beginLines,
  confirmScript,
  dialogWord,
  macConfirmWith,
  runSecretCommand,
  type SecretDeps,
} from './secret.ts';

const VALUE = 'spk_test_abcdEFGH1234ijklMNOP5678';
const OTHER = 'spk_test_zyxwVUTS9876rqpoNMLK9999';
const NOW = new Date('2026-11-13T15:00:00.000Z');

interface Harness {
  deps: Partial<SecretDeps>;
  userData: string;
  root: string;
  lines: string[];
  clip: { text: string; cleared: number; notes: string[] };
  spawned: string[][];
  restarts: number;
  /** What the stubbed operator dialog answers (true = "Send"). */
  approve: boolean;
  confirms: { title: string; body: string }[];
  output(): string;
}

function harness(over: Partial<SecretDeps> = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'robin-secret-cli-'));
  const userData = join(root, 'user-data');
  mkdirSync(userData, { recursive: true });
  const lines: string[] = [];
  const clip = { text: 'something the operator copied earlier', cleared: 0, notes: [] as string[] };
  const clipboard: ClipboardIO = {
    read: () => clip.text,
    clear: () => {
      clip.text = '';
      clip.cleared++;
    },
    notify: (_t, body) => {
      clip.notes.push(body);
    },
  };
  const spawned: string[][] = [];
  const spawn = ((cmd: string, args: string[]) => {
    spawned.push([cmd, ...args]);
    return { status: 0 };
  }) as unknown as typeof spawnSync;
  // `exec` streams through the redactor: a child that prints nothing and exits 0.
  const spawnStream = ((cmd: string, args: string[]) => {
    spawned.push([cmd, ...args]);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    setImmediate(() => {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  }) as unknown as typeof spawnStreamFn;
  const h: Harness = {
    userData,
    root,
    lines,
    clip,
    spawned,
    restarts: 0,
    approve: false,
    confirms: [],
    deps: {},
    output: () => lines.join('\n'),
  };
  h.deps = {
    userData,
    clipboard,
    env: {},
    launchctlGetenv: () => undefined,
    git: () => ({ status: 128, stdout: '', stderr: 'fatal: not a git repository' }),
    spawn,
    spawnStream,
    now: () => NOW,
    out: (s: string) => {
      lines.push(s);
    },
    restartDaemon: async () => {
      h.restarts++;
      return true;
    },
    sleep: async () => {},
    readStdin: async () => `${VALUE}\n`,
    confirm: (title: string, body: string) => {
      h.confirms.push({ title, body });
      return h.approve;
    },
    ...over,
  };
  return h;
}

const run = (h: Harness, args: string[]) => runSecretCommand(args, h.deps);

/** begin (manual provider) → arm-session record → arm → the key is "copied". */
async function openWindow(h: Harness, name = 'SPK_TEST_KEY', begin: string[] = []): Promise<void> {
  assert.equal(await run(h, ['begin', 'acme', name, ...begin]), 0);
  writeArmSession(h.userData, { sessionId: 'sess-1', tabId: 7, at: NOW.toISOString() });
  assert.equal(await run(h, ['arm', '--tab', '7']), 0);
}

test('set: refuses when the clipboard is unchanged since arm', async () => {
  const h = harness();
  await openWindow(h);
  const code = await run(h, ['set', 'SPK_TEST_KEY', '--from-clipboard']);
  assert.equal(code, 1);
  assert.match(h.output(), /hasn't changed since arm/);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), undefined);
  assert.equal(readWindow(h.userData)?.status, 'open');
});

test('set: saves, delivers to --to .env.local, clears clipboard, prints fingerprint only', async () => {
  const h = harness();
  await openWindow(h);
  h.clip.text = `${VALUE}\n`;
  const envLocal = join(h.root, 'proj', '.env.local');
  mkdirSync(join(h.root, 'proj'));
  const code = await run(h, ['set', 'SPK_TEST_KEY', '--to', envLocal, '--as', 'APP_KEY']);
  assert.equal(code, 0);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), VALUE);
  assert.match(readFileSync(envLocal, 'utf8'), new RegExp(`^APP_KEY=${VALUE}$`, 'm'));
  assert.equal(statSync(envLocal).mode & 0o777, 0o600);
  assert.equal(h.clip.cleared, 1);
  assert.equal(h.clip.text, '');
  assert.equal(readWindow(h.userData)?.status, 'saved');
  assert.equal(readOp(h.userData), null);
  assert.deepEqual(readDeliveries(h.userData).SPK_TEST_KEY, [
    { kind: 'env-local', path: envLocal, var: 'APP_KEY' },
  ]);
  const out = h.output();
  assert.match(out, /SPK_TEST_KEY …5678 \(33\) · saved/);
  assert.match(out, /delivered: 1 files/);
  assert.match(out, /next: close the tab/);
  assert.doesNotMatch(out, /then: robin secret restart/);
  assert.ok(!out.includes(VALUE));
  const log = readFileSync(secretsPaths(h.userData).log, 'utf8');
  assert.ok(!log.includes(VALUE));
  assert.match(log, /"op":"set"/);
});

test('set --get same value: already current, nothing written', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', VALUE);
  const vault = secretsPaths(h.userData).vault;
  const before = statSync(vault).mtimeMs;
  await openWindow(h, 'SPK_TEST_KEY', ['--get']);
  h.clip.text = VALUE;
  const code = await run(h, ['set', 'SPK_TEST_KEY']);
  assert.equal(code, 0);
  assert.match(h.output(), /SPK_TEST_KEY …5678 \(33\) · already current/);
  assert.match(h.output(), /delivered: 0 files/);
  assert.equal(statSync(vault).mtimeMs, before);
  assert.equal(h.clip.cleared, 1);
});

test('set without a mint: refuses a name shadowed by the shell, reads nothing', async () => {
  const h = harness({ env: { SPK_TEST_KEY: 'from the shell' } });
  let reads = 0;
  h.deps.readStdin = async () => {
    reads++;
    return `${VALUE}\n`;
  };
  const envLocal = join(h.root, '.env.local');
  const code = await run(h, ['set', 'SPK_TEST_KEY', '--stdin', '--to', envLocal]);
  assert.equal(code, 2);
  assert.match(h.output(), /shell environment/);
  assert.equal(reads, 0);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), undefined);
  assert.equal(existsSync(envLocal), false);
});

test('set after a mint: shadowing never refuses — saves, delivers the rest, reports failed, exit 1', async () => {
  const h = harness();
  const envLocal = join(h.root, 'proj', '.env.local');
  mkdirSync(join(h.root, 'proj'));
  await openWindow(h);
  h.clip.text = VALUE;
  const { addDelivery } = await import('../../lib/secrets/deliveries.ts');
  addDelivery(h.userData, 'SPK_TEST_KEY', { kind: 'robin-env', var: 'SPK_TEST_KEY' });
  // The shadow appears after begin (begin would have refused it).
  h.deps.env = { SPK_TEST_KEY: 'from the shell' };
  const code = await run(h, ['set', 'SPK_TEST_KEY', '--to', envLocal, '--as', 'APP_KEY']);
  assert.equal(code, 1);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), VALUE);
  assert.match(readFileSync(envLocal, 'utf8'), new RegExp(`^APP_KEY=${VALUE}$`, 'm'));
  assert.equal(existsSync(secretsPaths(h.userData).robinEnv), false);
  const out = h.output();
  assert.match(out, /failed: Robin \.env SPK_TEST_KEY — shadowed by shell environment/);
  assert.match(out, /delivered: 1 files/);
  assert.doesNotMatch(out, /then: robin secret restart/);
  assert.equal(readWindow(h.userData)?.status, 'saved');
  assert.equal(readOp(h.userData), null);
});

test('begin: refuses up front when a recorded target of NAME is shadowed', async () => {
  const h = harness();
  const { addDelivery } = await import('../../lib/secrets/deliveries.ts');
  addDelivery(h.userData, 'SPK_TEST_KEY', { kind: 'robin-env', var: 'SPK_TEST_KEY' });
  mkdirSync(join(h.userData, 'config', 'secrets'), { recursive: true });
  writeFileSync(secretsPaths(h.userData).daemonEnv, 'SPK_TEST_KEY=x\n');
  assert.equal(await run(h, ['begin', 'acme', 'SPK_TEST_KEY']), 2);
  assert.match(h.output(), /refused: SPK_TEST_KEY is also defined in the daemon\.env/);
  assert.equal(readOp(h.userData), null);
});

test('set: refuses an un-ignored --to inside a repo, writes nothing', async () => {
  const h = harness({ git: () => ({ status: 1, stdout: '', stderr: '' }) });
  await openWindow(h);
  h.clip.text = VALUE;
  const envLocal = join(h.root, '.env.local');
  const code = await run(h, ['set', 'SPK_TEST_KEY', '--to', envLocal]);
  assert.equal(code, 2);
  assert.match(h.output(), /not gitignored/);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), undefined);
});

test('set: refuses ANTHROPIC_API_KEY', async () => {
  const h = harness();
  h.clip.text = VALUE;
  assert.equal(await run(h, ['set', 'ANTHROPIC_API_KEY', '--from-clipboard']), 2);
  assert.match(h.output(), /refused: ANTHROPIC_API_KEY/);
  assert.equal(await run(h, ['begin', 'acme', 'CLAUDE_CREDIT_KEY_ONE']), 2);
  assert.equal(existsSync(secretsPaths(h.userData).vault), false);
  assert.equal(readOp(h.userData), null);
});

test('set --wait timeout: exit 1 and the live-key warning', async () => {
  const h = harness();
  await openWindow(h);
  const later = new Date(NOW.getTime() + 30_000);
  h.deps.now = () => later;
  const code = await run(h, ['set', 'SPK_TEST_KEY', '--wait']);
  assert.equal(code, 1);
  assert.match(
    h.output(),
    /No copy seen in 2 min\. A acme key named robin-spk-test-key-20261113 may be live and unsaved — tell the operator\./,
  );
  assert.deepEqual(h.clip.notes, ['Click Copy on the acme tab']);
  assert.equal(readWindow(h.userData)?.expiresAt, new Date(NOW.getTime() + 150_000).toISOString());
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), undefined);
});

test('set --wait: extends the window and saves a fresh copy', async () => {
  let reads = 0;
  const h = harness();
  await openWindow(h);
  h.deps.clipboard = {
    read: () => (++reads > 2 ? VALUE : 'something the operator copied earlier'),
    clear: () => {},
    notify: () => {},
  };
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--wait']), 0);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), VALUE);
});

test('set: window for another name exits 2', async () => {
  const h = harness();
  await openWindow(h);
  h.clip.text = VALUE;
  assert.equal(await run(h, ['set', 'OTHER_TEST_KEY']), 2);
  assert.match(h.output(), /window is for SPK_TEST_KEY/);
});

test('set with no source, no window: delivers the stored value to a new --to', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', VALUE);
  h.clip.text = OTHER; // must be ignored: no window, no --from-clipboard
  const envLocal = join(h.root, '.env.local');
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--to', envLocal]), 0);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), VALUE);
  assert.match(readFileSync(envLocal, 'utf8'), new RegExp(`SPK_TEST_KEY=${VALUE}`));
  assert.match(h.output(), /already current/);
  assert.equal(h.clip.cleared, 0);
});

test('set: a failed clipboard clear still delivers and marks the window saved', async () => {
  const h = harness();
  await openWindow(h);
  h.deps.clipboard = {
    read: () => VALUE,
    clear: () => {
      throw new Error(`pbcopy failed near ${VALUE}`);
    },
    notify: () => {},
  };
  const envLocal = join(h.root, '.env.local');
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--to', envLocal]), 1);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), VALUE);
  assert.ok(existsSync(envLocal));
  assert.equal(readWindow(h.userData)?.status, 'saved');
  assert.equal(readOp(h.userData), null);
  const out = h.output();
  assert.match(out, /failed: could not clear the clipboard — pbcopy failed near \[redacted\]/);
  assert.ok(!out.includes(VALUE));
});

test('set --stdin with no window: saves (human path)', async () => {
  const h = harness();
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--stdin']), 0);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), VALUE);
});

test('set: rotation re-delivers recorded robin-env target and asks for restart', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', OTHER);
  await run(h, ['import']); // nothing in .env yet
  const robinEnv = secretsPaths(h.userData).robinEnv;
  mkdirSync(join(h.userData, 'config', 'secrets'), { recursive: true });
  writeFileSync(robinEnv, `SPK_TEST_KEY=${OTHER}\n`, { mode: 0o600 });
  const { addDelivery } = await import('../../lib/secrets/deliveries.ts');
  addDelivery(h.userData, 'SPK_TEST_KEY', { kind: 'robin-env', var: 'SPK_TEST_KEY' });
  addDelivery(h.userData, 'SPK_TEST_KEY', { kind: 'pipe', argv: ['vercel', 'env', 'add'] });
  await openWindow(h, 'SPK_TEST_KEY', ['--rotate']);
  h.clip.text = VALUE;
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY']), 0);
  assert.match(readFileSync(robinEnv, 'utf8'), new RegExp(`SPK_TEST_KEY=${VALUE}`));
  const out = h.output();
  assert.match(
    out,
    /pipes to re-run: run `robin secret pipe SPK_TEST_KEY -- vercel env add` \(a dialog asks the operator\)/,
  );
  assert.match(out, /then: robin secret restart/);
});

test('pipe: operator Deny (or dialog give-up) exits 2 and never spawns', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', VALUE);
  h.approve = false;
  const code = await run(h, ['pipe', 'SPK_TEST_KEY', '--', 'vercel', 'env', 'add', 'X']);
  assert.equal(code, 2);
  assert.match(
    h.output(),
    /The operator did not approve sending SPK_TEST_KEY to vercel; nothing sent\./,
  );
  assert.deepEqual(h.spawned, []);
  assert.equal(h.confirms.length, 1);
  assert.match(h.confirms[0].body, /SPK_TEST_KEY/);
  assert.match(h.confirms[0].body, /vercel env add X/);
  assert.ok(!h.confirms[0].body.includes(VALUE));
  assert.equal(readDeliveries(h.userData).SPK_TEST_KEY, undefined);
});

test('pipe: the old --confirmed flag is not accepted and never spawns', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', VALUE);
  h.approve = true;
  assert.equal(await run(h, ['pipe', 'SPK_TEST_KEY', '--confirmed', '--', 'gh', 'secret']), 2);
  assert.deepEqual(h.spawned, []);
  assert.deepEqual(h.confirms, []);
});

test('pipe: operator Send spawns and records the target', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', VALUE);
  h.approve = true;
  assert.equal(await run(h, ['pipe', 'SPK_TEST_KEY', '--', 'gh', 'secret']), 0);
  assert.deepEqual(h.spawned, [['gh', 'secret']]);
  assert.deepEqual(readDeliveries(h.userData).SPK_TEST_KEY, [
    { kind: 'pipe', argv: ['gh', 'secret'] },
  ]);
});

test('arm without an arm-session record exits 2', async () => {
  const h = harness();
  await run(h, ['begin', 'acme', 'SPK_TEST_KEY']);
  const code = await run(h, ['arm', '--tab', '7']);
  assert.equal(code, 2);
  assert.match(
    h.output(),
    /arm must be run as a bare command exactly `robin secret arm --tab <id>` within 10 s of the guard recording it \(no cd\/&&, no --tab=\); if hooks aren't installed run `robin secret install`/,
  );
  assert.equal(readWindow(h.userData), null);
});

test('arm: record for another tab exits 2 and writes nothing', async () => {
  const h = harness();
  await run(h, ['begin', 'acme', 'SPK_TEST_KEY']);
  writeArmSession(h.userData, { sessionId: 'sess-1', tabId: 8, at: NOW.toISOString() });
  assert.equal(await run(h, ['arm', '--tab', '7']), 2);
  assert.equal(readWindow(h.userData), null);
});

test('arm: refuses when a window file already exists', async () => {
  const h = harness();
  await openWindow(h);
  writeArmSession(h.userData, { sessionId: 'sess-1', tabId: 7, at: NOW.toISOString() });
  assert.equal(await run(h, ['arm', '--tab', '7']), 2);
  assert.match(h.output(), /A secret window is already open; run `robin secret abort` first\./);
});

test('arm: opens a 120 s window with universal script hashes, writes no script files, and prints the time', async () => {
  const h = harness();
  await openWindow(h);
  const w = readWindow(h.userData);
  assert.equal(w?.tabId, 7);
  assert.equal(w?.sessionId, 'sess-1');
  assert.equal(w?.name, 'SPK_TEST_KEY');
  assert.ok((w?.scriptHashes.length ?? 0) >= 6);
  // Scripts run inline only (a file could be swapped after the guard hashes it).
  assert.equal(existsSync(secretsPaths(h.userData).scriptsDir), false);
  assert.equal(w?.expiresAt, new Date(NOW.getTime() + 120_000).toISOString());
  assert.match(h.output(), /window open for tab 7 until \d\d:\d\d:\d\d/);
  assert.doesNotMatch(h.output(), /secret-scripts|sourcePath/);
  assert.match(h.output(), /inline/);
});

test('abort: open window → aborted + live-key warning; again → closed', async () => {
  const h = harness();
  await openWindow(h);
  assert.equal(await run(h, ['abort']), 0);
  assert.equal(readWindow(h.userData)?.status, 'aborted');
  assert.equal(readOp(h.userData), null);
  assert.match(h.output(), /may be live and unsaved/);
  assert.equal(await run(h, ['abort']), 0);
  assert.equal(readWindow(h.userData), null);
});

function rawWindow(h: Harness): void {
  writeWindow(h.userData, {
    sessionId: 's',
    tabId: 1,
    provider: 'acme',
    name: 'SPK_TEST_KEY',
    scriptHashes: [],
    clipboardHashAtArm: 'x',
    openedAt: NOW.toISOString(),
    expiresAt: NOW.toISOString(),
    status: 'open',
  });
}

test('abort: manual-mode window still warns (its flow clicks Create)', async () => {
  const h = harness();
  await run(h, ['begin', 'acme', 'SPK_TEST_KEY']);
  assert.equal(readOp(h.userData)?.mode, 'manual');
  rawWindow(h);
  assert.equal(await run(h, ['abort']), 0);
  assert.match(h.output(), /may be live and unsaved/);
  // manual --get mints nothing, so no warning
  const g = harness();
  await run(g, ['begin', 'acme', 'SPK_TEST_KEY', '--get']);
  rawWindow(g);
  assert.equal(await run(g, ['abort']), 0);
  assert.doesNotMatch(g.output(), /may be live/);
});

test('abort: get-mode window has no live-key warning', async () => {
  const h = harness();
  writeOp(h.userData, {
    provider: 'acme',
    name: 'SPK_TEST_KEY',
    mode: 'get',
    targets: [],
    startedAt: NOW.toISOString(),
  });
  rawWindow(h);
  assert.equal(await run(h, ['abort']), 0);
  assert.equal(readWindow(h.userData)?.status, 'aborted');
  assert.doesNotMatch(h.output(), /may be live/);
});

test('begin: unknown provider arms universal blind capture and prints the dashboard name', async () => {
  const h = harness();
  assert.equal(await run(h, ['begin', 'acme', 'SPK_TEST_KEY']), 0);
  const out = h.output();
  assert.match(out, /acme · universal · SPK_TEST_KEY/);
  assert.match(out, /universal blind capture scripts are armed automatically/);
  assert.match(out, /robin secret arm --tab <id>/);
  assert.match(out, /robin-spk-test-key-20261113/);
  assert.equal(readOp(h.userData)?.mode, 'manual');
});

test('begin: refuses while a window exists', async () => {
  const h = harness();
  await openWindow(h);
  assert.equal(await run(h, ['begin', 'acme', 'OTHER_TEST_KEY']), 2);
  assert.equal(readOp(h.userData)?.name, 'SPK_TEST_KEY');
});

test('begin google: prints reauth and arms nothing', async () => {
  const h = harness();
  assert.equal(await run(h, ['begin', 'google', 'GOOGLE_CALENDAR_REFRESH_TOKEN', '--rotate']), 0);
  assert.match(h.output(), /run: robin reauth google_calendar/);
  assert.equal(readOp(h.userData), null);
});

test('beginLines: recipe scripts with sha256, create-revoke rotate line', () => {
  const lines = beginLines({
    recipe: linear,
    provider: 'linear',
    name: 'LINEAR_API_KEY',
    mode: 'rotate',
    targets: linear.target ? [linear.target] : [],
    now: NOW,
  }).join('\n');
  assert.match(lines, /https:\/\/linear\.app/);
  assert.match(lines, /sha256 [0-9a-f]{64}/);
  assert.ok(lines.includes(linear.locateCopy as string));
  assert.match(
    lines,
    /At the revoke step, list the dashboard's key NAMES \(never values\) and ask the operator which to revoke, or "keep"\./,
  );
  assert.match(lines, /robin-linear-api-key-20261113/);
  const roll = beginLines({
    recipe: cloudflare,
    provider: 'cloudflare',
    name: 'CLOUDFLARE_API_TOKEN',
    mode: 'rotate',
    targets: [],
    now: NOW,
  }).join('\n');
  assert.doesNotMatch(roll, /revoke step, list/);
});

test('exec: runs with the names and never prints the value', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', VALUE);
  assert.equal(await run(h, ['exec', 'SPK_TEST_KEY', '--', 'node', '-v']), 0);
  assert.deepEqual(h.spawned, [['node', '-v']]);
  assert.equal(await run(h, ['exec', 'ANTHROPIC_API_KEY', '--', 'node']), 2);
});

test('restart, set, deliver: refresh the private-scan host cache (hosts only)', async () => {
  const h = harness();
  const sp = secretsPaths(h.userData);
  mkdirSync(join(h.userData, 'config', 'secrets'), { recursive: true });
  writeFileSync(sp.robinEnv, `TUNNEL_PUBLIC_URL=https://relay.quillsite.test/x?k=${OTHER}\n`, {
    mode: 0o600,
  });
  assert.equal(await run(h, ['restart']), 0);
  const cache = (): { hosts: string[] } => JSON.parse(readFileSync(sp.scanTerms, 'utf8'));
  assert.deepEqual(cache().hosts, ['relay.quillsite.test']);
  assert.ok(!readFileSync(sp.scanTerms, 'utf8').includes(OTHER), 'no value in the cache');

  writeFileSync(sp.robinEnv, 'BLOB_URL=https://store.quillsite.test/b\n', { mode: 0o600 });
  setMaster(h.userData, 'SPK_TEST_KEY', VALUE);
  assert.equal(await run(h, ['deliver', 'SPK_TEST_KEY']), 0);
  assert.deepEqual(cache().hosts, ['store.quillsite.test']);

  writeFileSync(sp.robinEnv, 'EDGE_URL=https://edge.quillsite.test/\n', { mode: 0o600 });
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--stdin']), 0);
  assert.deepEqual(cache().hosts, ['edge.quillsite.test']);

  // Read-only commands leave it alone.
  writeFileSync(sp.robinEnv, 'OTHER_URL=https://other.quillsite.test/\n', { mode: 0o600 });
  assert.equal(await run(h, ['list']), 0);
  assert.deepEqual(cache().hosts, ['edge.quillsite.test']);
});

test('restart: bounces the daemon and prints the /mcp line', async () => {
  const h = harness();
  assert.equal(await run(h, ['restart']), 0);
  assert.equal(h.restarts, 1);
  assert.match(h.output(), /run \/mcp in open Claude sessions that use Robin tools/);
});

test('deliveries: corrupt registry is reported, exit 1', async () => {
  const h = harness();
  const f = secretsPaths(h.userData).deliveries;
  mkdirSync(join(h.userData, 'state', 'runtime'), { recursive: true });
  writeFileSync(f, '{not json');
  assert.equal(await run(h, ['deliveries']), 1);
  assert.match(h.output(), /corrupt delivery registry/);
});

test('no subcommand output ever contains the fixture value', async () => {
  const h = harness();
  const robinEnv = secretsPaths(h.userData).robinEnv;
  mkdirSync(join(h.userData, 'config', 'secrets'), { recursive: true });
  writeFileSync(robinEnv, `IMPORTED_TEST_TOKEN=${OTHER}\n`, { mode: 0o600 });
  await run(h, ['import']);
  await openWindow(h);
  await run(h, ['set', 'SPK_TEST_KEY']); // unchanged clipboard
  await run(h, ['set', 'SPK_TEST_KEY', '--wait']); // timeout
  h.clip.text = VALUE;
  const envLocal = join(h.root, '.env.local');
  await run(h, ['set', 'SPK_TEST_KEY', '--to', envLocal]);
  await run(h, ['set', 'SPK_TEST_KEY', '--to', envLocal]);
  await run(h, ['abort']);
  await run(h, ['abort']);
  await run(h, ['set', 'SPK_TEST_KEY', '--stdin']);
  await run(h, ['set', 'ANTHROPIC_API_KEY', '--stdin']);
  await run(h, ['list']);
  await run(h, ['deliver', 'SPK_TEST_KEY']);
  await run(h, ['deliver', 'IMPORTED_TEST_TOKEN']);
  await run(h, ['deliveries']);
  await run(h, ['deliveries', '--prune']);
  await run(h, ['exec', 'SPK_TEST_KEY', '--', 'env']);
  // exec/pipe use a fake spawn, so this proves only that the CLI's own lines
  // carry no value; a real child that prints its input is caught by the
  // PostToolUse redaction hook, the actual backstop.
  h.approve = false;
  await run(h, ['pipe', 'SPK_TEST_KEY', '--', 'cat']);
  h.approve = true;
  await run(h, ['pipe', 'SPK_TEST_KEY', '--', 'cat']);
  await run(h, ['log', '--limit', '50']);
  await run(h, ['restart']);
  await run(h, ['nonsense']);
  await run(h, []);
  const out = h.output();
  assert.ok(out.length > 0);
  for (const v of [VALUE, OTHER]) {
    assert.ok(!out.includes(v), 'a key value reached the output');
    assert.ok(!out.includes(v.slice(0, 12)), 'a key prefix reached the output');
  }
  // Each value-holding path actually ran.
  for (const re of [
    /hasn't changed since arm/,
    /No copy seen in 2 min/,
    /SPK_TEST_KEY …5678 \(33\) · saved/,
    /already current/,
    /window closed/,
    /refused: ANTHROPIC_API_KEY/,
    /IMPORTED_TEST_TOKEN …9999 \(33\)/,
    /did not approve sending SPK_TEST_KEY/,
    /piped SPK_TEST_KEY …5678 \(33\) to cat · exit 0/,
    /\d{4}-\d\d-\d\dT\S+ set - SPK_TEST_KEY …5678 \(33\)/,
  ]) {
    assert.match(out, re);
  }
});

test('set --wait with no window: only a copy made during the wait counts', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', OTHER);
  h.clip.text = 'https://example.com/a-long-url-that-matches-the-default-shape';
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--wait']), 1);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), OTHER);
  let reads = 0;
  h.deps.clipboard = {
    read: () =>
      ++reads > 3 ? VALUE : 'https://example.com/a-long-url-that-matches-the-default-shape',
    clear: () => {},
    notify: () => {},
  };
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--wait']), 0);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), VALUE);
});

test('set --from-clipboard with no window: refused, nothing read', async () => {
  const h = harness();
  h.clip.text = VALUE;
  let reads = 0;
  h.deps.clipboard = {
    read: () => {
      reads++;
      return VALUE;
    },
    clear: () => {},
    notify: () => {},
  };
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--from-clipboard']), 2);
  assert.match(h.output(), /no armed window — use --wait so the copy is fresh/);
  assert.equal(reads, 0);
  assert.equal(getMaster(h.userData, 'SPK_TEST_KEY'), undefined);
});

test('set: pending create op without a window is refused for --wait and --from-clipboard', async () => {
  const h = harness();
  await run(h, ['begin', 'acme', 'SPK_TEST_KEY']);
  for (const src of ['--wait', '--from-clipboard']) {
    assert.equal(await run(h, ['set', 'SPK_TEST_KEY', src]), 2);
  }
  assert.match(
    h.output(),
    /pending manual for SPK_TEST_KEY has no armed window; run `robin secret arm --tab <id>` first/,
  );
});

test('every --wait suggestion carries the Bash timeout hint', async () => {
  const h = harness();
  await openWindow(h);
  await run(h, ['set', 'SPK_TEST_KEY']); // unchanged → retry line
  const lines = h
    .output()
    .split('\n')
    .filter((l) => l.includes('--wait'));
  assert.ok(lines.length >= 2);
  for (const l of lines) assert.match(l, /timeout of at least 150000 ms/);
});

test('set --wait timeout in get mode: no live-key warning', async () => {
  const h = harness();
  writeOp(h.userData, {
    provider: 'acme',
    name: 'SPK_TEST_KEY',
    mode: 'get',
    targets: [],
    startedAt: NOW.toISOString(),
  });
  rawWindow(h);
  h.deps.now = () => new Date(NOW.getTime() - 1000); // window not yet expired
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--wait']), 1);
  assert.match(
    h.output(),
    /(No copy seen in 2 min\.|didn't look like a acme key — copy only the key itself\.) Nothing saved\./,
  );
  assert.doesNotMatch(h.output(), /may be live/);
  assert.doesNotMatch(h.output(), /may be live/);
});

test('log --limit 0 prints nothing', async () => {
  const h = harness();
  await run(h, ['begin', 'acme', 'SPK_TEST_KEY']);
  writeArmSession(h.userData, { sessionId: 's', tabId: 7, at: NOW.toISOString() });
  await run(h, ['arm', '--tab', '7']);
  const before = h.lines.length;
  assert.equal(await run(h, ['log', '--limit', '0']), 0);
  assert.equal(h.lines.length, before);
});

test('abort: unreadable window → one message plus the live-key warning', async () => {
  const h = harness();
  await run(h, ['begin', 'acme', 'SPK_TEST_KEY', '--rotate']);
  writeFileSync(secretsPaths(h.userData).window, '{}');
  assert.equal(await run(h, ['abort']), 0);
  const out = h.output();
  assert.match(out, /window closed \(its file was unreadable\)/);
  assert.match(out, /robin-spk-test-key-20261113 may be live and unsaved/);
  assert.equal(existsSync(secretsPaths(h.userData).window), false);
});

test('arm: op with an unparseable startedAt counts as stale', async () => {
  const h = harness();
  writeOp(h.userData, {
    provider: 'acme',
    name: 'SPK_TEST_KEY',
    mode: 'manual',
    targets: [],
    startedAt: 'not a date',
  });
  writeArmSession(h.userData, { sessionId: 's', tabId: 7, at: NOW.toISOString() });
  assert.equal(await run(h, ['arm', '--tab', '7']), 2);
  assert.match(h.output(), /over 1 h old/);
  assert.equal(readWindow(h.userData), null);
});

test('set: target written but registry write fails → delivered but not recorded', async () => {
  const h = harness();
  await openWindow(h);
  h.clip.text = VALUE;
  const envLocal = join(h.root, '.env.local');
  // Only the registry write fails: its tmp path is taken by a directory.
  mkdirSync(`${secretsPaths(h.userData).deliveries}.tmp-${process.pid}`);
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--to', envLocal]), 1);
  assert.equal(readWindow(h.userData)?.status, 'saved');
  const out = h.output();
  assert.doesNotMatch(out, /^failed:/m);
  assert.match(readFileSync(envLocal, 'utf8'), new RegExp(`SPK_TEST_KEY=${VALUE}`));
  assert.match(out, /delivered: 1 files/);
  assert.match(out, /delivered but not recorded \(a rotation won't update it\): \S+\.env\.local/);
  assert.doesNotMatch(out, /failed: \S+\.env\.local/);
  assert.ok(!out.includes(VALUE));
});

test('confirm dialog script: escapes \\ and ", Deny is default and cancel, gives up at 120 s', () => {
  assert.equal(appleScriptString('a"b\\c\nd'), '"a\\"b\\\\c\\nd"');
  const script = confirmScript('T', 'say "hi"');
  assert.match(
    script,
    /buttons \{"Deny", "Send"\} default button "Deny" cancel button "Deny" giving up after 120$/,
  );
  assert.ok(script.includes('"say \\"hi\\""'));
});

test('set --wait timeout with no op at all: only "No copy seen in 2 min."', async () => {
  const h = harness();
  h.clip.text = 'already there before the wait started';
  assert.equal(await run(h, ['set', 'SPK_TEST_KEY', '--wait']), 1);
  assert.equal(h.output(), 'No copy seen in 2 min.');
});

test('pipe dialog: bidi and zero-width chars in argv are shown escaped', async () => {
  const h = harness();
  setMaster(h.userData, 'SPK_TEST_KEY', VALUE);
  h.approve = false;
  await run(h, ['pipe', 'SPK_TEST_KEY', '--', 'gh', 'secret', 'set', 'safe\u202Ehs.lit\u200Bcat']);
  const body = h.confirms[0].body;
  assert.ok(!/[^\x20-\x7e\n]/.test(body), 'only printable ASCII (and newlines) in the dialog');
  assert.ok(body.includes('"safe\\u202ehs.lit\\u200bcat"'));
  assert.equal(dialogWord('a\u2066b'), '"a\\u2066b"');
  assert.equal(dialogWord('plain-word'), 'plain-word');
});

test('default confirm runs /usr/bin/osascript with a fixed env, Send only', () => {
  const calls: { file: string; env: unknown }[] = [];
  const confirm = (out: string | Error) =>
    macConfirmWith((file, _args, opts) => {
      calls.push({ file, env: opts.env });
      if (out instanceof Error) throw out;
      return out;
    });
  assert.equal(confirm('button returned:Send, gave up:false')('t', 'b'), true);
  assert.equal(confirm('button returned:, gave up:true')('t', 'b'), false);
  assert.equal(confirm(new Error('User canceled. (-128)'))('t', 'b'), false);
  for (const c of calls) {
    assert.equal(c.file, '/usr/bin/osascript');
    assert.deepEqual(c.env, { PATH: '/usr/bin:/bin' });
  }
});

test('install / uninstall: hooks pinned to this userData + rule file, under a temp HOME', async () => {
  const h = harness();
  const home = join(h.root, 'home');
  h.deps.home = home;
  const dist = join(h.root, 'dist');
  h.deps.distRoot = dist;
  // Not built: exit 1, nothing written (Ruling 16).
  assert.equal(await run(h, ['install']), 1);
  assert.match(
    h.output(),
    /secret hooks: skipped — run pnpm build first, then robin secret install/,
  );
  assert.equal(existsSync(join(home, '.claude')), false);
  mkdirSync(join(dist, 'lib', 'secrets', 'hooks'), { recursive: true });
  writeFileSync(join(dist, 'lib', 'secrets', 'hooks', 'guard.js'), '');
  writeFileSync(join(dist, 'lib', 'secrets', 'hooks', 'post-tool.js'), '');
  assert.equal(await run(h, ['install']), 0);
  const settingsPath = join(home, '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const pre = settings.hooks.PreToolUse[0].hooks[0].command as string;
  const post = settings.hooks.PostToolUse[0].hooks[0].command as string;
  assert.ok(pre.includes(`ROBIN_USER_DATA_DIR='${h.userData}'`));
  assert.ok(post.includes(`ROBIN_USER_DATA_DIR='${h.userData}'`));
  const rule = join(home, '.claude', 'rules', 'secrets.md');
  assert.ok(existsSync(rule));
  const out = h.output();
  assert.match(out, /hooks: installed PreToolUse \+ PostToolUse in .*settings\.json/);
  assert.match(out, /rule file: .*secrets\.md/);

  assert.equal(await run(h, ['uninstall']), 0);
  const after = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(after.hooks.PreToolUse, undefined);
  assert.equal(after.hooks.PostToolUse, undefined);
  assert.equal(existsSync(rule), false);
  assert.match(h.output(), /hooks: removed/);
});

test('begin manual --get: prints universal get order; the op mints nothing', async () => {
  const h = harness();
  assert.equal(await run(h, ['begin', 'acme', 'SPK_TEST_KEY', '--get']), 0);
  const out = h.output();
  assert.match(out, /acme · universal get · SPK_TEST_KEY/);
  assert.match(out, /approval: none/);
  assert.match(out, /--wait — give the Bash call a timeout of at least 150000 ms/);
  assert.doesNotMatch(out, /click Create|dashboard key name/);
  assert.equal(readOp(h.userData)?.mode, 'get');
});

test('begin manual --rotate: universal create order plus the revoke guidance', async () => {
  const h = harness();
  assert.equal(await run(h, ['begin', 'acme', 'SPK_TEST_KEY', '--rotate']), 0);
  const out = h.output();
  assert.match(out, /acme · universal rotate · SPK_TEST_KEY/);
  assert.match(out, /click Create/);
  assert.match(out, /At the revoke step, list the dashboard's key NAMES \(never values\)/);
  assert.equal(readOp(h.userData)?.mode, 'rotate');
});

test('begin: auto-detects agy vs claude from env and distinguishes free auto-create vs paid OK pause', async () => {
  const hAgy = harness();
  hAgy.deps.env = { ANTIGRAVITY_CLI: '1' };
  assert.equal(await run(hAgy, ['begin', 'vercel', 'VERCEL_TOKEN']), 0);
  const agyOut = hAgy.output();
  assert.match(agyOut, /next \(agy\):/);
  assert.match(agyOut, /auto-create without pausing for OK/);
  assert.match(agyOut, /script copyNow sha256 [0-9a-f]{64} \(run with evaluate_script function/);
  assert.doesNotMatch(agyOut, /run with javascript_tool/);

  const hPaid = harness();
  hPaid.deps.env = { CLAUDECODE: '1' };
  assert.equal(await run(hPaid, ['begin', 'anthropic', 'CLAUDE_API_KEY']), 0);
  const paidOut = hPaid.output();
  assert.match(paidOut, /next \(claude\):/);
  assert.match(paidOut, /pause for operator OK before creating\/rolling/);
});

test('abort: clears clipboard when it holds a fresh key-shaped copy, preserves unrelated text, cleans scripts', async () => {
  const h1 = harness();
  await openWindow(h1);
  h1.clip.text = 'spk_test_FAKEunsavedKey1234567890';
  assert.equal(await run(h1, ['abort']), 0);
  assert.equal(h1.clip.text, '');
  assert.equal(existsSync(secretsPaths(h1.userData).scriptsDir), false);

  const h2 = harness();
  await openWindow(h2);
  h2.clip.text = 'hello world unrelated notes';
  assert.equal(await run(h2, ['abort']), 0);
  assert.equal(h2.clip.text, 'hello world unrelated notes');
});

test('check: prints variable names and safe fingerprints only, masks short values, rejects directories', async () => {
  const h = harness();
  const envFile = join(h.root, '.env.local');
  const secretVal = 'spk_test_FAKEcheckSecretValueabcd';
  writeFileSync(envFile, `MODE=quick\nEMPTY=\nMY_API_KEY=${secretVal}\n`);
  assert.equal(await run(h, ['check', envFile]), 0);
  const out = h.output();
  assert.match(out, /MY_API_KEY …abcd \(33\)/);
  assert.match(out, /MODE \(5 chars\)/);
  assert.match(out, /EMPTY \(empty\)/);
  assert.equal(out.includes(secretVal), false);
  assert.equal(out.includes('uick'), false);

  assert.equal(await run(h, ['check', h.root]), 2);
  assert.match(h.output(), /not a regular file/);
});

test('mint gcp: requires pending begin op, enforces macOS dialog, mints via execFile, never leaks key', async () => {
  const fakeGcpKey = ['AIza', 'Sy', 'FAKE'.repeat(7), 'abcdE'].join('');
  const calls: Array<{ bin: string; args: string[] }> = [];
  const h = harness();
  h.deps.execFile = (bin, args) => {
    calls.push({ bin, args });
    if (args[0] === 'auth') return { status: 0, stdout: 'user@example.test\n', stderr: '' };
    if (args[0] === 'config') return { status: 0, stdout: 'demo-project-123\n', stderr: '' };
    if (args.includes('create')) {
      return {
        status: 0,
        stdout: JSON.stringify({
          response: { name: 'projects/demo-project-123/locations/global/keys/k1' },
        }),
        stderr: '',
      };
    }
    if (args.includes('get-key-string')) {
      return { status: 0, stdout: JSON.stringify({ keyString: fakeGcpKey }), stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };

  // Refuses without pending begin op
  assert.equal(await run(h, ['mint', 'gcp', 'GOOGLE_PLACES_API_KEY']), 2);

  // Begin detects gcloud CLI-first
  const target = join(h.root, 'app', '.env.local');
  mkdirSync(join(h.root, 'app'), { recursive: true });
  assert.equal(
    await run(h, [
      'begin',
      'gcp',
      'GOOGLE_PLACES_API_KEY',
      '--api-target',
      'places.googleapis.com',
      '--to',
      target,
    ]),
    0,
  );
  assert.match(h.output(), /cli-first: gcloud is authenticated \(project: demo-project-123/);

  // Operator denies dialog -> nothing minted
  h.approve = false;
  assert.equal(await run(h, ['mint', 'gcp', 'GOOGLE_PLACES_API_KEY']), 2);
  assert.equal(
    calls.some((c) => c.args.includes('create')),
    false,
  );

  // Operator approves -> minted, stored in vault & .env.local, never printed
  h.approve = true;
  assert.equal(await run(h, ['mint', 'gcp', 'GOOGLE_PLACES_API_KEY']), 0);
  const out = h.output();
  assert.match(out, /GOOGLE_PLACES_API_KEY …bcdE \(39\) · saved/);
  assert.equal(out.includes(fakeGcpKey), false);
  assert.equal(
    readEnvFile(secretsPaths(h.userData).vault).get('GOOGLE_PLACES_API_KEY'),
    fakeGcpKey,
  );
  assert.equal(readEnvFile(target).get('GOOGLE_PLACES_API_KEY'), fakeGcpKey);
  assert.equal(readOp(h.userData), null);

  // robin secret list reflects minted keys with their date
  assert.equal(await run(h, ['list']), 0);
  assert.match(h.output(), /GOOGLE_PLACES_API_KEY …bcdE \(39\) · set /);
});

test('beginLines: "run precheck" only when the recipe has one; wait hint has no parentheses', () => {
  const args = {
    provider: 'linear',
    name: 'LINEAR_API_KEY',
    mode: 'create' as const,
    targets: [],
    now: NOW,
  };
  const without = beginLines({ ...args, recipe: { ...linear, precheck: undefined } }).join('\n');
  assert.doesNotMatch(without, /precheck/);
  const withIt = beginLines({ ...args, recipe: { ...linear, precheck: 'return {ok:true}' } }).join(
    '\n',
  );
  assert.match(withIt, /run precheck \(must return \{ok:true\}\)/);
  assert.match(without, /--wait — give the Bash call a timeout of at least 150000 ms/);
  assert.doesNotMatch(without, /\(give the Bash call/);
  assert.match(without, /script copyNow sha256 [0-9a-f]{64}/);
  assert.match(without, /script selectOnly sha256 [0-9a-f]{64}/);
});

test('uninstall: a corrupt settings.json says unreadable, exit 1', async () => {
  const h = harness();
  const home = join(h.root, 'home');
  h.deps.home = home;
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), '{ nope');
  assert.equal(await run(h, ['uninstall']), 1);
  assert.match(h.output(), /hooks: settings\.json unreadable/);
  assert.doesNotMatch(h.output(), /none installed \(hooks\)|hooks: none installed/);
});

test('install / uninstall --client agy: installs only agy plugin + prints caveat without touching ~/.claude', async () => {
  const h = harness();
  const home = join(h.root, 'home');
  h.deps.home = home;
  const dist = join(h.root, 'dist');
  h.deps.distRoot = dist;
  mkdirSync(join(dist, 'lib', 'secrets', 'hooks'), { recursive: true });
  writeFileSync(join(dist, 'lib', 'secrets', 'hooks', 'guard.js'), '');
  writeFileSync(join(dist, 'lib', 'secrets', 'hooks', 'post-tool.js'), '');

  assert.equal(await run(h, ['install', '--client', 'agy']), 0);
  assert.equal(existsSync(join(home, '.claude')), false);
  const agyHooksPath = join(home, '.gemini', 'config', 'plugins', 'robin', 'hooks.json');
  const agyRulePath = join(home, '.gemini', 'config', 'plugins', 'robin', 'rules', 'AGENTS.md');
  assert.equal(existsSync(agyHooksPath), true);
  assert.equal(existsSync(agyRulePath), true);
  const hooks = JSON.parse(readFileSync(agyHooksPath, 'utf8'));
  assert.ok(hooks['robin-secrets']);
  assert.ok(
    hooks['robin-secrets'].PreToolUse[0].hooks[0].command.includes(
      `ROBIN_USER_DATA_DIR='${h.userData}'`,
    ),
  );
  const out = h.output();
  assert.match(out, /PostToolUse/i);
  assert.match(out, /onFailure/i);
  assert.match(out, /redaction|redact/i);

  assert.equal(await run(h, ['uninstall', '--client=agy']), 0);
  const after = JSON.parse(readFileSync(agyHooksPath, 'utf8'));
  assert.equal(after['robin-secrets'], undefined);
  assert.equal(existsSync(agyRulePath), false);
  assert.equal(existsSync(join(home, '.claude')), false);
});

test('install --client=all: installs both Claude and agy and prints agy caveat', async () => {
  const h = harness();
  const home = join(h.root, 'home');
  h.deps.home = home;
  const dist = join(h.root, 'dist');
  h.deps.distRoot = dist;
  mkdirSync(join(dist, 'lib', 'secrets', 'hooks'), { recursive: true });
  writeFileSync(join(dist, 'lib', 'secrets', 'hooks', 'guard.js'), '');
  writeFileSync(join(dist, 'lib', 'secrets', 'hooks', 'post-tool.js'), '');

  assert.equal(await run(h, ['install', '--client=all']), 0);
  assert.equal(existsSync(join(home, '.claude', 'settings.json')), true);
  assert.equal(existsSync(join(home, '.claude', 'rules', 'secrets.md')), true);
  assert.equal(existsSync(join(home, '.gemini', 'config', 'plugins', 'robin', 'hooks.json')), true);
  assert.equal(
    existsSync(join(home, '.gemini', 'config', 'plugins', 'robin', 'rules', 'AGENTS.md')),
    true,
  );
  const out = h.output();
  assert.match(out, /PostToolUse/i);
  assert.match(out, /onFailure/i);
  assert.match(out, /redaction|redact/i);
});

test('install --client invalid: exits 2 without writing files', async () => {
  const h = harness();
  const home = join(h.root, 'home');
  h.deps.home = home;
  assert.equal(await run(h, ['install', '--client', 'bogus']), 2);
  assert.match(h.output(), /Invalid client target/);
  assert.equal(existsSync(join(home, '.claude')), false);
  assert.equal(existsSync(join(home, '.gemini')), false);
});
