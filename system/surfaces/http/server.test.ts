import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPrimer } from '../../brain/cognition/primer.ts';
import { LLMDispatcher } from '../../brain/llm/dispatcher.ts';
import type { LLMProvider } from '../../brain/llm/types.ts';
import { __resetAutoRecallCache } from '../../brain/memory/auto-recall.ts';
import { believe } from '../../brain/memory/belief.ts';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { ingest } from '../../brain/memory/ingest.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { LOCAL_ONLINE_TIMEOUT_MS } from '../../brain/memory/query-embed.ts';
import { QueryEmbedCache } from '../../brain/memory/query-embed-cache.ts';
import type { RecallHit } from '../../brain/memory/recall.ts';
import { RecallLogQueue } from '../../brain/memory/recall-log-queue.ts';
import { RecallReadWorker } from '../../brain/memory/recall-worker.ts';
import { LOCAL_VEC_DIMS, writeLocalVec } from '../../brain/memory/vec-local.ts';
import { getAgySession, upsertAgySession } from '../../lib/agy-session-registry.ts';
import { createAgyHookHandlers, startHttpServer } from './server.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-http-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

/** A temp user-data dir with a populated topic map + canonical doc, plus its db. */
function freshUserData() {
  const userData = mkdtempSync(join(tmpdir(), 'robin-http-ud-'));
  mkdirSync(join(userData, 'config'), { recursive: true });
  mkdirSync(join(userData, 'content', 'knowledge'), { recursive: true });
  mkdirSync(join(userData, 'state', 'db'), { recursive: true });
  writeFileSync(join(userData, 'content/knowledge/knitting.md'), 'Acme X1 and Acme Trail Saddle');
  writeFileSync(
    join(userData, 'config/recall-topics.yaml'),
    'topics:\n  - id: knitting\n    match: [yarn, skein, purl]\n    docs: [content/knowledge/knitting.md]\n',
  );
  const db = openDb(join(userData, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return { userData, db };
}

test('http: GET /health returns 200 with ok=true when healthy', async () => {
  const db = freshDb();
  const h = await startHttpServer({ db, port: 0, isHealthy: () => true });
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`http://${h.host}:${h.port}/health`, { signal: controller.signal });
    clearTimeout(timeoutId);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { ok: boolean };
    assert.equal(data.ok, true);
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: GET /health returns 503 when unhealthy', async () => {
  const db = freshDb();
  const h = await startHttpServer({ db, port: 0, isHealthy: () => false });
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`http://${h.host}:${h.port}/health`, { signal: controller.signal });
    clearTimeout(timeoutId);
    assert.equal(res.status, 503);
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: POST /hooks/<kind> dispatches to onHook with parsed payload', async () => {
  const db = freshDb();
  const captured: { kind: string; payload: unknown } = { kind: '', payload: {} };
  const h = await startHttpServer({
    db,
    port: 0,
    isHealthy: () => true,
    onHook: async (kind, payload) => {
      captured.kind = kind;
      captured.payload = payload;
    },
  });
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`http://${h.host}:${h.port}/hooks/session_end`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'abc', turns: 3 }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    assert.equal(res.status, 200);
    assert.equal(captured.kind, 'session_end');
    assert.deepEqual(captured.payload, { session_id: 'abc', turns: 3 });
  } finally {
    await h.close();
    closeDb(db);
  }
});

/** Raw request so a test can forge Host/Origin (fetch forbids setting Host). */
function rawRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
  method = 'GET',
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method, headers, setHost: false },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

test('http: DNS-rebinding and browser requests are refused (Host/Origin gate)', async () => {
  const db = freshDb();
  const hooks: string[] = [];
  const h = await startHttpServer({
    db,
    port: 0,
    isHealthy: () => true,
    onHook: (kind) => {
      hooks.push(kind);
    },
  });
  try {
    const local = `127.0.0.1:${h.port}`;
    assert.equal(await rawRequest(h.port, '/health', { host: local }), 200);
    assert.equal(await rawRequest(h.port, '/health', { host: `localhost:${h.port}` }), 200);
    // Rebinding: the page's own hostname now resolves to 127.0.0.1.
    assert.equal(await rawRequest(h.port, '/health', { host: `evil.example:${h.port}` }), 403);
    // Node itself 400s an HTTP/1.1 request without Host, before our gate.
    assert.equal(await rawRequest(h.port, '/health', {}), 400, 'missing Host');
    // A browser page POSTing to the real loopback address carries an Origin.
    assert.equal(
      await rawRequest(
        h.port,
        '/hooks/session_end',
        { host: local, origin: 'https://evil.example', 'content-type': 'text/plain' },
        'POST',
      ),
      403,
    );
    assert.equal(
      await rawRequest(
        h.port,
        '/hooks/user_prompt_submit',
        { host: local, origin: 'null' },
        'POST',
      ),
      403,
    );
    // A page's no-cors GET carries no Origin but does carry Sec-Fetch-Site.
    assert.equal(
      await rawRequest(h.port, '/health', { host: local, 'sec-fetch-site': 'cross-site' }),
      403,
    );
    assert.deepEqual(hooks, [], 'refused requests never reach a hook');
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: unknown path returns 404', async () => {
  const db = freshDb();
  const h = await startHttpServer({ db, port: 0, isHealthy: () => true });
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`http://${h.host}:${h.port}/nope`, { signal: controller.signal });
    clearTimeout(timeoutId);
    assert.equal(res.status, 404);
  } finally {
    await h.close();
    closeDb(db);
  }
});

interface UpsResponse {
  decision?: string;
  reason?: string;
  hookSpecificOutput: { hookEventName: string; additionalContext?: string; sessionTitle?: string };
}

async function postHook(port: number, path: string, body: unknown): Promise<UpsResponse> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  clearTimeout(timeoutId);
  return res.json() as Promise<UpsResponse>;
}

function postUps(port: number, body: unknown): Promise<UpsResponse> {
  return postHook(port, '/hooks/user_prompt_submit', body);
}

test('http: user_prompt_submit injects additionalContext for a matching prompt', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
  try {
    const out = await postUps(h.port, {
      prompt: 'which yarn should I use tonight',
      session_id: 'a',
    });
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(out.hookSpecificOutput.additionalContext ?? '', /Acme Trail Saddle/);
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: user_prompt_submit returns empty context for a short/irrelevant prompt', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
  try {
    const out = await postUps(h.port, { prompt: 'hi', session_id: 'b' });
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.equal(out.hookSpecificOutput.additionalContext ?? '', '');
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: user_prompt_submit degrades to empty when userData is absent', async () => {
  __resetAutoRecallCache();
  const db = freshDb();
  const h = await startHttpServer({ db, llm: null, port: 0, isHealthy: () => true });
  try {
    const out = await postUps(h.port, {
      prompt: 'which yarn should I use tonight',
      session_id: 'c',
    });
    assert.equal(out.hookSpecificOutput.additionalContext ?? '', '');
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: user_prompt_submit blocks and captures lines for the bound note session only', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
  try {
    const started = await postUps(h.port, {
      prompt: '>>note lakeport-2026 Smoke',
      session_id: 'n1',
    });
    assert.equal(started.decision, 'block');
    assert.match(started.reason ?? '', /"lakeport-2026" started/);
    assert.equal(started.hookSpecificOutput.sessionTitle, '📝 notes: lakeport-2026');

    // Bound window: captured, blocked, and auto-recall never ran (the prompt matches the fixture's topic).
    const captured = await postUps(h.port, {
      prompt: 'which yarn should I use tonight',
      session_id: 'n1',
    });
    assert.equal(captured.decision, 'block');
    assert.equal(captured.reason, '📝 #1');
    assert.equal(captured.hookSpecificOutput.additionalContext, undefined);

    // Another window: untouched — normal auto-recall.
    const other = await postUps(h.port, {
      prompt: 'which yarn should I use tonight',
      session_id: 'n2',
    });
    assert.equal(other.decision, undefined);
    assert.match(other.hookSpecificOutput.additionalContext ?? '', /Acme Trail Saddle/);

    const rawFile = join(userData, 'content', 'sources', 'notes', 'lakeport-2026.md');
    assert.equal(existsSync(rawFile), true);
    assert.match(readFileSync(rawFile, 'utf8'), /- \d\d:\d\d which yarn should I use tonight\n$/);

    const ended = await postUps(h.port, { prompt: '>>end', session_id: 'n2' });
    assert.match(ended.reason ?? '', /ended — 1 entries, 0 sections/);
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: session_start parses its body, still returns the primer, and re-binds after /clear', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
  try {
    await postUps(h.port, { prompt: '>>note lakeport-2026', session_id: 'n1', cwd: '/w' });
    await postHook(h.port, '/hooks/session_end', { session_id: 'n1', reason: 'clear', cwd: '/w' });
    const start = await postHook(h.port, '/hooks/session_start', {
      session_id: 'n9',
      source: 'clear',
      cwd: '/w',
    });
    assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
    const captured = await postUps(h.port, { prompt: 'after clear', session_id: 'n9' });
    assert.equal(captured.reason, '📝 #1');
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: a note-session failure passes the prompt through instead of erroring', async () => {
  __resetAutoRecallCache();
  const db = freshDb();
  // userData is a regular FILE, so every mkdirSync/readFileSync under it throws (ENOTDIR).
  const bogus = join(mkdtempSync(join(tmpdir(), 'robin-http-bad-')), 'not-a-dir');
  writeFileSync(bogus, 'x');
  const h = await startHttpServer({
    db,
    llm: null,
    userData: bogus,
    port: 0,
    isHealthy: () => true,
  });
  try {
    const out = await postUps(h.port, { prompt: '>>note lakeport-2026', session_id: 'e1' });
    assert.equal(out.decision, undefined);
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.equal(out.hookSpecificOutput.additionalContext, '');
  } finally {
    await h.close();
    closeDb(db);
  }
});

interface AgyHookResponse {
  injectSteps?: Array<{
    systemMessage?: { systemMessage: string };
    errorMessage?: { userMessage: string };
  }>;
  terminationBehavior?: string;
}

async function postAgyHook(port: number, path: string, body: unknown): Promise<AgyHookResponse> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  clearTimeout(timeoutId);
  assert.equal(res.status, 200);
  return res.json() as Promise<AgyHookResponse>;
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('http: agy session_start registers allowed session and injects primer, and resolves missing cwd via workspacePaths[0]', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const allowedDir = join(userData, 'allowed-repo');
  const outsideDir = join(userData, 'outside-repo');
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  db.prepare(`INSERT INTO corrections (what, correction) VALUES (?, ?)`).run(
    'labeling',
    'always label sample jars before storing them',
  );

  await withEnv({ ROBIN_USER_DATA_DIR: userData, ROBIN_ALLOWED_CWDS: allowedDir }, async () => {
    const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
    try {
      const expectedPrimer = buildPrimer(db);
      assert.ok(expectedPrimer.length > 0);

      // 1. Explicit allowed cwd registers session and returns primer.
      const resAllowed = await postAgyHook(h.port, '/hooks/agy/session_start', {
        conversationId: 'agy-conv-1',
        cwd: allowedDir,
        transcriptPath: '/tmp/agy/agy-conv-1.jsonl',
      });
      assert.deepEqual(resAllowed, {
        injectSteps: [{ systemMessage: { systemMessage: expectedPrimer } }],
      });
      const registered = getAgySession(db, 'agy-conv-1');
      assert.ok(registered);
      assert.equal(registered.cwd, allowedDir);
      assert.equal(registered.transcriptPath, '/tmp/agy/agy-conv-1.jsonl');

      // 2. Disallowed cwd returns {} and does NOT register session.
      const resOutside = await postAgyHook(h.port, '/hooks/agy/session_start', {
        conversationId: 'agy-conv-outside',
        cwd: outsideDir,
        transcriptPath: '/tmp/agy/agy-conv-outside.jsonl',
      });
      assert.deepEqual(resOutside, {});
      assert.equal(getAgySession(db, 'agy-conv-outside'), null);

      // 3. Missing cwd resolves via workspacePaths[0] (allowed -> registers + primer; disallowed -> {}).
      const resWsAllowed = await postAgyHook(h.port, '/hooks/agy/session_start', {
        conversationId: 'agy-conv-ws-ok',
        workspacePaths: [allowedDir],
        transcriptPath: '/tmp/agy/agy-conv-ws-ok.jsonl',
      });
      assert.deepEqual(resWsAllowed, {
        injectSteps: [{ systemMessage: { systemMessage: expectedPrimer } }],
      });
      assert.equal(getAgySession(db, 'agy-conv-ws-ok')?.cwd, allowedDir);

      const resWsOutside = await postAgyHook(h.port, '/hooks/agy/session_start', {
        conversationId: 'agy-conv-ws-bad',
        workspacePaths: [outsideDir],
        transcriptPath: '/tmp/agy/agy-conv-ws-bad.jsonl',
      });
      assert.deepEqual(resWsOutside, {});
      assert.equal(getAgySession(db, 'agy-conv-ws-bad'), null);
    } finally {
      await h.close();
      closeDb(db);
    }
  });
});

test('http: agy pre_invocation injects auto-recall once per turn and clears on stop', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const allowedDir = join(userData, 'allowed-repo');
  const outsideDir = join(userData, 'outside-repo');
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  await withEnv({ ROBIN_USER_DATA_DIR: userData, ROBIN_ALLOWED_CWDS: allowedDir }, async () => {
    const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
    try {
      const recallCount = () =>
        (db.prepare(`SELECT COUNT(*) AS n FROM recall_log`).get() as { n: number }).n;

      // Disallowed cwd returns {}.
      const outside = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-recall-out',
        cwd: outsideDir,
        lastUserInput: 'which yarn should I use tonight',
        invocationNum: 1,
      });
      assert.deepEqual(outside, {});
      assert.equal(recallCount(), 0);

      // Turn 1, invocationNum 1: injects auto-recall.
      const first = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-recall-1',
        cwd: allowedDir,
        lastUserInput: 'which yarn should I use tonight',
        invocationNum: 1,
      });
      assert.equal(first.injectSteps?.length, 1);
      assert.match(first.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /Acme Trail Saddle/);
      assert.equal(recallCount(), 1);

      // Turn 1, invocationNum 2 (same conversationId + lastUserInput): deduped -> {}.
      const second = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-recall-1',
        cwd: allowedDir,
        lastUserInput: 'which yarn should I use tonight',
        invocationNum: 2,
      });
      assert.deepEqual(second, {});
      assert.equal(recallCount(), 1);

      // Stop clears the turn dedup key.
      const stopRes = await postAgyHook(h.port, '/hooks/agy/stop', {
        conversationId: 'agy-recall-1',
        cwd: allowedDir,
        transcriptPath: '/tmp/agy/agy-recall-1.jsonl',
      });
      assert.deepEqual(stopRes, {});

      // Turn 2 with the exact same lastUserInput runs auto-recall again.
      __resetAutoRecallCache();
      const afterStop = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-recall-1',
        cwd: allowedDir,
        lastUserInput: 'which yarn should I use tonight',
        invocationNum: 1,
      });
      assert.equal(afterStop.injectSteps?.length, 1);
      assert.match(
        afterStop.injectSteps?.[0]?.systemMessage?.systemMessage ?? '',
        /Acme Trail Saddle/,
      );
      assert.equal(recallCount(), 2);
    } finally {
      await h.close();
      closeDb(db);
    }
  });
});

test('http: agy pre_invocation handles >>note without double-append and re-runs after stop', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const allowedDir = join(userData, 'allowed-repo');
  mkdirSync(allowedDir, { recursive: true });

  await withEnv({ ROBIN_USER_DATA_DIR: userData, ROBIN_ALLOWED_CWDS: allowedDir }, async () => {
    const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
    try {
      // 1. Start note session with >>note test-slug.
      const started = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        lastUserInput: '>>note test-slug',
        invocationNum: 1,
      });
      assert.equal(started.terminationBehavior, 'terminate');
      assert.match(
        started.injectSteps?.[0]?.errorMessage?.userMessage ?? '',
        /"test-slug" started/,
      );

      // Second PreInvocation for the same >>note prompt before Stop is deduped -> {}.
      const startedDup = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        lastUserInput: '>>note test-slug',
        invocationNum: 2,
      });
      assert.deepEqual(startedDup, {});

      await postAgyHook(h.port, '/hooks/agy/stop', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        transcriptPath: '/tmp/agy/agy-note-1.jsonl',
      });

      // 2. Send a note entry line: appends once and terminates turn.
      const entry = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        lastUserInput: 'first captured line',
        invocationNum: 1,
      });
      assert.equal(entry.terminationBehavior, 'terminate');
      assert.equal(entry.injectSteps?.[0]?.errorMessage?.userMessage, '📝 #1');

      // Second PreInvocation for the same entry before Stop does not double-append.
      const entryDup = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        lastUserInput: 'first captured line',
        invocationNum: 2,
      });
      assert.deepEqual(entryDup, {});

      const rawFile = join(userData, 'content', 'sources', 'notes', 'test-slug.md');
      assert.equal(existsSync(rawFile), true);
      const rawContent = readFileSync(rawFile, 'utf8');
      assert.equal(rawContent.match(/first captured line/g)?.length, 1);

      // 3. After Stop, repeating >>note (status) with the exact same prompt runs >>note again.
      await postAgyHook(h.port, '/hooks/agy/stop', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        transcriptPath: '/tmp/agy/agy-note-1.jsonl',
      });

      const status1 = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        lastUserInput: '>>note',
        invocationNum: 1,
      });
      assert.equal(status1.terminationBehavior, 'terminate');
      assert.match(status1.injectSteps?.[0]?.errorMessage?.userMessage ?? '', /active "test-slug"/);

      await postAgyHook(h.port, '/hooks/agy/stop', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        transcriptPath: '/tmp/agy/agy-note-1.jsonl',
      });

      const status2 = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        lastUserInput: '>>note',
        invocationNum: 1,
      });
      assert.equal(status2.terminationBehavior, 'terminate');
      assert.match(status2.injectSteps?.[0]?.errorMessage?.userMessage ?? '', /active "test-slug"/);

      // 4. Even without an intervening /hooks/agy/stop (e.g. terminate or Ctrl-C skipped Stop),
      // a fresh user turn (invocationNum === 1) with the exact same prompt still runs.
      const status3 = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'agy-note-1',
        cwd: allowedDir,
        lastUserInput: '>>note',
        invocationNum: 1,
      });
      assert.equal(status3.terminationBehavior, 'terminate');
      assert.match(status3.injectSteps?.[0]?.errorMessage?.userMessage ?? '', /active "test-slug"/);
    } finally {
      await h.close();
      closeDb(db);
    }
  });
});

test('http: agy stop upserts session metadata even when session_start never arrived', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const allowedDir = join(userData, 'allowed-repo');
  mkdirSync(allowedDir, { recursive: true });

  await withEnv({ ROBIN_USER_DATA_DIR: userData, ROBIN_ALLOWED_CWDS: allowedDir }, async () => {
    const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
    try {
      assert.equal(getAgySession(db, 'agy-stop-only'), null);

      const res = await postAgyHook(h.port, '/hooks/agy/stop', {
        conversationId: 'agy-stop-only',
        cwd: allowedDir,
        transcriptPath: '/tmp/agy/agy-stop-only.jsonl',
      });
      assert.deepEqual(res, {});

      const meta = getAgySession(db, 'agy-stop-only');
      assert.ok(meta);
      assert.equal(meta.conversationId, 'agy-stop-only');
      assert.equal(meta.cwd, allowedDir);
      assert.equal(meta.transcriptPath, '/tmp/agy/agy-stop-only.jsonl');
    } finally {
      await h.close();
      closeDb(db);
    }
  });
});

test('createAgyHookHandlers: verifies agy session_start, pre_invocation dedup/note/recall, stop, and CWD gate in-process', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const allowedDir = join(userData, 'allowed-repo');
  const outsideDir = join(userData, 'outside-repo');
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  db.prepare(`INSERT INTO corrections (what, correction) VALUES (?, ?)`).run(
    'labeling',
    'always label sample jars before storing them',
  );

  await withEnv({ ROBIN_USER_DATA_DIR: userData, ROBIN_ALLOWED_CWDS: allowedDir }, async () => {
    try {
      const handlers = createAgyHookHandlers({ db, llm: null, userData });
      const expectedPrimer = buildPrimer(db);
      assert.ok(expectedPrimer.length > 0);

      // 1. session_start: allowed cwd, disallowed cwd, and workspacePaths[0] fallback.
      assert.deepEqual(
        handlers.sessionStart(
          JSON.stringify({
            conversationId: 'unit-1',
            cwd: allowedDir,
            transcriptPath: '/tmp/agy/unit-1.jsonl',
          }),
        ),
        { injectSteps: [{ systemMessage: { systemMessage: expectedPrimer } }] },
      );
      assert.equal(getAgySession(db, 'unit-1')?.cwd, allowedDir);

      assert.deepEqual(
        handlers.sessionStart(
          JSON.stringify({
            conversationId: 'unit-out',
            cwd: outsideDir,
            transcriptPath: '/tmp/agy/unit-out.jsonl',
          }),
        ),
        {},
      );
      assert.equal(getAgySession(db, 'unit-out'), null);

      assert.deepEqual(
        handlers.sessionStart(
          JSON.stringify({
            conversationId: 'unit-ws',
            workspacePaths: [allowedDir],
            transcriptPath: '/tmp/agy/unit-ws.jsonl',
          }),
        ),
        { injectSteps: [{ systemMessage: { systemMessage: expectedPrimer } }] },
      );
      assert.equal(getAgySession(db, 'unit-ws')?.cwd, allowedDir);

      // 2. pre_invocation auto-recall + same-turn dedup + stop reset.
      const recallCount = () =>
        (db.prepare(`SELECT COUNT(*) AS n FROM recall_log`).get() as { n: number }).n;

      const r1 = (await handlers.preInvocation(
        JSON.stringify({
          conversationId: 'unit-1',
          cwd: allowedDir,
          lastUserInput: 'which yarn should I use tonight',
          invocationNum: 1,
        }),
      )) as AgyHookResponse;
      assert.match(r1.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /Acme Trail Saddle/);
      assert.equal(recallCount(), 1);

      assert.deepEqual(
        await handlers.preInvocation(
          JSON.stringify({
            conversationId: 'unit-1',
            cwd: allowedDir,
            lastUserInput: 'which yarn should I use tonight',
            invocationNum: 2,
          }),
        ),
        {},
      );
      assert.equal(recallCount(), 1);

      assert.deepEqual(
        handlers.stop(
          JSON.stringify({
            conversationId: 'unit-1',
            cwd: allowedDir,
            transcriptPath: '/tmp/agy/unit-1.jsonl',
          }),
        ),
        {},
      );

      __resetAutoRecallCache();
      const r2 = (await handlers.preInvocation(
        JSON.stringify({
          conversationId: 'unit-1',
          cwd: allowedDir,
          lastUserInput: 'which yarn should I use tonight',
          invocationNum: 1,
        }),
      )) as AgyHookResponse;
      assert.match(r2.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /Acme Trail Saddle/);
      assert.equal(recallCount(), 2);

      // 3. >>note capture + dedup + stop re-run.
      const n1 = (await handlers.preInvocation(
        JSON.stringify({
          conversationId: 'unit-note',
          cwd: allowedDir,
          lastUserInput: '>>note test-slug',
          invocationNum: 1,
        }),
      )) as AgyHookResponse;
      assert.equal(n1.terminationBehavior, 'terminate');
      assert.match(n1.injectSteps?.[0]?.errorMessage?.userMessage ?? '', /"test-slug" started/);

      assert.deepEqual(
        await handlers.preInvocation(
          JSON.stringify({
            conversationId: 'unit-note',
            cwd: allowedDir,
            lastUserInput: '>>note test-slug',
            invocationNum: 2,
          }),
        ),
        {},
      );
      handlers.stop(JSON.stringify({ conversationId: 'unit-note', cwd: allowedDir }));

      const n2 = (await handlers.preInvocation(
        JSON.stringify({
          conversationId: 'unit-note',
          cwd: allowedDir,
          lastUserInput: 'captured line one',
          invocationNum: 1,
        }),
      )) as AgyHookResponse;
      assert.equal(n2.terminationBehavior, 'terminate');
      assert.equal(n2.injectSteps?.[0]?.errorMessage?.userMessage, '📝 #1');

      assert.deepEqual(
        await handlers.preInvocation(
          JSON.stringify({
            conversationId: 'unit-note',
            cwd: allowedDir,
            lastUserInput: 'captured line one',
            invocationNum: 2,
          }),
        ),
        {},
      );
      const rawFile = join(userData, 'content', 'sources', 'notes', 'test-slug.md');
      assert.equal(readFileSync(rawFile, 'utf8').match(/captured line one/g)?.length, 1);

      // 4. stop upserts even without prior session_start.
      assert.deepEqual(
        handlers.stop(
          JSON.stringify({
            conversationId: 'unit-stop-only',
            cwd: allowedDir,
            transcriptPath: '/tmp/agy/unit-stop-only.jsonl',
          }),
        ),
        {},
      );
      assert.equal(
        getAgySession(db, 'unit-stop-only')?.transcriptPath,
        '/tmp/agy/unit-stop-only.jsonl',
      );

      // 5. Missing cwd and workspacePaths fails closed across sessionStart, preInvocation, and stop.
      assert.deepEqual(
        handlers.sessionStart(
          JSON.stringify({
            conversationId: 'unit-no-cwd',
            transcriptPath: '/tmp/agy/unit-no-cwd.jsonl',
          }),
        ),
        {},
      );
      assert.equal(getAgySession(db, 'unit-no-cwd'), null);

      assert.deepEqual(
        await handlers.preInvocation(
          JSON.stringify({
            conversationId: 'unit-no-cwd',
            lastUserInput: '>>note should-not-run',
            invocationNum: 1,
          }),
        ),
        {},
      );
      assert.deepEqual(
        await handlers.preInvocation(
          JSON.stringify({
            conversationId: 'unit-no-cwd',
            lastUserInput: 'which yarn should I use tonight',
            invocationNum: 1,
          }),
        ),
        {},
      );
      assert.equal(recallCount(), 2);

      // stop without cwd does NOT register an unknown session, nor refresh a cwd:undefined row.
      assert.deepEqual(
        handlers.stop(
          JSON.stringify({
            conversationId: 'unit-no-cwd',
            transcriptPath: '/tmp/agy/unit-no-cwd.jsonl',
          }),
        ),
        {},
      );
      assert.equal(getAgySession(db, 'unit-no-cwd'), null);

      upsertAgySession(db, {
        conversationId: 'unit-legacy-no-cwd',
        transcriptPath: '/tmp/agy/unit-legacy-no-cwd.jsonl',
        now: '2026-01-01T00:00:00.000Z',
      });
      handlers.stop(
        JSON.stringify({
          conversationId: 'unit-legacy-no-cwd',
          transcriptPath: '/tmp/agy/unit-legacy-no-cwd.jsonl',
        }),
      );
      assert.equal(getAgySession(db, 'unit-legacy-no-cwd')?.lastSeenAt, '2026-01-01T00:00:00.000Z');

      // stop without cwd DOES refresh lastSeenAt for an already-registered allowed session,
      // and still clears lastPromptHash.
      upsertAgySession(db, {
        conversationId: 'unit-allowed-refresh',
        cwd: allowedDir,
        transcriptPath: '/tmp/agy/unit-allowed-refresh.jsonl',
        now: '2026-01-01T00:00:00.000Z',
      });
      await handlers.preInvocation(
        JSON.stringify({
          conversationId: 'unit-allowed-refresh',
          cwd: allowedDir,
          lastUserInput: 'which yarn should I use tonight',
          invocationNum: 1,
        }),
      );
      handlers.stop(
        JSON.stringify({
          conversationId: 'unit-allowed-refresh',
          transcriptPath: '/tmp/agy/unit-allowed-refresh.jsonl',
        }),
      );
      const refreshed = getAgySession(db, 'unit-allowed-refresh');
      assert.ok(refreshed);
      assert.equal(refreshed.cwd, allowedDir);
      assert.notEqual(refreshed.lastSeenAt, '2026-01-01T00:00:00.000Z');
      __resetAutoRecallCache();
      const afterStopNoCwd = (await handlers.preInvocation(
        JSON.stringify({
          conversationId: 'unit-allowed-refresh',
          cwd: allowedDir,
          lastUserInput: 'which yarn should I use tonight',
          invocationNum: 1,
        }),
      )) as AgyHookResponse;
      assert.equal(afterStopNoCwd.injectSteps?.length, 1);
    } finally {
      closeDb(db);
    }
  });
});

test('http: agy hooks fail closed when cwd and workspacePaths are absent', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const allowedDir = join(userData, 'allowed-repo');
  mkdirSync(allowedDir, { recursive: true });
  db.prepare(`INSERT INTO corrections (what, correction) VALUES (?, ?)`).run(
    'labeling',
    'always label sample jars before storing them',
  );

  await withEnv({ ROBIN_USER_DATA_DIR: userData, ROBIN_ALLOWED_CWDS: allowedDir }, async () => {
    const h = await startHttpServer({ db, llm: null, userData, port: 0, isHealthy: () => true });
    try {
      assert.deepEqual(
        await postAgyHook(h.port, '/hooks/agy/session_start', {
          conversationId: 'http-no-cwd',
          transcriptPath: '/tmp/agy/http-no-cwd.jsonl',
        }),
        {},
      );
      assert.equal(getAgySession(db, 'http-no-cwd'), null);

      assert.deepEqual(
        await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
          conversationId: 'http-no-cwd',
          lastUserInput: 'which yarn should I use tonight',
          invocationNum: 1,
        }),
        {},
      );

      assert.deepEqual(
        await postAgyHook(h.port, '/hooks/agy/stop', {
          conversationId: 'http-no-cwd',
          transcriptPath: '/tmp/agy/http-no-cwd.jsonl',
        }),
        {},
      );
      assert.equal(getAgySession(db, 'http-no-cwd'), null);
    } finally {
      await h.close();
      closeDb(db);
    }
  });
});

test('http: HttpServerDeps forwards readWorker, logQueue, and embedCache on hook routes', async () => {
  __resetAutoRecallCache();
  const { userData, db } = freshUserData();
  const dbPath = join(userData, 'state', 'db', 'robin.sqlite');
  const allowedDir = join(userData, 'allowed-repo');
  mkdirSync(allowedDir, { recursive: true });

  let embedCalls = 0;
  const provider: LLMProvider = {
    name: 'mock',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: 'gemini-embed-001',
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => {
      embedCalls++;
      return [new Array(3072).fill(0.1)];
    },
  };
  const llm = new LLMDispatcher();
  llm.register('g', provider);
  llm.assign('embed', 'g');

  const readWorker = new RecallReadWorker(dbPath);
  const logQueue = new RecallLogQueue(db, { flushIntervalMs: 60_000, maxBatch: 32 });
  const embedCache = new QueryEmbedCache();
  let workerCalls = 0;
  const origRunAutoSlices = readWorker.runAutoSlices.bind(readWorker);
  readWorker.runAutoSlices = async (req) => {
    workerCalls++;
    return origRunAutoSlices(req);
  };

  await withEnv({ ROBIN_USER_DATA_DIR: userData, ROBIN_ALLOWED_CWDS: allowedDir }, async () => {
    const h = await startHttpServer({
      db,
      llm,
      userData,
      port: 0,
      isHealthy: () => true,
      readWorker,
      logQueue,
      embedCache,
    });
    try {
      const ups = await postUps(h.port, {
        prompt: 'which yarn should I use tonight',
        session_id: 'deps-ups',
        cwd: allowedDir,
      });
      assert.match(ups.hookSpecificOutput.additionalContext ?? '', /Acme Trail Saddle/);
      assert.equal(embedCalls, 1);
      assert.equal(workerCalls, 1);
      assert.equal(embedCache.size, 1);
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n,
        0,
        'logQueue defers recall_log insert on /hooks/user_prompt_submit',
      );

      // Repeat the same prompt on /hooks/agy/pre_invocation (fresh session) → cache hit!
      __resetAutoRecallCache();
      const agy = await postAgyHook(h.port, '/hooks/agy/pre_invocation', {
        conversationId: 'deps-agy',
        cwd: allowedDir,
        lastUserInput: 'which yarn should I use tonight',
        invocationNum: 1,
      });
      assert.match(agy.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /Acme Trail Saddle/);
      assert.equal(embedCalls, 1, 'embedCache shared with /hooks/agy/pre_invocation');
      assert.equal(workerCalls, 2, 'readWorker called on /hooks/agy/pre_invocation');
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n,
        0,
        'logQueue defers recall_log insert on /hooks/agy/pre_invocation',
      );

      assert.equal(logQueue.flush(), 2);
      const rows = db
        .prepare('SELECT session_id, kept_json FROM recall_log ORDER BY id')
        .all() as Array<{
        session_id: string | null;
        kept_json: string | null;
      }>;
      assert.equal(rows.length, 2);
      assert.ok(rows.every((r) => r.kept_json !== null));
    } finally {
      await h.close();
      logQueue.close();
      await readWorker.close();
      closeDb(db);
      rmSync(userData, { recursive: true, force: true });
    }
  });
});

test('http: POST /recall enforces Host/Origin gate and validates query (400 on missing/empty)', async () => {
  const db = freshDb();
  const h = await startHttpServer({ db, llm: null, port: 0, isHealthy: () => true });
  try {
    const local = `127.0.0.1:${h.port}`;
    assert.equal(
      await rawRequest(
        h.port,
        '/recall',
        { host: local, origin: 'https://evil.example', 'content-type': 'application/json' },
        'POST',
      ),
      403,
    );
    assert.equal(
      await rawRequest(
        h.port,
        '/recall',
        { host: `evil.example:${h.port}`, 'content-type': 'application/json' },
        'POST',
      ),
      403,
    );

    for (const badBody of [{}, { query: '' }, { query: '   ' }, { query: 42 }]) {
      const res = await fetch(`http://${h.host}:${h.port}/recall`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      assert.equal(res.status, 400, JSON.stringify(badBody));
    }

    const malformed = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(malformed.status, 400);
  } finally {
    await h.close();
    closeDb(db);
  }
});

test('http: POST /recall returns enriched manual RecallHit[] with session dedup, curated filter, and strict space:local', async () => {
  const { userData, db } = freshUserData();
  const lq = new Array(LOCAL_VEC_DIMS).fill(0);
  lq[0] = 0.25;

  let geminiCalls = 0;
  let localCalls = 0;
  const mk = (name: 'gemini' | 'local', vec: number[]): LLMProvider => ({
    name,
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: name === 'local' ? 'qwen3-embedding:0.6b' : 'gemini-embed-001',
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => {
      if (name === 'gemini') {
        geminiCalls++;
        return [vec];
      }
      localCalls++;
      return [vec];
    },
  });
  const llm = new LLMDispatcher();
  llm.register('g', mk('gemini', new Array(3072).fill(0.1)));
  llm.register('l', mk('local', lq));
  llm.assign('embed', 'g');
  llm.assign('embed-local', 'l');

  const belief = believe(db, null, {
    topic: 'cycling.tire.width',
    claim: 'Gravel bike runs 40mm tubeless tires for sourdough delivery routes',
    confidence: 0.92,
  });
  const beliefContentId = (
    db.prepare('SELECT content_ref FROM events WHERE id = ?').get(belief.eventId) as {
      content_ref: number;
    }
  ).content_ref;
  writeLocalVec(db, beliefContentId, lq);

  ingest(db, null, {
    kind: 'session.captured',
    source: 'capture',
    content: '[USER] <local-command-caveat> ignore this harness noise about sourdough',
  });
  const duplicateSessionText =
    'Discussed sourdough baking schedule and weekend gravel ride loop starting at dawn with hydration notes '.repeat(
      2,
    );
  ingest(db, null, { kind: 'session.captured', source: 'capture', content: duplicateSessionText });
  ingest(db, null, { kind: 'session.captured', source: 'capture', content: duplicateSessionText });

  const h = await startHttpServer({ db, llm, userData, port: 0, isHealthy: () => true });
  try {
    const res = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'sourdough', mode: 'hybrid', space: 'local', limit: 10 }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { hits: RecallHit[]; space: string; latencyMs: number };
    assert.equal(body.space, 'local');
    assert.equal(typeof body.latencyMs, 'number');
    assert.equal(geminiCalls, 0, 'strict space: local never calls Gemini');
    assert.equal(localCalls, 1);

    const beliefHit = body.hits.find((x) => x.kind === 'belief.update');
    assert.ok(beliefHit, 'belief hit included');
    assert.equal(beliefHit.confidence, 0.92);
    assert.equal(typeof beliefHit.ageDays, 'number');
    assert.equal(typeof beliefHit.distance, 'number');

    const sessionHits = body.hits.filter((x) => x.kind === 'session.captured');
    assert.equal(sessionHits.length, 1, 'duplicate session collapsed and caveat dropped');

    // Curated filter drops session.captured completely.
    const curatedRes = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'sourdough',
        mode: 'lex',
        curated: true,
        space: 'local',
      }),
    });
    assert.equal(curatedRes.status, 200);
    const curatedBody = (await curatedRes.json()) as { hits: RecallHit[]; space: string };
    assert.ok(curatedBody.hits.every((x) => x.kind !== 'session.captured'));
    assert.equal(geminiCalls, 0);
  } finally {
    await h.close();
    closeDb(db);
    rmSync(userData, { recursive: true, force: true });
  }
});

test('http: POST /recall strict space:local never falls back to Gemini when local embed fails', async () => {
  const { userData, db } = freshUserData();
  let geminiCalls = 0;
  let localCalls = 0;
  const llm = new LLMDispatcher();
  llm.register('g', {
    name: 'gemini',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => {
      geminiCalls++;
      return [new Array(3072).fill(0.1)];
    },
  });
  llm.register('l', {
    name: 'local',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => {
      localCalls++;
      throw new Error('ollama offline');
    },
  });
  llm.assign('embed', 'g');
  llm.assign('embed-local', 'l');
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'ingest-docs',
    content: 'Merino wool cycling socks resist blisters',
  });

  const h = await startHttpServer({ db, llm, userData, port: 0, isHealthy: () => true });
  try {
    const res = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'merino', mode: 'hybrid', space: 'local' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { hits: RecallHit[]; space: string };
    assert.equal(localCalls, 1);
    assert.equal(geminiCalls, 0, 'strict space: local must never fall back to Gemini');
    assert.equal(body.space, 'lex');
    assert.equal(body.hits.length, 1);
  } finally {
    await h.close();
    closeDb(db);
    rmSync(userData, { recursive: true, force: true });
  }
});

test('http: POST /recall routes via readWorker + embedCache + logQueue and falls back to deps.db on worker error', async () => {
  const { userData, db } = freshUserData();
  const dbPath = join(userData, 'state', 'db', 'robin.sqlite');
  let embedCalls = 0;
  const llm = new LLMDispatcher();
  llm.register('g', {
    name: 'mock-gemini',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: 'gemini-embed-001',
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => {
      embedCalls++;
      return [new Array(3072).fill(0.1)];
    },
  });
  llm.assign('embed', 'g');
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'ingest-docs',
    content: 'Brioche dough rests overnight in the fridge',
  });

  const readWorker = new RecallReadWorker(dbPath);
  const logQueue = new RecallLogQueue(db, { flushIntervalMs: 60_000, maxBatch: 32 });
  const embedCache = new QueryEmbedCache();
  let workerCalls = 0;
  let shouldThrow = false;
  const origRunRecall = readWorker.runRecall.bind(readWorker);
  readWorker.runRecall = async (req) => {
    workerCalls++;
    if (shouldThrow) throw new Error('simulated worker crash');
    return origRunRecall(req);
  };

  const h = await startHttpServer({
    db,
    llm,
    userData,
    port: 0,
    isHealthy: () => true,
    readWorker,
    logQueue,
    embedCache,
  });
  try {
    const first = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'brioche', mode: 'hybrid' }),
    });
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { hits: RecallHit[]; space: string };
    assert.equal(firstBody.hits.length, 1);
    assert.equal(workerCalls, 1);
    assert.equal(embedCalls, 1);
    assert.equal(embedCache.size, 1);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS n FROM recall_log').get() as { n: number }).n,
      0,
      'logQueue defers recall_log write',
    );

    // Worker throws + query is cached → falls back to deps.db and hits embedCache!
    shouldThrow = true;
    const second = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'brioche', mode: 'hybrid' }),
    });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { hits: RecallHit[]; space: string };
    assert.equal(secondBody.hits.length, 1);
    assert.equal(workerCalls, 2);
    assert.equal(embedCalls, 1, 'cached query embedding reused on repeat & fallback');

    assert.equal(logQueue.flush(), 2);
    const logged = db.prepare('SELECT source FROM recall_log ORDER BY id').all() as Array<{
      source: string;
    }>;
    assert.deepEqual(
      logged.map((r) => r.source),
      ['manual', 'manual'],
    );
  } finally {
    await h.close();
    logQueue.close();
    await readWorker.close();
    closeDb(db);
    rmSync(userData, { recursive: true, force: true });
  }
});

test('http: POST /recall passes offline separately from policies.recall.preferLocal', async () => {
  const { userData, db } = freshUserData();
  const localTimeouts: Array<number | undefined> = [];
  let geminiCalls = 0;
  let localShouldThrow = true;

  const llm = new LLMDispatcher({ defaultEmbedTimeoutMs: 5000 });
  llm.register('g', {
    name: 'gemini',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => {
      geminiCalls++;
      return [new Array(3072).fill(0.1)];
    },
  });
  llm.register('l', {
    name: 'local',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: 'qwen3-embedding:4b',
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async (_text, opts) => {
      localTimeouts.push(opts?.timeoutMs);
      if (localShouldThrow) throw new Error('local down');
      return [new Array(LOCAL_VEC_DIMS).fill(0.1)];
    },
  });
  llm.assign('embed', 'g');
  llm.assign('embed-local', 'l');
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'ingest-docs',
    content: 'Sourdough autolyse schedule',
  });

  const h = await startHttpServer({ db, llm, userData, port: 0, isHealthy: () => true });
  try {
    // 1. Online + recall.preferLocal: true -> local capped at 400ms, falls back to Gemini
    writeFileSync(
      join(userData, 'config', 'policies.yaml'),
      'network:\n  mode: online\nrecall:\n  preferLocal: true\n',
    );
    const onlinePref = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'autolyse', mode: 'hybrid' }),
    });
    assert.equal(onlinePref.status, 200);
    const onlinePrefBody = (await onlinePref.json()) as { space: string };
    assert.equal(onlinePrefBody.space, 'gemini');
    assert.equal(localTimeouts[0], LOCAL_ONLINE_TIMEOUT_MS);
    assert.equal(geminiCalls, 1);

    // 2. Online + autoPreferLocal: true only -> manual /recall uses Gemini directly (does not hit local)
    writeFileSync(
      join(userData, 'config', 'policies.yaml'),
      'network:\n  mode: online\nrecall:\n  preferLocal: false\n  autoPreferLocal: true\n',
    );
    const manualRes = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'autolyse', mode: 'hybrid' }),
    });
    assert.equal(manualRes.status, 200);
    assert.equal(((await manualRes.json()) as { space: string }).space, 'gemini');
    assert.equal(localTimeouts.length, 1);
    assert.equal(geminiCalls, 2);

    // 3. Offline -> no 400ms cap and NEVER falls back to Gemini
    writeFileSync(join(userData, 'config', 'policies.yaml'), 'network:\n  mode: offline\n');
    const offRes = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'autolyse', mode: 'hybrid' }),
    });
    assert.equal(offRes.status, 200);
    assert.equal(((await offRes.json()) as { space: string }).space, 'lex');
    assert.equal(localTimeouts.length, 2);
    assert.equal(localTimeouts[1], 5000);
    assert.equal(geminiCalls, 2, 'offline policy must never fall back to Gemini');

    // 4. Online + recall.preferLocal: true when local is healthy -> hits local with 400ms cap
    localShouldThrow = false;
    writeFileSync(
      join(userData, 'config', 'policies.yaml'),
      'network:\n  mode: online\nrecall:\n  preferLocal: true\n',
    );
    const localOk = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'autolyse', mode: 'hybrid' }),
    });
    assert.equal(localOk.status, 200);
    assert.equal(((await localOk.json()) as { space: string }).space, 'local');
    assert.equal(localTimeouts[2], LOCAL_ONLINE_TIMEOUT_MS);
    assert.equal(geminiCalls, 2);
  } finally {
    await h.close();
    closeDb(db);
    rmSync(userData, { recursive: true, force: true });
  }
});

test('http: POST /recall clamps limit to [1, 200] so huge limits cannot trip vec0 KNN limits', async () => {
  const { userData, db } = freshUserData();
  const qv = new Array(LOCAL_VEC_DIMS).fill(0);
  qv[0] = 0.5;
  const llm = new LLMDispatcher();
  llm.register('l', {
    name: 'local',
    capabilities: new Set(['embed', 'embed-local']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => [qv],
  });
  llm.assign('embed-local', 'l');
  for (let i = 0; i < 205; i++) {
    const doc = ingest(db, null, {
      kind: 'knowledge.doc',
      source: 'docs',
      content: `Sourdough autolyse batch #${i} rests flour and water for 45 minutes.`,
    });
    writeLocalVec(db, doc.contentId as number, qv, { tier: 1n });
  }
  const h = await startHttpServer({ db, llm, userData, port: 0, isHealthy: () => true });
  try {
    // Unclamped limit=50000 would exceed sqlite-vec k limit (4096); clamp enforces [1, 200].
    const huge = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'autolyse',
        mode: 'vec',
        space: 'local',
        curated: true,
        limit: 50_000,
      }),
    });
    assert.equal(huge.status, 200);
    const hugeBody = (await huge.json()) as { hits: RecallHit[] };
    assert.equal(hugeBody.hits.length, 200);

    // Fractional limit 0.5 clamps to 1 (not 0).
    const frac = await fetch(`http://${h.host}:${h.port}/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'autolyse',
        mode: 'lex',
        limit: 0.5,
      }),
    });
    assert.equal(frac.status, 200);
    const fracBody = (await frac.json()) as { hits: RecallHit[] };
    assert.equal(fracBody.hits.length, 1);
  } finally {
    await h.close();
    closeDb(db);
    rmSync(userData, { recursive: true, force: true });
  }
});
