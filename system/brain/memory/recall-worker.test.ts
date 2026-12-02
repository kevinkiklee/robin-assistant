import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { insertHabit } from '../cognition/behavior/habits-store.ts';
import { insertRecommendation } from '../cognition/recommendations/store.ts';
import { executeAutoSlices } from './auto-recall.ts';
import { believe } from './belief.ts';
import { closeDb, openDb, type RobinDb } from './db.ts';
import { ingest } from './ingest.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import { CURATED_RECALL_KINDS, executeRecallRead } from './recall.ts';
import { RecallReadWorker } from './recall-worker.ts';
import { LOCAL_VEC_DIMS, writeLocalVec } from './vec-local.ts';
import { quantizeToInt8Json } from './vec-quantize.ts';

function geminiVec(val = 0.25): number[] {
  const v = new Array<number>(3072).fill(0);
  v[0] = val;
  return v;
}

function localVec(val = 1): number[] {
  const v = new Array<number>(LOCAL_VEC_DIMS).fill(0);
  v[0] = val;
  return v;
}

function createTempWalDb(): { dir: string; dbPath: string; db: RobinDb } {
  const dir = mkdtempSync(join(tmpdir(), 'robin-recall-worker-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const dbPath = join(dir, 'state', 'db', 'robin.sqlite');
  const db = openDb(dbPath);
  applyMigrations(db, allMigrations);

  // Seed fictional sourdough/cycling/knitting memories, stale/retracted beliefs,
  // docs, session transcripts, corrections, habits, open loops, and follow-ups.
  believe(db, null, {
    topic: 'starter-hydration',
    claim: 'Sam keeps the rye sourdough starter at 100% hydration',
    confidence: 0.9,
    date: '2026-06-01',
  });
  const liveBelief = believe(db, null, {
    topic: 'starter-hydration',
    claim: 'Sam switched the rye sourdough starter to 80% hydration',
    confidence: 0.95,
    date: '2026-06-05',
  });
  believe(db, null, {
    topic: 'obsolete-oven',
    claim: 'Sam bakes on a ceramic stone',
    confidence: 0.8,
    date: '2026-06-01',
  });
  believe(db, null, {
    topic: 'obsolete-oven',
    claim: 'retracted',
    retracted: true,
    date: '2026-06-02',
  });

  const doc = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: '# Sourdough Crumb Guide\nCold proof rye loaves overnight at 4C for open crumb.',
    payload: {
      external_id: 'doc:content/knowledge/sourdough.md',
      path: 'content/knowledge/sourdough.md',
    },
  });
  const section = ingest(db, null, {
    kind: 'knowledge.doc.section',
    source: 'docs',
    content: '# Cycling Loop › Tires\nGravel tires run 38mm tubeless at 36 psi.',
    payload: {
      external_id: 'doc:content/knowledge/cycling.md#sec:0',
      path: 'content/knowledge/cycling.md',
      section_index: 0,
    },
  });
  const sess1 = ingest(db, null, {
    kind: 'session.captured',
    source: 'claude',
    content: '[USER] sourdough hydration notes from Tuesday morning bake',
  });
  const sess2 = ingest(db, null, {
    kind: 'session.captured',
    source: 'claude',
    content: '[USER] sourdough hydration notes from Tuesday morning bake',
  });

  const liveBeliefContentId = (
    db.prepare(`SELECT content_ref FROM events WHERE id = ?`).get(liveBelief.eventId) as {
      content_ref: number;
    }
  ).content_ref;

  const insertGemVec = db.prepare(
    `INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`,
  );
  const gq = quantizeToInt8Json(geminiVec(0.25));
  insertGemVec.run(BigInt(liveBeliefContentId), 1n, gq);
  insertGemVec.run(BigInt(doc.contentId as number), 1n, gq);
  insertGemVec.run(BigInt(section.contentId as number), 1n, gq);
  insertGemVec.run(BigInt(sess1.contentId as number), 2n, gq);
  insertGemVec.run(BigInt(sess2.contentId as number), 2n, gq);

  writeLocalVec(db, liveBeliefContentId, localVec(1), { tier: 1n });
  writeLocalVec(db, doc.contentId as number, localVec(1), { tier: 1n });
  writeLocalVec(db, sess1.contentId as number, localVec(1), { tier: 2n });

  const corrId = Number(
    db
      .prepare(`INSERT INTO corrections (what, correction, origin) VALUES (?, ?, ?)`)
      .run('baking temp', 'Never preheat the Dutch oven above 475F.', 'local').lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO correction_embeddings (correction_id, text_sha, embedding, embedded_at)
     VALUES (?, 'sha1', ?, ?)`,
  ).run(corrId, Buffer.from(Float32Array.from(geminiVec(1)).buffer), '2026-06-05T00:00:00Z');

  insertHabit(db, {
    statement: 'Sam prefers cold-fermenting sourdough overnight',
    domain: 'creative',
    patternKind: 'preference',
    confidence: 0.85,
    status: 'soft',
    embedding: geminiVec(1),
  });

  insertRecommendation(db, {
    subject: 'Acme Dutch Oven',
    claim: 'buy the 5qt cast iron model',
    verdict: 'buy',
    domain: 'creative',
    confidence: 0.9,
  });

  insertRecommendation(db, {
    kind: 'followup',
    subject: 'test sourdough starter rye ratio',
    claim: 'test sourdough starter rye ratio this weekend',
    domain: 'creative',
    confidence: 0.7,
  });

  return { dir, dbPath, db };
}

test('RecallReadWorker: runRecall returns results byte-identical to executeRecallRead', async () => {
  const { dir, dbPath, db } = createTempWalDb();
  const worker = new RecallReadWorker(dbPath);
  try {
    const nowMs = Date.UTC(2026, 5, 10);

    // 1. Curated hybrid Gemini recall
    const curatedReq = {
      query: 'rye sourdough hydration cold proof',
      limit: 10,
      mode: 'hybrid' as const,
      source: 'auto' as const,
      kinds: [...CURATED_RECALL_KINDS],
      lexMatch: 'any' as const,
      maxDistance: 0.82,
      lexMaxDistance: 0.86,
      lexMinTermScore: 4.5,
      queryEmbedding: { vec: geminiVec(0.25), space: 'gemini' as const },
      nowMs,
    };
    const directCurated = executeRecallRead(db, curatedReq);
    const workerCurated = await worker.runRecall(curatedReq);
    assert.deepEqual(workerCurated, directCurated);
    assert.ok(workerCurated.hits.length >= 2);
    assert.equal(worker.isReady, true);

    // 2. Manual uncurated local recall (includes session.captured dedup)
    const localManualReq = {
      query: 'sourdough hydration',
      limit: 10,
      mode: 'hybrid' as const,
      source: 'manual' as const,
      queryEmbedding: { vec: localVec(1), space: 'local' as const },
      nowMs,
    };
    const directLocal = executeRecallRead(db, localManualReq);
    const workerLocal = await worker.runRecall(localManualReq);
    assert.deepEqual(workerLocal, directLocal);
    assert.equal(workerLocal.space, 'local');

    // 3. Lexical-only recall
    const lexReq = {
      query: 'tubeless gravel tires',
      limit: 5,
      mode: 'lex' as const,
      source: 'manual' as const,
      nowMs,
    };
    assert.deepEqual(await worker.runRecall(lexReq), executeRecallRead(db, lexReq));
  } finally {
    await worker.close();
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RecallReadWorker: runAutoSlices returns results byte-identical to executeAutoSlices', async () => {
  const { dir, dbPath, db } = createTempWalDb();
  const worker = new RecallReadWorker(dbPath);
  try {
    const nowMs = Date.UTC(2026, 5, 10);
    const req = {
      prompt: 'Check Acme Dutch Oven and test sourdough starter rye ratio hydration',
      embedText: 'Check Acme Dutch Oven and test sourdough starter rye ratio hydration',
      queryEmbedding: { vec: geminiVec(1), space: 'gemini' as const },
      hasLlm: true,
      injectHabits: true,
      injectOpenLoops: true,
      injectFollowups: true,
      nowMs,
    };
    const direct = executeAutoSlices(db, req);
    const offThread = await worker.runAutoSlices(req);
    assert.deepEqual(offThread, direct);
    assert.equal(offThread.recallOk, true);
    assert.ok(offThread.recallHits.length >= 1);
    assert.equal(offThread.corrections.length, 1);
    assert.equal(offThread.habits.length, 1);
    assert.equal(offThread.openLoops.length, 1);
    assert.equal(offThread.followups.length, 1);
  } finally {
    await worker.close();
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RecallReadWorker: concurrent read completes <50ms while writer holds BEGIN IMMEDIATE lock', async () => {
  const { dir, dbPath, db } = createTempWalDb();
  const worker = new RecallReadWorker(dbPath);
  const writer = new Database(dbPath);
  try {
    // Warm up worker so thread startup isn't included in the locked-read latency check.
    await worker.runRecall({
      query: 'sourdough',
      mode: 'lex',
      kinds: [...CURATED_RECALL_KINDS],
    });

    // Hold an active WAL write transaction on another connection.
    writer.exec('BEGIN IMMEDIATE');
    writer
      .prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`)
      .run('2026-06-10T00:00:00Z', 'uncommitted cycling route note');

    const t0 = performance.now();
    const res = await worker.runRecall({
      query: 'rye sourdough hydration',
      limit: 10,
      mode: 'hybrid',
      kinds: [...CURATED_RECALL_KINDS],
      queryEmbedding: { vec: geminiVec(0.25), space: 'gemini' },
    });
    const elapsedMs = performance.now() - t0;

    writer.exec('COMMIT');

    assert.ok(res.hits.length >= 1, 'worker must read WAL snapshot while writer holds lock');
    assert.ok(
      elapsedMs < 50,
      `expected concurrent read <50ms under write lock, got ${elapsedMs.toFixed(2)}ms`,
    );
  } finally {
    if (writer.inTransaction) writer.exec('ROLLBACK');
    writer.close();
    await worker.close();
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RecallReadWorker: crash recovery rejects in-flight request, falls back, and respawns healthy worker', async () => {
  const { dir, dbPath, db } = createTempWalDb();
  const worker = new RecallReadWorker(dbPath, { maxRestarts: 2 });
  try {
    const req = {
      query: 'rye sourdough hydration',
      limit: 10,
      mode: 'lex' as const,
      kinds: [...CURATED_RECALL_KINDS],
      nowMs: Date.UTC(2026, 5, 10),
    };

    // Ensure worker is warm first.
    const initial = await worker.runRecall(req);
    assert.ok(initial.hits.length >= 1);
    assert.equal(worker.isReady, true);

    // Start an in-flight request and immediately terminate the underlying worker thread.
    const inflight = worker.runRecall(req);
    await worker.__terminateWorkerForTest();

    await assert.rejects(inflight);

    // Caller falls back cleanly to main-thread db on the failed request.
    const fallback = executeRecallRead(db, req);
    assert.deepEqual(fallback.hits.length, initial.hits.length);

    // Next request respawns a healthy worker and succeeds.
    const recovered = await worker.runRecall(req);
    assert.deepEqual(recovered, initial);
    assert.equal(worker.isReady, true);
  } finally {
    await worker.close();
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RecallReadWorker: stops respawning and marks isReady=false once maxRestarts is exceeded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-recall-worker-bad-'));
  const missingPath = join(dir, 'missing.sqlite');
  const worker = new RecallReadWorker(missingPath, { maxRestarts: 1 });
  try {
    await assert.rejects(() => worker.runRecall({ query: 'sourdough', mode: 'lex' }));
    await assert.rejects(() => worker.runRecall({ query: 'sourdough', mode: 'lex' }));
    assert.equal(worker.isReady, false);
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RecallReadWorker: close() terminates cleanly and rejects subsequent requests', async () => {
  const { dir, dbPath, db } = createTempWalDb();
  const worker = new RecallReadWorker(dbPath);
  try {
    await worker.runRecall({ query: 'sourdough', mode: 'lex' });
    assert.equal(worker.isReady, true);
    await worker.close();
    assert.equal(worker.isReady, false);
    // Idempotent second close
    await worker.close();
    assert.equal(worker.isReady, false);
    await assert.rejects(() => worker.runRecall({ query: 'sourdough', mode: 'lex' }));
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RecallReadWorker: synchronous postMessage throw cleans up pending entry and unrefs worker', async () => {
  const { dir, dbPath, db } = createTempWalDb();
  const worker = new RecallReadWorker(dbPath);
  try {
    await worker.runRecall({ query: 'sourdough', mode: 'lex' });
    // Passing a function inside queryEmbedding causes Worker.postMessage to throw DataCloneError synchronously.
    await assert.rejects(
      () =>
        worker.runRecall({
          query: 'sourdough',
          mode: 'lex',
          queryEmbedding: { vec: [1], space: 'local', bad: () => {} } as never,
        }),
      /could not be cloned|DataCloneError/i,
    );
    const pendingMap = (worker as unknown as { pending: Map<number, unknown> }).pending;
    assert.equal(pendingMap.size, 0, 'failed postMessage must delete pending entry');
    // Subsequent valid request still succeeds cleanly.
    const res = await worker.runRecall({ query: 'sourdough', mode: 'lex' });
    assert.ok(res.hits.length >= 1);
  } finally {
    await worker.close();
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});
