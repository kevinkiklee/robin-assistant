import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { clearRole, writeRole } from '../../lib/cloud/role.ts';
import { dbFilePath, pidFilePath } from '../../lib/paths.ts';
import { enqueueJob } from '../scheduler/claim.ts';
import { Scheduler } from '../scheduler/runner.ts';
import { Daemon } from './daemon.ts';

function freshUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'robin-daemon-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  mkdirSync(join(dir, 'state', 'runtime'), { recursive: true });
  mkdirSync(join(dir, 'observability', 'logs'), { recursive: true });
  mkdirSync(join(dir, 'config'), { recursive: true });
  return dir;
}

test('daemon: start writes pidfile, stop removes it', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;

  const daemon = new Daemon();
  daemon.registerHandler('test.noop', async () => {});
  const startPromise = daemon.start({ foreground: true });

  // Let it tick once
  await sleep(100);

  assert.ok(existsSync(pidFilePath(userData)), 'pidfile should exist while daemon runs');
  await daemon.stop('test');
  await startPromise.catch(() => {});
  assert.ok(!existsSync(pidFilePath(userData)), 'pidfile should be removed after stop');
});

test('daemon: start writes the private-scan host cache (hosts only)', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;
  mkdirSync(join(userData, 'config', 'secrets'), { recursive: true });
  writeFileSync(
    join(userData, 'config', 'secrets', '.env'),
    'ROBIN_FAKE_TUNNEL_URL=https://relay.quillsite.test/x\n',
  );
  const daemon = new Daemon();
  const startPromise = daemon.start({ foreground: true });
  await sleep(100);
  await daemon.stop('test');
  await startPromise.catch(() => {});
  delete process.env.ROBIN_FAKE_TUNNEL_URL; // loadEnvFile copied it in
  const cache = JSON.parse(
    readFileSync(
      join(userData, 'state', 'runtime', 'scan-terms', 'private-scan-terms.json'),
      'utf8',
    ),
  );
  assert.deepEqual(cache.hosts, ['relay.quillsite.test']);
});

test('daemon: session_end hook reads transcript and writes session.captured event', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;

  // The hook only reads transcripts under ~/.claude/projects, so give it a fake HOME.
  const prevHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), 'robin-daemon-home-'));
  mkdirSync(join(home, '.claude', 'projects', 'p'), { recursive: true });
  process.env.HOME = home;
  // Build a synthetic Claude Code transcript .jsonl: one user turn, one assistant turn
  const transcriptPath = join(home, '.claude', 'projects', 'p', 'fake-transcript.jsonl');
  writeFileSync(
    transcriptPath,
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'what is the daemon hook test verifying' },
    }) +
      '\n' +
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: 'It POSTs a synthetic session_end and asserts a session.captured event lands.',
        },
      }) +
      '\n',
  );

  const daemon = new Daemon();
  // Port 0 = OS-assigned. Without this the test collides with any running daemon on 41273.
  const startPromise = daemon.start({ foreground: true, httpPort: 0 });
  // Wait for HTTP server to be listening + port assigned
  let port: number | undefined;
  for (let i = 0; i < 30; i++) {
    port = daemon.getHttpPort();
    if (port) break;
    await sleep(100);
  }
  assert.ok(port, 'daemon http server should be bound');

  const res = await fetch(`http://127.0.0.1:${port}/hooks/session_end`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 'hook-test-session', transcript_path: transcriptPath }),
  });
  const responseBody = await res.text();
  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${responseBody}`);

  // Give the hook handler a moment to read+capture the file
  await sleep(500);

  const db = openDb(dbFilePath(userData));
  const allEvents = db.prepare(`SELECT kind FROM events`).all() as Array<{ kind: string }>;
  const ev = db
    .prepare(`SELECT id, payload FROM events WHERE kind = 'session.captured' LIMIT 1`)
    .get() as { id: number; payload: string } | undefined;
  closeDb(db);

  await daemon.stop('test');
  await startPromise.catch(() => {});
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;

  assert.ok(
    ev,
    `expected a session.captured event from the hook; all event kinds: ${JSON.stringify(allEvents.map((e) => e.kind))}`,
  );
  const payload = JSON.parse(ev.payload);
  assert.equal(payload.sessionId, 'hook-test-session');
});

test('daemon: claims and runs a queued no-op job', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;

  // Pre-seed a manual job
  const db = openDb(dbFilePath(userData));
  applyMigrations(db, allMigrations);
  enqueueJob(db, {
    name: 'test.noop',
    trigger_kind: 'manual',
    scheduled_at: new Date().toISOString(),
  });
  closeDb(db);

  let calls = 0;
  const daemon = new Daemon();
  daemon.registerHandler('test.noop', async () => {
    calls++;
  });

  const startPromise = daemon.start({ foreground: true });
  await sleep(1500); // tick interval is 1s
  await daemon.stop('test');
  await startPromise.catch(() => {});

  assert.ok(calls >= 1, `expected handler to be called at least once, got ${calls}`);
});

test('daemon: hook receipts are not persisted as invariant.check events', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;

  const daemon = new Daemon();
  const startPromise = daemon.start({ foreground: true, httpPort: 0 });
  let port: number | undefined;
  for (let i = 0; i < 30; i++) {
    port = daemon.getHttpPort();
    if (port) break;
    await sleep(100);
  }
  assert.ok(port, 'daemon http server should be bound');

  // session_end is the only hook that reaches the generic onHook receipt path
  // (session_start / user_prompt_submit have dedicated early-return routes). We omit
  // transcript_path so the capture pipeline is skipped — isolating the receipt write.
  // Before the fix each POST appended an 'invariant.check' event — 27k of these (all
  // 'hook.session_end') accumulated in the live DB.
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/hooks/session_end`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: `s${i}` }),
    });
    assert.equal(res.status, 200);
  }
  await sleep(200);

  const db = openDb(dbFilePath(userData));
  const n = db.prepare(`SELECT count(*) AS n FROM events WHERE kind = 'invariant.check'`).get() as {
    n: number;
  };
  closeDb(db);

  await daemon.stop('test');
  await startPromise.catch(() => {});

  assert.equal(n.n, 0, 'hook receipts must not be written as invariant.check events');
});

test('LOCAL_ONLY_JOBS names real cognition jobs (a rename would silently hold it in local-only)', async () => {
  const { LOCAL_ONLY_JOBS } = await import('./daemon.ts');
  const { COGNITION_JOBS } = await import('../../brain/cognition/jobs.ts');
  const names = new Set(COGNITION_JOBS.map((j) => j.name));
  for (const n of LOCAL_ONLY_JOBS) assert.ok(names.has(n), `${n} is not a cognition job`);
});

test('daemon: mac-locked exits 0 without opening the DB', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;
  writeRole(userData, { role: 'mac-locked', host: 'example-vm', at: '2026-11-02T00:00:00.000Z' });
  let opened = 0;
  const exits: number[] = [];
  const daemon = new Daemon();
  await daemon.start({
    httpPort: 0,
    openDb: () => {
      opened++;
      throw new Error('must not open');
    },
    exit: (c) => {
      exits.push(c);
    },
  });
  assert.equal(opened, 0);
  assert.deepEqual(exits, [0]);
  assert.ok(!existsSync(pidFilePath(userData)), 'no pidfile written');
  assert.ok(!existsSync(dbFilePath(userData)), 'db never created');
});

test('daemon: vm-dry-run never starts the scheduler but serves health', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;
  writeFileSync(join(userData, 'config', 'policies.yaml'), 'power:\n  state: active\n');
  writeRole(userData, { role: 'vm-dry-run', at: '2026-11-02T00:00:00.000Z' });
  let schedulers = 0;
  const daemon = new Daemon();
  daemon.registerHandler('test.noop', async () => {});
  const p = daemon.start({
    foreground: true,
    httpPort: 0,
    schedulerFactory: (o) => {
      schedulers++;
      return new Scheduler(o);
    },
  });
  await sleep(150);
  assert.equal(schedulers, 0);
  const port = daemon.getHttpPort();
  assert.ok(port, 'http is up');
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(res.status, 200);
  await daemon.stop('test');
  await p.catch(() => {});
});

test('daemon: no role -> scheduler starts exactly as before', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;
  let schedulers = 0;
  const daemon = new Daemon();
  const p = daemon.start({
    foreground: true,
    httpPort: 0,
    schedulerFactory: (o) => {
      schedulers++;
      return new Scheduler(o);
    },
  });
  await sleep(150);
  assert.equal(schedulers, 1);
  await daemon.stop('test');
  await p.catch(() => {});
});

test('daemon: scheduler isPaused follows a live role flip none -> vm-dry-run', async () => {
  const userData = freshUserData();
  process.env.ROBIN_USER_DATA_DIR = userData;
  writeFileSync(join(userData, 'config', 'policies.yaml'), 'power:\n  state: active\n');
  let captured: ConstructorParameters<typeof Scheduler>[0] | undefined;
  const daemon = new Daemon();
  const p = daemon.start({
    foreground: true,
    httpPort: 0,
    schedulerFactory: (o) => {
      captured = o;
      return new Scheduler(o);
    },
  });
  await sleep(150);
  assert.ok(captured);
  assert.equal(captured.isPaused(), false);
  writeRole(userData, { role: 'vm-dry-run', at: '2026-11-02T00:00:00.000Z' });
  assert.equal(captured.isPaused(), true);
  // A paused scheduler claims nothing, whatever is queued.
  const jobDb = captured.db;
  const id = enqueueJob(jobDb, {
    name: 'test.noop',
    trigger_kind: 'manual',
    scheduled_at: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(await new Scheduler(captured).tickOnce(), false);
  const row = jobDb.prepare('SELECT state FROM jobs WHERE id = ?').get(id) as { state: string };
  assert.equal(row.state, 'pending');
  clearRole(userData);
  assert.equal(captured.isPaused(), false);
  await daemon.stop('test');
  await p.catch(() => {});
});

test('LOCAL_ONLY_JOBS includes embedder.run', async () => {
  const { LOCAL_ONLY_JOBS } = await import('./daemon.ts');
  assert.ok(LOCAL_ONLY_JOBS.includes('embedder.run'));
});

test('daemon: skips RecallReadWorker when dbPath === ":memory:" and still serves hooks', async () => {
  const userData = freshUserData();
  mkdirSync(join(userData, 'content', 'knowledge'), { recursive: true });
  writeFileSync(join(userData, 'content', 'knowledge', 'knitting.md'), 'Acme Lace Merino');
  writeFileSync(
    join(userData, 'config', 'recall-topics.yaml'),
    'topics:\n  - id: knitting\n    match: [yarn, skein]\n    docs: [content/knowledge/knitting.md]\n',
  );
  process.env.ROBIN_USER_DATA_DIR = userData;

  const daemon = new Daemon();
  const startPromise = daemon.start({
    foreground: true,
    httpPort: 0,
    dbPath: ':memory:',
  });
  try {
    let port: number | undefined;
    for (let i = 0; i < 30; i++) {
      port = daemon.getHttpPort();
      if (port) break;
      await sleep(50);
    }
    assert.ok(port, 'daemon http server should be bound');
    assert.equal(
      daemon.getRecallReadWorker(),
      undefined,
      'must skip RecallReadWorker for :memory:',
    );

    const res = await fetch(`http://127.0.0.1:${port}/hooks/user_prompt_submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'which yarn for lace scarf', session_id: 'mem-1' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      hookSpecificOutput: { additionalContext?: string };
    };
    assert.match(body.hookSpecificOutput.additionalContext ?? '', /Acme Lace Merino/);
  } finally {
    await daemon.stop('test');
    await startPromise.catch(() => {});
  }
});

test('daemon: instantiates RecallReadWorker for file DB, flushes RecallLogQueue and closes worker on stop()', async () => {
  const userData = freshUserData();
  mkdirSync(join(userData, 'content', 'knowledge'), { recursive: true });
  writeFileSync(join(userData, 'content', 'knowledge', 'baking.md'), 'Rye Starter 80%');
  writeFileSync(
    join(userData, 'config', 'recall-topics.yaml'),
    'topics:\n  - id: baking\n    match: [sourdough, starter]\n    docs: [content/knowledge/baking.md]\n',
  );
  process.env.ROBIN_USER_DATA_DIR = userData;

  const daemon = new Daemon();
  const startPromise = daemon.start({
    foreground: true,
    httpPort: 0,
  });
  let rw: ReturnType<Daemon['getRecallReadWorker']> | undefined;
  try {
    let port: number | undefined;
    for (let i = 0; i < 30; i++) {
      port = daemon.getHttpPort();
      if (port) break;
      await sleep(50);
    }
    assert.ok(port, 'daemon http server should be bound');
    rw = daemon.getRecallReadWorker();
    assert.ok(rw, 'file-backed daemon should instantiate RecallReadWorker');

    const res = await fetch(`http://127.0.0.1:${port}/hooks/user_prompt_submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: 'checking my sourdough starter hydration',
        session_id: 'file-1',
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      hookSpecificOutput: { additionalContext?: string };
    };
    assert.match(body.hookSpecificOutput.additionalContext ?? '', /Rye Starter 80%/);
    assert.equal(rw.isReady, true);
  } finally {
    await daemon.stop('test');
    await startPromise.catch(() => {});
  }

  assert.equal(rw?.isReady, false, 'stop() must close RecallReadWorker');
  assert.equal(daemon.getRecallReadWorker(), undefined);

  const checkDb = openDb(dbFilePath(userData));
  const logged = checkDb
    .prepare(`SELECT COUNT(*) AS n FROM recall_log WHERE session_id = 'file-1'`)
    .get() as { n: number };
  closeDb(checkDb);
  assert.equal(logged.n, 1, 'stop() must flush RecallLogQueue before closing db');
});

async function getUnusedPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('unexpected address')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('daemon: HTTP port honors ROBIN_HTTP_PORT fallback and ROBIN_DAEMON_HTTP_PORT precedence', async () => {
  const prevDaemonPort = process.env.ROBIN_DAEMON_HTTP_PORT;
  const prevHttpPort = process.env.ROBIN_HTTP_PORT;
  const prevUserData = process.env.ROBIN_USER_DATA_DIR;
  try {
    const p1 = await getUnusedPort();
    const p2 = await getUnusedPort();

    // 1. Only ROBIN_HTTP_PORT set -> daemon binds p1.
    const ud1 = freshUserData();
    process.env.ROBIN_USER_DATA_DIR = ud1;
    delete process.env.ROBIN_DAEMON_HTTP_PORT;
    process.env.ROBIN_HTTP_PORT = String(p1);
    const d1 = new Daemon();
    const s1 = d1.start({ foreground: true, dbPath: ':memory:' });
    try {
      for (let i = 0; i < 30 && !d1.getHttpPort(); i++) await sleep(50);
      assert.equal(d1.getHttpPort(), p1);
    } finally {
      await d1.stop('test');
      await s1.catch(() => {});
    }

    // 2. Both ROBIN_DAEMON_HTTP_PORT and ROBIN_HTTP_PORT set -> ROBIN_DAEMON_HTTP_PORT (p2) wins.
    const ud2 = freshUserData();
    process.env.ROBIN_USER_DATA_DIR = ud2;
    process.env.ROBIN_DAEMON_HTTP_PORT = String(p2);
    process.env.ROBIN_HTTP_PORT = String(p1);
    const d2 = new Daemon();
    const s2 = d2.start({ foreground: true, dbPath: ':memory:' });
    try {
      for (let i = 0; i < 30 && !d2.getHttpPort(); i++) await sleep(50);
      assert.equal(d2.getHttpPort(), p2);
    } finally {
      await d2.stop('test');
      await s2.catch(() => {});
    }
  } finally {
    if (prevDaemonPort === undefined) delete process.env.ROBIN_DAEMON_HTTP_PORT;
    else process.env.ROBIN_DAEMON_HTTP_PORT = prevDaemonPort;
    if (prevHttpPort === undefined) delete process.env.ROBIN_HTTP_PORT;
    else process.env.ROBIN_HTTP_PORT = prevHttpPort;
    if (prevUserData === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = prevUserData;
  }
});
