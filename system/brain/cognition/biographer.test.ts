import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SubscriptionLimitError } from '../llm/claude-agent.ts';
import { LLMDispatcher } from '../llm/dispatcher.ts';
import { OfflineError, ProviderAuthError } from '../llm/errors.ts';
import type { LLMProvider } from '../llm/types.ts';
import { insertBeliefCandidate, listBeliefCandidates } from '../memory/belief-candidate.ts';
import { closeDb, openDb } from '../memory/db.ts';
import { upsertEntity } from '../memory/entity.ts';
import { ingest } from '../memory/ingest.ts';
import { allMigrations, applyMigrations } from '../memory/migrations/index.ts';
import { classifyProvenance } from '../memory/provenance.ts';
import {
  batchInvokeTimeoutMs,
  chunkBody,
  claimsSchema,
  extractClaims,
  extractionSchema,
  hasBiographerWork,
  isLowQualityEntity,
  isLowQualityPredicate,
  linkRelatedSessions,
  preprocessForExtraction,
  recordClaimFailure,
  retryClaimFailures,
  runBiographer,
  type SessionSummary,
  stripHarnessScaffolding,
} from './biographer.ts';
import { captureSession } from './capture.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-bio-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function mockLLM(extractJson: string): LLMDispatcher {
  const p: LLMProvider = {
    name: 'mock',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => ({
      text: extractJson,
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
      latencyMs: 0,
      provider: 'mock',
    }),
  };
  const d = new LLMDispatcher();
  d.register('m', p);
  d.assign('reasoning', 'm');
  return d;
}

test('biographer: no captures → no work', async () => {
  const db = freshDb();
  const r = await runBiographer(db, null);
  assert.equal(r.processed, 0);
  closeDb(db);
});

test('biographer: processes captured session and writes entities + relations', async () => {
  const db = freshDb();
  const llm = mockLLM(
    JSON.stringify({
      entities: [
        { type: 'person', name: 'Sam', domain: 'identity' },
        { type: 'place', name: 'Lisbon', domain: 'travel' },
      ],
      relations: [{ subject: 'Sam', predicate: 'visited', object: 'Lisbon' }],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      { role: 'user', content: 'what about my Lisbon trip' },
      { role: 'assistant', content: 'Sam visited Lisbon in March; really enjoyed the food.' },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  assert.equal(r.entitiesCreated, 2);
  assert.equal(r.relationsCreated, 1);
  const ents = db.prepare('SELECT canonical_name FROM entities').all() as Array<{
    canonical_name: string;
  }>;
  assert.ok(ents.some((e) => e.canonical_name === 'Sam'));
  assert.ok(ents.some((e) => e.canonical_name === 'Lisbon'));
  closeDb(db);
});

test('biographer: tolerates ```json fenced output (the v2 bug fix)', async () => {
  const db = freshDb();
  const llm = mockLLM(
    '```json\n' +
      JSON.stringify({
        entities: [{ type: 'person', name: 'Nora', domain: 'relationships' }],
        relations: [],
      }) +
      '\n```',
  );
  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      { role: 'user', content: 'tell me about Nora' },
      { role: 'assistant', content: 'Nora is a friend.' },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  assert.equal(r.entitiesCreated, 1);
  closeDb(db);
});

test('biographer: does NOT reprocess events it already handled (idempotent)', async () => {
  const db = freshDb();
  const llm = mockLLM(JSON.stringify({ entities: [{ type: 'person', name: 'X' }], relations: [] }));
  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      { role: 'user', content: 'tell me about X' },
      { role: 'assistant', content: 'X is a person.' },
    ],
  });
  await runBiographer(db, llm);
  const r2 = await runBiographer(db, llm);
  assert.equal(r2.processed, 0);
  closeDb(db);
});

test('chunkBody: returns body as single chunk when within limit', () => {
  const body = '[USER]\nshort\n\n[ASSISTANT]\nshort reply';
  assert.deepEqual(chunkBody(body, 1000), [body]);
});

test('chunkBody: splits on turn boundaries when over limit', () => {
  const turn = (role: string, n: number) => `[${role}]\n${'x'.repeat(n)}`;
  const body = [
    turn('USER', 400),
    turn('ASSISTANT', 400),
    turn('USER', 400),
    turn('ASSISTANT', 400),
  ].join('\n\n');
  const chunks = chunkBody(body, 1000);
  assert.ok(chunks.length >= 2, `expected multiple chunks, got ${chunks.length}`);
  // No chunk exceeds the limit
  for (const c of chunks) assert.ok(c.length <= 1000, `chunk too large: ${c.length}`);
  // Every chunk starts with a turn marker
  for (const c of chunks) assert.match(c, /^\[(USER|ASSISTANT|TOOL)\]/);
});

test('chunkBody: slices a single oversized turn rather than dropping it', () => {
  const body = `[USER]\n${'x'.repeat(2500)}`;
  const chunks = chunkBody(body, 1000);
  assert.ok(chunks.length >= 3);
  for (const c of chunks) assert.ok(c.length <= 1000);
});

test('biographer: chunks long sessions and merges entities across chunks (dedup)', async () => {
  const db = freshDb();
  // Build a body just over the threshold so chunking kicks in
  const turn = (role: string, content: string) => `[${role}]\n${content}`;
  const longContent = 'x'.repeat(8000);
  const body = [
    turn('USER', `talking about Lisbon — ${longContent}`),
    turn('ASSISTANT', `Sam visited Lisbon — ${longContent}`),
    turn('USER', `also Porto — ${longContent}`),
    turn('ASSISTANT', `Sam liked Porto too — ${longContent}`),
  ].join('\n\n');

  // Different LLM responses per chunk: chunk 1 returns Lisbon, chunk 2 returns Porto + Sam (duplicate)
  const responses = [
    JSON.stringify({
      entities: [
        { type: 'person', name: 'Sam', domain: 'identity' },
        { type: 'place', name: 'Lisbon', domain: 'travel' },
      ],
      relations: [{ subject: 'Sam', predicate: 'visited', object: 'Lisbon' }],
    }),
    JSON.stringify({
      entities: [
        { type: 'person', name: 'sam', domain: 'identity' }, // case-different duplicate
        { type: 'place', name: 'Porto', domain: 'travel' },
      ],
      relations: [{ subject: 'Sam', predicate: 'visited', object: 'Porto' }],
    }),
  ];

  const dispatchLLM = mockLLM('{}');
  let callIdx = 0;
  dispatchLLM.invoke = async (capability, options) => {
    void capability;
    void options;
    const text =
      responses[Math.min(callIdx, responses.length - 1)] ?? responses[responses.length - 1];
    callIdx++;
    return {
      text,
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
      latencyMs: 0,
      provider: 'mock',
    };
  };

  // Insert the long body directly as a session.captured event so we control the size
  const nowIso = new Date().toISOString();
  const contentInfo = db
    .prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`)
    .run(nowIso, body);
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload, content_ref) VALUES (?, 'session.captured', 'capture', 'ok', '{}', ?)`,
  ).run(nowIso, Number(contentInfo.lastInsertRowid));

  const r = await runBiographer(db, dispatchLLM, 10, { batchChunks: 1 });
  assert.equal(r.processed, 1);
  assert.ok(callIdx >= 2, `expected at least 2 chunk LLM calls, got ${callIdx}`);

  const ents = db
    .prepare('SELECT canonical_name FROM entities ORDER BY canonical_name')
    .all() as Array<{
    canonical_name: string;
  }>;
  const names = new Set(ents.map((e) => e.canonical_name.toLowerCase()));
  assert.ok(names.has('sam') || names.has('Sam'.toLowerCase()), 'Sam should be present');
  assert.ok(names.has('lisbon'), 'Lisbon should be present');
  assert.ok(names.has('porto'), 'Porto should be present');
  // Sam should be deduped — only one entity row per canonical name
  const samRows = ents.filter((e) => e.canonical_name.toLowerCase() === 'sam');
  assert.equal(samRows.length, 1, 'Sam should be deduped to one entity');

  closeDb(db);
});

test('biographer: disambiguates between multiple entity candidates via LLM', async () => {
  const db = freshDb();
  // Pre-seed two "Sam" entities
  const a = upsertEntity(db, 'person', 'Sam Rivera');
  upsertEntity(db, 'person', 'Sam Chen');
  // LLM extracts "Sam Rivera" — disambiguation should match it
  const disambiguation = JSON.stringify({
    matched_id: a.id,
    create_new: false,
    reason: 'matches context about product engineering',
  });
  const dispatchLLM = mockLLM(JSON.stringify({ entities: [], relations: [] }));
  // Override invoke to return our disambiguation response when asked
  const originalInvoke = dispatchLLM.invoke;
  let invocationCount = 0;
  dispatchLLM.invoke = async (capability, options) => {
    invocationCount++;
    // Second invocation is the disambiguation
    if (invocationCount === 2) {
      return {
        text: disambiguation,
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'mock',
      };
    }
    return originalInvoke.call(dispatchLLM, capability, options);
  };
  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      { role: 'user', content: 'tell me about Sam Rivera' },
      { role: 'assistant', content: 'Sam Rivera is the product engineer.' },
    ],
  });
  const r = await runBiographer(db, dispatchLLM);
  assert.equal(r.processed, 1);
  // Should have matched Sam Rivera (no NEW entity created, just relation references existing)
  const ents = db.prepare('SELECT id, canonical_name FROM entities').all() as Array<{
    id: number;
    canonical_name: string;
  }>;
  assert.equal(ents.length, 2); // still just Sam Rivera and Sam Chen
  closeDb(db);
});

// Multi-tick processing — a session whose chunk count exceeds maxChunksPerTick
// must be processed across multiple runBiographer calls, advancing a persisted
// cursor each tick, with the `biographer.extracted` marker written only once the
// final chunk is done. This is what stops a large session from monopolizing a
// single tick past the daemon's 30-min sustained-CRITICAL gate (the restart loop).
test('biographer: processes a large session across multiple ticks (multi-tick)', async () => {
  const db = freshDb();

  // Body that chunks into several pieces at CHUNK_CHARS=20000: 6 turns, each ~22K
  // chars, so it produces multiple chunks.
  const turn = (role: string, content: string) => `[${role}]\n${content}`;
  const seg = 'word '.repeat(4400); // ~22000 chars
  const body = Array.from({ length: 6 }, (_, i) =>
    turn(i % 2 === 0 ? 'USER' : 'ASSISTANT', `segment ${i} ${seg}`),
  ).join('\n\n');
  const chunks = chunkBody(body, 20000);
  assert.ok(chunks.length >= 4, `need a multi-chunk body for this test, got ${chunks.length}`);

  // Count extraction LLM calls so we can assert each chunk is processed exactly once.
  let extractionCalls = 0;
  const d = mockLLM('{}');
  d.invoke = async () => {
    extractionCalls++;
    return {
      text: JSON.stringify({
        entities: [{ type: 'topic', name: `Entity${extractionCalls}`, domain: 'preferences' }],
        relations: [],
      }),
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
      latencyMs: 0,
      provider: 'mock',
    };
  };

  const nowIso = new Date().toISOString();
  const contentInfo = db
    .prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`)
    .run(nowIso, body);
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload, content_ref) VALUES (?, 'session.captured', 'capture', 'ok', '{}', ?)`,
  ).run(nowIso, Number(contentInfo.lastInsertRowid));

  // First tick: bounded to 2 chunks → does NOT complete the session.
  const r1 = await runBiographer(db, d, 1, { maxChunksPerTick: 2 });
  assert.equal(r1.processed, 0, 'session should not be marked processed after a partial tick');
  assert.equal(extractionCalls, 2, 'first tick should process exactly maxChunksPerTick chunks');
  const markersAfter1 = db
    .prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'biographer.extracted'`)
    .get() as { c: number };
  assert.equal(markersAfter1.c, 0, 'no extraction marker should be written mid-session');
  const progAfter1 = db.prepare(`SELECT next_chunk, total_chunks FROM biographer_progress`).get() as
    | { next_chunk: number; total_chunks: number }
    | undefined;
  assert.ok(progAfter1, 'a progress row should exist after a partial tick');
  assert.equal(progAfter1?.next_chunk, 2, 'cursor should advance to 2');
  assert.equal(progAfter1?.total_chunks, chunks.length);

  // Keep ticking until the session completes.
  let guard = 0;
  let completedTick = false;
  while (guard++ < 20) {
    const r = await runBiographer(db, d, 1, { maxChunksPerTick: 2 });
    if (r.processed > 0) {
      completedTick = true;
      break;
    }
  }
  assert.ok(completedTick, 'session should complete within a bounded number of ticks');

  // Every chunk extracted exactly once across all ticks, plus one session finalization call.
  assert.equal(extractionCalls, chunks.length + 1, 'chunks + 1 finalization call');

  // Exactly one marker, and the progress row cleaned up.
  const markers = db
    .prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'biographer.extracted'`)
    .get() as { c: number };
  assert.equal(markers.c, 1, 'exactly one extraction marker after completion');
  const progRows = db.prepare(`SELECT COUNT(*) AS c FROM biographer_progress`).get() as {
    c: number;
  };
  assert.equal(progRows.c, 0, 'progress row should be deleted after completion');

  // Entities merged across all chunks should be persisted.
  const entCount = db.prepare(`SELECT COUNT(*) AS c FROM entities`).get() as { c: number };
  assert.equal(entCount.c, chunks.length, 'one entity per chunk should be persisted');

  closeDb(db);
});

// Bug G regression — a session whose body exceeds the (now generous) sanity
// ceiling is skipped with a `biographer.extracted` marker so it stops being
// re-selected. The threshold is injectable so this stays fast: a tiny body over
// a tiny injected ceiling exercises the same guardrail without a megabyte string.
test('biographer: skips oversized sessions and writes a skip marker (Bug G)', async () => {
  const db = freshDb();

  await captureSession(db, null, {
    sessionId: 'big-session',
    turns: [
      { role: 'user', content: 'tell me about the big session' },
      { role: 'assistant', content: 'lorem ipsum '.repeat(20) }, // ~240 chars, over the injected 100
    ],
  });

  // No LLM — if the guardrail fires, no LLM call happens.
  const r = await runBiographer(db, null, 1, { maxSessionBodyChars: 100 });
  assert.equal(r.processed, 1);
  // Find the skip marker
  const extracted = db
    .prepare(`SELECT payload FROM events WHERE kind = 'biographer.extracted'`)
    .all() as Array<{ payload: string }>;
  assert.equal(extracted.length, 1);
  const payload = JSON.parse(extracted[0].payload);
  assert.equal(payload.skipped, true);
  assert.equal(payload.reason, 'session_too_large');
  assert.equal(payload.threshold, 100);
  assert.ok(payload.body_chars > 100, `body_chars=${payload.body_chars} should exceed threshold`);
  closeDb(db);
});

// Silent-failure regression — when the LLM is unreachable (Ollama down), every
// chunk call fails fast with a connection error. The biographer must NOT advance
// the cursor or write a `biographer.extracted` marker (which would falsely record
// the session as done with zero entities). It must leave the session untouched
// for retry once the LLM is back.
test('biographer: advances past failed chunks and finalizes when LLM unreachable', async () => {
  const db = freshDb();

  const turn = (role: string, content: string) => `[${role}]\n${content}`;
  const seg = 'word '.repeat(4400);
  const body = Array.from({ length: 4 }, (_, i) =>
    turn(i % 2 === 0 ? 'USER' : 'ASSISTANT', `segment ${i} ${seg}`),
  ).join('\n\n');
  const contentInfo = db
    .prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`)
    .run(new Date().toISOString(), body);
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload, content_ref) VALUES (?, 'session.captured', 'capture', 'ok', '{}', ?)`,
  ).run(new Date().toISOString(), Number(contentInfo.lastInsertRowid));

  // Provider simulating Ollama being down: every call throws a connection error.
  const provider: LLMProvider = {
    name: 'down',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new TypeError('fetch failed');
    },
  };
  const d = new LLMDispatcher();
  d.register('p', provider);
  d.assign('reasoning', 'p');

  // With the circuit-breaker removed, failed chunks advance the cursor and the
  // session eventually finalizes with 0 entities — the pipeline never gets stuck
  // on a single toxic session (the old `break` caused permanent stalls).
  const r = await runBiographer(db, d, 1, { maxChunksPerTick: 10 });

  // Session finalized with 0 entities (all chunks failed but cursor advanced).
  const markers = db
    .prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'biographer.extracted'`)
    .get() as { c: number };
  assert.equal(markers.c, 1, 'session should be finalized even when all chunks fail');
  assert.equal(r.processed, 1, 'session counted as processed');
  assert.ok(r.errors.length > 0, 'errors should be recorded for the failed chunks');
  closeDb(db);
});

// Bug F regression — a session with ambiguous entities causes disambiguateEntity
// to call llm.invoke once per candidate. Before the dispatcher-level timeout,
// any one of those calls hanging would block runBiographer forever, which
// blocked Scheduler.tickOnce's `await handler(job)`, which blocked the entire
// daemon runLoop. The dispatcher now wraps every invoke in withTimeout, so a
// hung disambiguation falls into disambiguateEntity's catch path (oldest
// candidate) and the biographer run completes bounded by the timeout budget.
test('biographer: hung disambiguation does not wedge the run (Bug F)', async () => {
  const db = freshDb();

  // Seed two candidates so disambiguateEntity takes the multi-candidate LLM branch.
  upsertEntity(db, 'person', 'Ambiguous Person');
  upsertEntity(db, 'person', 'Ambiguous Person Two');

  // Provider: first call (extraction) returns a single entity matching the
  // seeded candidates; every subsequent call (disambiguation) hangs forever.
  let calls = 0;
  const provider: LLMProvider = {
    name: 'hang-on-disambig',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      calls++;
      if (calls === 1) {
        return {
          text: JSON.stringify({
            entities: [{ type: 'person', name: 'Ambiguous Person' }],
            relations: [],
          }),
          usage: { inputTokens: 0, outputTokens: 0 },
          costUsd: 0,
          latencyMs: 0,
          provider: 'hang-on-disambig',
        };
      }
      return new Promise(() => {}); // never resolves
    },
  };
  const d = new LLMDispatcher();
  d.register('p', provider);
  d.assign('reasoning', 'p');

  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      { role: 'user', content: 'tell me about Ambiguous Person' },
      { role: 'assistant', content: 'Ambiguous Person did something noteworthy today.' },
    ],
  });

  const started = Date.now();
  const result = await runBiographer(db, d, 10, { disambiguationTimeoutMs: 30 });
  const elapsed = Date.now() - started;

  // The run completed despite a hung disambiguation call. Without the
  // dispatcher timeout this would hang past node:test's 20s test timeout.
  assert.equal(result.processed, 1);
  assert.ok(elapsed < 5000, `runBiographer completed in ${elapsed}ms (< 5s budget)`);
  closeDb(db);
});

// A heavy backlog drain (limit=30 sessions) must not run unbounded: an overall
// per-tick wall-clock deadline stops claiming further sessions once the budget is
// spent, yielding gracefully so the next cron tick resumes the remaining work.
// This keeps a legit-but-slow drain from overrunning the scheduler's handler cap.
test('biographer: stops at the per-tick wall-clock deadline and resumes next tick', async () => {
  const db = freshDb();
  const llm = mockLLM(
    JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
  );

  // Three independent sessions, each a single processable chunk.
  for (let i = 0; i < 3; i++) {
    await captureSession(db, null, {
      sessionId: `s${i}`,
      turns: [
        { role: 'user', content: `session ${i}: tell me about Sam and the project` },
        { role: 'assistant', content: `Sam worked on project ${i} today, notably.` },
      ],
    });
  }

  // Injected clock advanced by the LLM itself: each invoke "costs" 60ms against
  // a 100ms deadline, so session 1 completes (extraction 0→60, finalize under
  // budget) and the session-2 claim finds the budget spent. Clock reads outside
  // invokes are free, keeping the test insensitive to check-site count.
  let t = 0;
  const now = () => t;
  const llmTimed = mockLLM(
    JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
  );
  const timedProvider = llmTimed.getProvider('reasoning');
  const origInvoke = timedProvider.invoke.bind(timedProvider);
  timedProvider.invoke = async (req) => {
    t += 60;
    return origInvoke(req);
  };

  const r = await runBiographer(db, llmTimed, 30, {
    minSessionBodyChars: 0,
    tickDeadlineMs: 100,
    now,
  });
  assert.ok(r.processed >= 1, `should process at least one session, got ${r.processed}`);
  assert.ok(r.processed < 3, `should stop early at the deadline, processed ${r.processed}`);

  // The remaining sessions survive — a normal (deadline-free) tick drains them.
  const r2 = await runBiographer(db, llm, 30, { minSessionBodyChars: 0 });
  assert.ok(r2.processed >= 1, 'remaining sessions should be processed on the next tick');
  closeDb(db);
});

// The deadline must bind INSIDE a session too, not just between sessions: a
// degraded provider makes every chunk burn its full timeout, and a single
// multi-chunk session slogging past the scheduler's 20-min reaper would
// wedge the job loop and trip the heartbeat respawn cycle.
test('biographer: deadline mid-session clips the chunk loop and parks progress', async () => {
  const db = freshDb();

  let invokes = 0;
  let t = 0;
  const now = () => t;
  const provider: LLMProvider = {
    name: 'count',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      invokes++;
      t += 150; // every call is "slow": one call alone blows the 100ms deadline
      return {
        text: JSON.stringify({ entities: [{ type: 'person', name: 'Dana' }], relations: [] }),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'count',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('p', provider);
  d.assign('reasoning', 'p');

  // ~46KB of user content → 3 chunks at CHUNK_CHARS=20000, all in ONE session.
  await captureSession(db, null, {
    sessionId: 'big',
    turns: [
      { role: 'user', content: 'Sam met Dana at the bakery in Lakeport today. '.repeat(960) },
      { role: 'assistant', content: 'Noted — Dana and the bakery, quite a day it was.' },
    ],
  });

  const r = await runBiographer(db, d, 10, {
    tickDeadlineMs: 100,
    domainGating: false,
    now,
  });

  assert.equal(invokes, 1, `only the pre-deadline batch may invoke, got ${invokes}`);
  assert.equal(r.processed, 0, 'session must park, not finalize');
  const prog = db.prepare('SELECT total_chunks, next_chunk FROM biographer_progress').get() as
    | { total_chunks: number; next_chunk: number }
    | undefined;
  assert.ok(prog, 'progress row must be parked');
  assert.ok(prog.total_chunks >= 2, `expected a multi-chunk session, got ${prog.total_chunks}`);
  assert.equal(prog.next_chunk, 1, 'cursor parks exactly after the completed batch');

  // A later, deadline-free tick resumes from the parked cursor and finishes.
  const r2 = await runBiographer(db, d, 10, { domainGating: false });
  assert.equal(r2.processed, 1, 'resumed session must finalize');
  const prog2 = db.prepare('SELECT COUNT(*) AS n FROM biographer_progress').get() as { n: number };
  assert.equal(prog2.n, 0, 'progress row cleared after resume');
  closeDb(db);
});

// Per-entity disambiguation is an LLM call each (5-50 entities/session, 60s
// timeout each) — past the deadline it must fall back to a plain upsert
// instead of queueing more bounded-but-slow calls.
test('biographer: deadline skips LLM disambiguation, entities still land', async () => {
  const db = freshDb();
  upsertEntity(db, 'person', 'Ambiguous Person');
  upsertEntity(db, 'person', 'Ambiguous Person Two');

  let invokes = 0;
  let t = 0;
  const now = () => t;
  const provider: LLMProvider = {
    name: 'count2',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      invokes++;
      t += 150; // extraction itself spends the whole 100ms deadline
      return {
        text: JSON.stringify({
          entities: [{ type: 'person', name: 'Ambiguous Person' }],
          relations: [],
        }),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'count2',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('p', provider);
  d.assign('reasoning', 'p');

  await captureSession(db, null, {
    sessionId: 's-disamb',
    turns: [
      { role: 'user', content: 'tell me about Ambiguous Person and what they said today' },
      { role: 'assistant', content: 'Ambiguous Person shared several stories at length.' },
    ],
  });

  const r = await runBiographer(db, d, 10, {
    minSessionBodyChars: 0,
    tickDeadlineMs: 100,
    domainGating: false,
    now,
  });

  assert.equal(invokes, 1, `disambiguation must not invoke past deadline, got ${invokes}`);
  assert.equal(r.processed, 1, 'session still finalizes');
  assert.equal(r.entitiesCreated, 1, 'entity upserted without disambiguation');
  assert.equal(r.sessionsSummarized, 0, 'summary skipped past deadline');
  closeDb(db);
});

test('batchInvokeTimeoutMs: scales with batch size but caps at 2× the chunk timeout', () => {
  assert.equal(batchInvokeTimeoutMs(120_000, 1), 120_000);
  assert.equal(batchInvokeTimeoutMs(120_000, 2), 240_000);
  assert.equal(batchInvokeTimeoutMs(120_000, 5), 240_000); // was 600_000 — a 10-min single await
  assert.equal(batchInvokeTimeoutMs(120_000, 0), 120_000);
});

// The drain job re-attempts up to 40 dead-letter rows × 2-min timeout each —
// unbounded that is an 80-minute worst case through the same wedge-prone loop.
test('retryClaimFailures: stops at deadlineMs, leaving remaining rows untouched', async () => {
  const db = freshDb();
  const llm = mockLLM(JSON.stringify({ claims: [] }));
  const ins = db.prepare(
    `INSERT INTO claim_failures (event_id, chunk_idx, chunk_body, attempts, last_error)
     VALUES (?, ?, ?, 1, 'timeout')`,
  );
  for (let c = 0; c < 3; c++) ins.run(999, c, `[USER] chunk body ${c}`);

  const seq = [0, 10, 200];
  let i = 0;
  const now = () => seq[Math.min(i++, seq.length - 1)];

  const r = await retryClaimFailures(db, llm, { max: 5, deadlineMs: 100, now });
  assert.equal(r.retried, 1, `deadline must stop the pass after one row, got ${r.retried}`);
  assert.equal(r.recovered, 1);
  assert.equal(r.openBacklog, 2, 'remaining rows stay open for the next pass');
  closeDb(db);
});

// ─── isLowQualityEntity unit tests ─────────────────────────────────────────────

test('isLowQualityEntity: drops transcript role markers', () => {
  for (const name of [
    'User',
    'USER',
    'user',
    'Assistant',
    'ASSISTANT',
    'Tool',
    'system',
    'Human',
  ]) {
    assert.equal(isLowQualityEntity(name), true, `${name} should be dropped`);
  }
});

test('isLowQualityEntity: drops bare numbers and git SHA fragments', () => {
  for (const name of ['10', '404', '93f6c9c', '9736258', 'abc1234', 'ABCDEF0', 'a1b2c3d4e5f6']) {
    assert.equal(isLowQualityEntity(name), true, `${name} should be dropped`);
  }
});

test('isLowQualityEntity: drops state-flag tokens', () => {
  for (const name of ['ON', 'OFF', 'TRUE', 'false', 'Enabled', 'disabled', 'NULL', 'undefined']) {
    assert.equal(isLowQualityEntity(name), true, `${name} should be dropped`);
  }
});

test('isLowQualityEntity: drops trivial-length names', () => {
  assert.equal(isLowQualityEntity(''), true);
  assert.equal(isLowQualityEntity(' '), true);
  assert.equal(isLowQualityEntity('a'), true);
  assert.equal(isLowQualityEntity('x'.repeat(201)), true);
});

test('isLowQualityEntity: keeps legitimate entities including tech-shorthand', () => {
  for (const name of [
    'Vercel',
    'qwen3:14b',
    'VERCEL_OIDC_TOKEN', // env var, uppercase but with underscores
    'API', // 3-char acronym, NOT a state flag
    'URL',
    'CORS',
    'HTTP 404', // number with surrounding context
    'Sam Rivera',
    'quillnote',
    'Disabled by maintenance window', // contains "disabled" but is longer than 10
    'Hong Kong', // 2-word place
  ]) {
    assert.equal(isLowQualityEntity(name), false, `${name} should be kept`);
  }
});

test('isLowQualityEntity: drops engineering-internal noise from coding captures', () => {
  // The junk class observed polluting the personal graph — all carry the
  // noise-prone types thing/error/topic.
  const noise: Array<[string, string]> = [
    ['lock-cleanup', 'thing'],
    ['PID-liveness', 'thing'],
    ['dispatch hash early-exit', 'thing'],
    ['CI on main', 'topic'],
    ['check-protocol-triggers script missing', 'error'],
    ['learning-queue.md over cap', 'thing'],
    ['Disagree', 'thing'],
    ['Stress Test', 'topic'],
  ];
  for (const [name, type] of noise) {
    assert.equal(isLowQualityEntity(name, type), true, `${name} (${type}) should be dropped`);
  }
});

test('isLowQualityEntity: drops Robin self-referential internals', () => {
  // Launchd labels are noise on ANY type the LLM assigns.
  for (const type of ['service', 'tool', 'thing']) {
    assert.equal(isLowQualityEntity('io.robin-assistant.daemon', type), true);
    assert.equal(isLowQualityEntity('io.robin-assistant.backup', type), true);
  }
  // Roadmap codenames mis-typed as projects.
  for (const name of ['M0 Phase A', 'Track B Phase 1', 'Phase 4a edge', 'Sprint 3']) {
    assert.equal(isLowQualityEntity(name, 'project'), true, `${name} should be dropped`);
  }
  // Real projects with proper-noun names must survive.
  for (const name of ['quillnote', 'widget-kit', 'TideTable', 'Birch Bakery']) {
    assert.equal(isLowQualityEntity(name, 'project'), false, `${name} should be kept`);
  }
});

test('isLowQualityEntity: drops library-typed entities wholesale', () => {
  // In a personal-life graph the `library` type only ever names a code library,
  // leaked from coding-session captures. A physical library is a `place`; a
  // cookbook collection is `book`. Dropped whatever the name looks like.
  for (const name of ['Zod', 'BullMQ', 'sqlite-vec', 'vLLM', 'Drizzle ORM', 'Three.js', 'React']) {
    assert.equal(isLowQualityEntity(name, 'library'), true, `${name} (library) should be dropped`);
  }
  // Same names under a non-blocked type are NOT dropped by the type rule (the LLM
  // may legitimately re-type a real-world referent), so the loss stays scoped.
  assert.equal(isLowQualityEntity('Canvas', 'thing'), false);
});

test('isLowQualityEntity: drops bare source-file references regardless of type', () => {
  for (const name of ['biographer.ts', 'dream.test.ts', 'learning-queue.md', 'config.yaml']) {
    assert.equal(isLowQualityEntity(name), true, `${name} should be dropped`);
  }
});

test('isLowQualityEntity: keeps <Capitalized>.js frameworks but still drops .js source files', () => {
  // Framework names follow `<Cap>.js` — real entities, not source-file noise.
  // Type is 'service' or 'thing' (not 'library' — that's a blocked dev type now).
  for (const name of ['Three.js', 'Next.js 16', 'Node.js 24', 'Discord.js', 'NextAuth.js v5']) {
    assert.equal(isLowQualityEntity(name, 'service'), false, `${name} framework should be kept`);
  }
  // Lowercase/hyphenated .js source files + non-.js files are still dropped.
  for (const name of ['event-bus.js:37', 'browse.js', 'Board.tsx', 'biographer.ts']) {
    assert.equal(isLowQualityEntity(name), true, `${name} source file should be dropped`);
  }
});

test('isLowQualityEntity: keeps real entities that read like dev jargon', () => {
  // These are legitimate and must survive — concrete types are NOT subjected to
  // the dev-internal pass even when the name resembles jargon/kebab.
  // Note: 'repository', 'library', 'tool', 'env_var' are blocked types now —
  // real-world things that share those type names get re-typed as 'service' or
  // 'thing' by the LLM.
  const real: Array<[string, string]> = [
    ['OpenTable', 'service'],
    ['Corner Bistro', 'organization'],
    ['City Museum', 'place'],
    ['Harbortown County zoning', 'topic'], // 3-word real topic, no jargon
  ];
  for (const [name, type] of real) {
    assert.equal(isLowQualityEntity(name, type), false, `${name} (${type}) should be kept`);
  }
});

test('isLowQualityEntity: drops Robin-internal jargon as thing/topic', () => {
  const noise: Array<[string, string]> = [
    ['Dream pipeline', 'topic'],
    ['Daily brief generation', 'topic'],
    ['Intuition injection', 'topic'],
    ['Ingest CLI', 'topic'],
    ['recall', 'thing'],
    ['embedder batch', 'thing'],
    ['hygiene pass', 'topic'],
    ['cognition jobs', 'topic'],
    ['primer assembly', 'thing'],
  ];
  for (const [name, type] of noise) {
    assert.equal(isLowQualityEntity(name, type), true, `${name} (${type}) should be dropped`);
  }
});

test('isLowQualityEntity: drops dates, phone numbers, measurements, and vague temporals', () => {
  const noise: Array<[string, string?]> = [
    ['2026-06-09'],
    ['2026-12-31'],
    ['2001-01-01'],
    ['2026-06'],
    ['555-0142'],
    ['(555) 555-0142'],
    ['40 cm x 60 cm'],
    ['480px'],
    ['120 BPM'],
    ['12 oz'],
    ['18%'],
    ['recovery 18%'],
    ['~July'],
    ['~March 2026'],
    ['28-32mm'],
    ['28mm sidewall wear', 'thing'],
    ['40 x 60 cm'],
  ];
  for (const [name, type] of noise) {
    assert.equal(isLowQualityEntity(name, type), true, `"${name}" should be dropped`);
  }
});

test('isLowQualityEntity: keeps real entities that resemble measurements', () => {
  const kept = [
    'Velora 28mm Touring Tire',
    'Harbortown County',
    'Acme 500ml Water Bottle',
    'Sam Rivera',
  ];
  for (const name of kept) {
    assert.equal(isLowQualityEntity(name), false, `"${name}" should be kept`);
  }
});

// ─── isLowQualityPredicate ────────────────────────────────────────────────────

test('isLowQualityPredicate: blocks co-occurrence fallback predicates', () => {
  const blocked = [
    'occurs_with',
    'related_to',
    'associated_with',
    'mentioned_with',
    'appears_with',
    'co-occurs_with',
    'linked_to',
    'connected_to',
  ];
  for (const p of blocked) {
    assert.equal(isLowQualityPredicate(p), true, `"${p}" should be blocked`);
  }
});

test('isLowQualityPredicate: keeps meaningful predicates', () => {
  const kept = [
    'uses',
    'works_at',
    'lives_in',
    'owns',
    'treats',
    'baked_at',
    'directed',
    'ordered',
    'authored',
  ];
  for (const p of kept) {
    assert.equal(isLowQualityPredicate(p), false, `"${p}" should be kept`);
  }
});

// ─── new entity filters: sentences, commit prefixes, phase codenames ─────────

test('isLowQualityEntity: drops sentence-length thing/topic names', () => {
  assert.equal(
    isLowQualityEntity('Implementer subagent fixes quality issues and merges', 'thing'),
    true,
    'sentence-length thing should be dropped',
  );
  assert.equal(
    isLowQualityEntity('execute using subagent-driven development in the current session', 'topic'),
    true,
    'sentence-length topic should be dropped',
  );
});

test('isLowQualityEntity: drops conventional-commit prefixes', () => {
  const commits = [
    'chore(deps): drop unused packages',
    'feat(linear): wave 2',
    'fix(shell): offset right-rail buttons',
    'refactor(dream): nightly cognition',
  ];
  for (const name of commits) {
    assert.equal(isLowQualityEntity(name, 'thing'), true, `"${name}" should be dropped`);
  }
});

test('isLowQualityEntity: drops phase/track codenames', () => {
  const codenames = ['Phase 0', 'Phase 4a edge', 'Track B Phase 4e', 'Stage 2'];
  for (const name of codenames) {
    assert.equal(isLowQualityEntity(name, 'thing'), true, `"${name}" should be dropped`);
  }
});

test('isLowQualityEntity: keeps short real-world thing/topic names', () => {
  const real = ['Harbortown County', 'Acme X1 autofocus', 'examplamide', 'fictorin'];
  for (const name of real) {
    assert.equal(isLowQualityEntity(name, 'thing'), false, `"${name}" should be kept`);
  }
});

// ─── filter integration: runBiographer drops noise + propagates to relations ───

test('biographer: filters role markers, numbers, SHAs from extraction', async () => {
  const db = freshDb();
  // LLM emits a mix of legitimate and noise entities + relations referencing both.
  const llm = mockLLM(
    JSON.stringify({
      entities: [
        { type: 'person', name: 'Sam', domain: 'identity' },
        { type: 'service', name: 'Vercel', domain: 'career' },
        { type: 'person', name: 'User' }, // role marker — drop
        { type: 'person', name: 'ASSISTANT' }, // role marker — drop
        { type: 'thing', name: '93f6c9c' }, // SHA — drop
        { type: 'thing', name: '10' }, // number — drop
        { type: 'thing', name: 'OFF' }, // state flag — drop
        { type: 'env_var', name: 'VERCEL_OIDC_TOKEN' }, // drop (env_var is blocked type)
      ],
      relations: [
        { subject: 'Sam', predicate: 'uses', object: 'Vercel' }, // keep
        { subject: 'User', predicate: 'installed', object: 'Vercel' }, // drop (subject)
        { subject: 'Vercel', predicate: 'set', object: 'OFF' }, // drop (object)
        { subject: 'Vercel', predicate: 'auto-injects', object: 'VERCEL_OIDC_TOKEN' }, // drop (object blocked)
      ],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's-noise',
    turns: [
      { role: 'user', content: 'set up vercel' },
      { role: 'assistant', content: 'Sam set up Vercel with VERCEL_OIDC_TOKEN.' },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  // 2 legitimate entities (Sam + Vercel), 1 legitimate relation (Sam uses Vercel)
  // VERCEL_OIDC_TOKEN dropped (env_var is a blocked type)
  assert.equal(r.entitiesCreated, 2, `expected 2 entities, got ${r.entitiesCreated}`);
  assert.equal(r.relationsCreated, 1, `expected 1 relation, got ${r.relationsCreated}`);

  const names = (
    db.prepare('SELECT canonical_name FROM entities').all() as Array<{ canonical_name: string }>
  ).map((e) => e.canonical_name);
  assert.ok(names.includes('Sam'));
  assert.ok(names.includes('Vercel'));
  assert.ok(
    !names.includes('VERCEL_OIDC_TOKEN'),
    'VERCEL_OIDC_TOKEN should have been filtered (env_var blocked)',
  );
  assert.ok(!names.includes('User'), 'User should have been filtered');
  assert.ok(!names.includes('ASSISTANT'), 'ASSISTANT should have been filtered');
  assert.ok(!names.includes('93f6c9c'), 'SHA should have been filtered');
  closeDb(db);
});

test('biographer: drops occurs_with relations during extraction', async () => {
  const db = freshDb();
  const llm = mockLLM(
    JSON.stringify({
      entities: [
        { type: 'person', name: 'Sam', domain: 'identity' },
        { type: 'service', name: 'Vercel', domain: 'career' },
        { type: 'thing', name: 'Sentry', domain: 'career' },
      ],
      relations: [
        { subject: 'Sam', predicate: 'uses', object: 'Vercel' }, // keep — meaningful
        { subject: 'Vercel', predicate: 'occurs_with', object: 'Sentry' }, // drop — noise
        { subject: 'Sam', predicate: 'related_to', object: 'Sentry' }, // drop — noise
      ],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's-occurs',
    turns: [
      { role: 'user', content: 'deploy to vercel with sentry' },
      { role: 'assistant', content: 'Sam deploys to Vercel with Sentry monitoring.' },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  assert.equal(r.entitiesCreated, 3, `expected 3 entities, got ${r.entitiesCreated}`);
  assert.equal(r.relationsCreated, 1, 'only the "uses" relation should survive');
  closeDb(db);
});

// ─── knowledge.doc event processing ──────────────────────────────────────────

test('biographer: processes knowledge.doc events (not just session.captured)', async () => {
  const db = freshDb();
  const llm = mockLLM(
    JSON.stringify({
      entities: [
        { type: 'person', name: 'Sam', domain: 'identity' },
        { type: 'place', name: 'Lakeport', domain: 'home' },
      ],
      relations: [{ subject: 'Sam', predicate: 'lives in', object: 'Lakeport' }],
    }),
  );
  // Simulate what ingestContentDocs writes — a knowledge.doc event (plain markdown, no role markers)
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Sam lives in Lakeport, Nebraska. He bakes rye bread most mornings.',
    payload: { external_id: 'doc:content/knowledge/test.md', sha: 'abc123' },
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1, 'knowledge.doc event should be processed');
  assert.equal(r.entitiesCreated, 2);
  assert.equal(r.relationsCreated, 1);
  closeDb(db);
});

test('biographer: claims pass works on knowledge.doc (no [USER] markers needed)', async () => {
  const db = freshDb();
  const llm = dualLLM(
    JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
    JSON.stringify({
      claims: [
        {
          topic: 'home-location',
          claim: 'Sam lives in Lakeport',
          confidence: 0.9,
          domain: 'home',
        },
      ],
    }),
  );
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Sam lives in Lakeport, Nebraska. He is a baker.',
    payload: { external_id: 'doc:content/knowledge/test2.md', sha: 'def456' },
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0, draftClaims: true });
  assert.equal(r.processed, 1);
  assert.equal(
    r.claimsDrafted,
    1,
    'claims should be drafted from knowledge.doc without [USER] markers',
  );
  closeDb(db);
});

// ─── claim-drafting second pass ────────────────────────────────────────────────

/**
 * Dispatcher whose response depends on the system prompt: the entity/relation
 * pass and the claims pass use distinct prompts, so we route by a substring
 * match. Lets a single mock drive both passes in one runBiographer call.
 */
function dualLLM(entityRelJson: string, claimsJson: string): LLMDispatcher {
  const p: LLMProvider = {
    name: 'dual',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      const isClaims = (req.systemPrompt ?? '').includes('DURABLE PERSONAL FACTS');
      return {
        text: isClaims ? claimsJson : entityRelJson,
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'dual',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('d', p);
  d.assign('reasoning', 'd');
  return d;
}

test('extractClaims: parses fenced JSON and tolerates invalid output', async () => {
  const ok = mockLLM(
    '```json\n' +
      JSON.stringify({
        claims: [{ topic: 'job-role', claim: 'Payments Infra', confidence: 0.9 }],
      }) +
      '\n```',
  );
  const okOut = await extractClaims(ok, '[USER]\nmy role is Payments Infra', 5000, 'test');
  assert.equal(okOut.claims.length, 1);
  assert.equal(okOut.claims[0].topic, 'job-role');
  assert.equal(okOut.failure, undefined, 'a valid parse has no failure');

  // Garbage output no longer throws — it returns claims:[] with a failure reason
  // so the chunk loop can dead-letter it (decision 5).
  const bad = mockLLM('not json at all');
  const badOut = await extractClaims(bad, 'x', 5000, 'test');
  assert.deepEqual(badOut.claims, []);
  assert.ok(badOut.failure, 'unparseable output reports a failure');
});

test('extractClaims: reports parse failure distinctly from zero claims', async () => {
  // A genuine but MALFORMED extraction (contains the "claims" key, so it is a real
  // attempt, not prose) → claims:[] WITH a raw parse-failure reason so it stays
  // visible and retryable.
  const garbage = mockLLM('{"claims": [ not ] valid JSON');
  const garbled = await extractClaims(garbage, 'x', 5000, 'test');
  assert.deepEqual(garbled.claims, []);
  assert.ok(garbled.failure && /parse/i.test(garbled.failure), 'parse failure is flagged');

  // A model that legitimately found nothing durable → claims:[] with NO failure.
  const empty = mockLLM(JSON.stringify({ claims: [] }));
  const emptyOut = await extractClaims(empty, 'x', 5000, 'test');
  assert.deepEqual(emptyOut.claims, []);
  assert.equal(emptyOut.failure, undefined, 'an empty-but-valid extraction is not a failure');
});

test('extractClaims: recovers JSON wrapped in prose/backticks (claim_failures fix)', async () => {
  const obj = { claims: [{ topic: 'home-location', claim: 'lives in Oregon', confidence: 0.8 }] };
  // 1. Single-backtick wrap: `{"claims":[]}` — the old fence strip needed THREE.
  const ticked = mockLLM(`\`${JSON.stringify({ claims: [] })}\``);
  const tickedOut = await extractClaims(ticked, 'x', 5000, 'test');
  assert.deepEqual(tickedOut.claims, []);
  assert.equal(tickedOut.failure, undefined, 'single-backtick-wrapped JSON parses');

  // 2. Leading prose before a ```json fence ("Here's the JSON: …").
  const prefaced = mockLLM(`Here's the JSON:\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\``);
  const prefacedOut = await extractClaims(prefaced, '[USER]\nlives in Oregon', 5000, 'test');
  assert.equal(prefacedOut.claims.length, 1);
  assert.equal(prefacedOut.failure, undefined, 'prose before a fence still recovers');

  // 3. Trailing prose after the object (the "non-whitespace after JSON" failure).
  const trailing = mockLLM(`${JSON.stringify(obj)}\n\nHope that helps!`);
  const trailingOut = await extractClaims(trailing, '[USER]\nlives in Oregon', 5000, 'test');
  assert.equal(trailingOut.claims.length, 1);
  assert.equal(trailingOut.failure, undefined, 'trailing sign-off after JSON still parses');

  // 4. Pure prose with no JSON object still fails safely (dead-letter, not false
  //    success) — but with a STABLE signature so the backlog alert can exclude this
  //    non-recoverable class (temperature-0 format-refusals) like it excludes
  //    `tick deadline exceeded`. See extractClaims / genuineBacklog.
  const prose = mockLLM('All three agents finished their review of the spec.');
  const proseOut = await extractClaims(prose, 'x', 5000, 'test');
  assert.deepEqual(proseOut.claims, []);
  assert.ok(proseOut.failure, 'a response with no JSON object still reports a failure');
  assert.equal(
    proseOut.failure,
    'no json in model output',
    'no-JSON failures use a stable signature the backlog alert can filter',
  );
});

test('biographer: draftClaims off by default → no candidates', async () => {
  const db = freshDb();
  const llm = dualLLM(
    JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
    JSON.stringify({ claims: [{ topic: 'home', claim: 'lives in Oregon', confidence: 0.8 }] }),
  );
  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      { role: 'user', content: 'I live in Oregon' },
      { role: 'assistant', content: 'Sam lives in Oregon.' },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  assert.equal(r.claimsDrafted, 0, 'no claims when draftClaims is off');
  const c = db.prepare(`SELECT COUNT(*) AS c FROM belief_candidates`).get() as { c: number };
  assert.equal(c.c, 0);
  closeDb(db);
});

test('biographer: draftClaims on → inserts pending candidates linked to the session', async () => {
  const db = freshDb();
  const llm = dualLLM(
    JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
    JSON.stringify({
      claims: [
        { topic: 'Job Role', claim: 'Payments Infra', confidence: 0.9, domain: 'career' },
        {
          topic: 'home-location',
          claim: 'Harbortown County Oregon',
          confidence: 0.7,
          domain: 'home',
        },
      ],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      {
        role: 'user',
        content: 'my role at Acme is Payments Infra and I live in Harbortown County',
      },
      { role: 'assistant', content: 'Got it.' },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0, draftClaims: true });
  assert.equal(r.processed, 1);
  assert.equal(r.claimsDrafted, 2);

  const cands = db
    .prepare(`SELECT topic, claim, confidence, source_event_id, status FROM belief_candidates`)
    .all() as Array<{
    topic: string;
    claim: string;
    confidence: number | null;
    source_event_id: number | null;
    status: string;
  }>;
  assert.equal(cands.length, 2);
  // topic is normalized
  assert.ok(cands.some((c) => c.topic === 'job-role'));
  assert.ok(cands.some((c) => c.topic === 'home-location'));
  // all pending, linked to the captured session event
  for (const c of cands) {
    assert.equal(c.status, 'pending');
    assert.ok(c.source_event_id && c.source_event_id > 0);
  }
  closeDb(db);
});

test('biographer: claims pass skips chunks with no [USER] content', async () => {
  const db = freshDb();
  const llm = dualLLM(
    JSON.stringify({ entities: [], relations: [] }),
    JSON.stringify({ claims: [{ topic: 'x', claim: 'should not appear', confidence: 0.5 }] }),
  );
  // Assistant/tool-only body — has role markers but no [USER]. The biographer's
  // no-human-content guard skips it entirely; either way no claims should land.
  const body = `[ASSISTANT]\n${'this is a long assistant-only turn. '.repeat(50)}`;
  const contentInfo = db
    .prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`)
    .run(new Date().toISOString(), body);
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload, content_ref) VALUES (?, 'session.captured', 'capture', 'ok', '{}', ?)`,
  ).run(new Date().toISOString(), Number(contentInfo.lastInsertRowid));

  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0, draftClaims: true });
  assert.equal(r.claimsDrafted, 0);
  const c = db.prepare(`SELECT COUNT(*) AS c FROM belief_candidates`).get() as { c: number };
  assert.equal(c.c, 0);
  closeDb(db);
});

test('biographer: claims pass caps drafts per session', async () => {
  const db = freshDb();
  // Claims pass returns 30 distinct claims; the session cap is 20.
  const manyClaims = JSON.stringify({
    claims: Array.from({ length: 30 }, (_, i) => ({
      topic: `topic-${i}`,
      claim: `claim ${i}`,
      confidence: 0.5,
      domain: 'preferences',
    })),
  });
  const llm = dualLLM(JSON.stringify({ entities: [], relations: [] }), manyClaims);
  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      {
        role: 'user',
        content: 'here are a lot of durable facts about me and my world that should be drafted',
      },
      { role: 'assistant', content: 'noted all of those durable facts about you' },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0, draftClaims: true });
  assert.equal(r.claimsDrafted, 20, 'should cap at MAX_CLAIMS_PER_SESSION');
  const c = db.prepare(`SELECT COUNT(*) AS c FROM belief_candidates`).get() as { c: number };
  assert.equal(c.c, 20);
  closeDb(db);
});

test('biographer: a failing claims pass does not block entity/relation extraction', async () => {
  const db = freshDb();
  // Entity/relation pass succeeds; claims pass returns garbage that fails to parse.
  const p: LLMProvider = {
    name: 'claims-bad',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      const isClaims = (req.systemPrompt ?? '').includes('DURABLE PERSONAL FACTS');
      return {
        text: isClaims
          ? 'totally not json'
          : JSON.stringify({
              entities: [{ type: 'person', name: 'Sam', domain: 'identity' }],
              relations: [],
            }),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'claims-bad',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('p', p);
  d.assign('reasoning', 'p');

  await captureSession(db, null, {
    sessionId: 's1',
    turns: [
      { role: 'user', content: 'tell me everything you know about Sam and his background' },
      { role: 'assistant', content: 'Sam is a person with a notable background and history.' },
    ],
  });
  const r = await runBiographer(db, d, 10, { minSessionBodyChars: 0, draftClaims: true });
  // Entity extraction still succeeded despite the claims pass throwing.
  assert.equal(r.processed, 1);
  assert.equal(r.entitiesCreated, 1);
  assert.equal(r.claimsDrafted, 0);
  assert.ok(
    r.errors.some((e) => e.includes('claims chunk')),
    'a claims-chunk error should be recorded',
  );
  // The unparseable claims chunk lands in the dead-letter queue (validation failure).
  const dead = db.prepare(`SELECT COUNT(*) AS c FROM claim_failures`).get() as { c: number };
  assert.equal(dead.c, 1, 'a parse-failed claims chunk is dead-lettered');
  closeDb(db);
});

// ─── claim-extraction dead-letter (§C3) ────────────────────────────────────────

// A claims-pass chunk whose LLM call times out (withTimeout → TimeoutError) is
// caught by the chunk loop and written to claim_failures VERBATIM so the retry
// pass can re-run the exact same text.
test('biographer: a claims-chunk timeout writes a dead letter with the verbatim chunk', async () => {
  const db = freshDb();
  // Entity/relation pass resolves; the claims pass hangs forever so its
  // withTimeout (driven by the short chunkTimeoutMs below) rejects with a
  // TimeoutError, exercising the catch-path dead-letter write.
  const p: LLMProvider = {
    name: 'claims-hang',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      const isClaims = (req.systemPrompt ?? '').includes('DURABLE PERSONAL FACTS');
      if (isClaims) return new Promise(() => {}); // never resolves → timeout
      return {
        text: JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'claims-hang',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('p', p);
  d.assign('reasoning', 'p');

  await captureSession(db, null, {
    sessionId: 's-timeout',
    turns: [
      { role: 'user', content: 'tell me about Sam and his life so this chunk has user content' },
      { role: 'assistant', content: 'Sam is a person with a documented life and history.' },
    ],
  });
  const r = await runBiographer(db, d, 10, {
    minSessionBodyChars: 0,
    draftClaims: true,
    chunkTimeoutMs: 30,
  });
  // Entity extraction still completed; the claims timeout did not block it.
  assert.equal(r.processed, 1);

  const rows = db
    .prepare(`SELECT event_id, chunk_idx, chunk_body, attempts, last_error FROM claim_failures`)
    .all() as Array<{
    event_id: number;
    chunk_idx: number;
    chunk_body: string;
    attempts: number;
    last_error: string | null;
  }>;
  assert.equal(rows.length, 1, 'the timed-out chunk is dead-lettered (single upserted row)');
  const row = rows[0];
  assert.ok(row.event_id > 0);
  assert.equal(row.chunk_idx, 0, 'single-chunk session → chunk 0');
  // The chunk loop writes the dead letter at attempts=1. The retry pass no longer
  // runs inside the biographer tick (it moved to the nightly dream pass, spec §C3),
  // so a single tick leaves the row at its initial attempt count.
  assert.equal(row.attempts, 1, 'chunk-loop write = attempts 1');
  assert.ok(
    row.last_error && /timed out|timeout/i.test(row.last_error),
    'error mentions the timeout',
  );

  // chunk_body is the VERBATIM chunk text the loop passed to extractClaims — it
  // carries the [USER] content (preprocessForExtraction keeps user turns).
  assert.ok(row.chunk_body.includes('[USER]'), 'verbatim chunk body retained');
  assert.ok(row.chunk_body.includes('tell me about Sam'), 'verbatim user text retained');
  closeDb(db);
});

// A validation failure (model responded, output didn't parse) writes a dead
// letter; a legitimately empty extraction ({"claims":[]}) does not.
test('biographer: a validation failure dead-letters, a legitimately empty chunk does not', async () => {
  // Case A — claims pass returns garbage → one dead letter.
  const dbBad = freshDb();
  const bad: LLMProvider = {
    name: 'claims-garbage',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => ({
      text: (req.systemPrompt ?? '').includes('DURABLE PERSONAL FACTS')
        ? 'this is not json'
        : JSON.stringify({ entities: [], relations: [] }),
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
      latencyMs: 0,
      provider: 'claims-garbage',
    }),
  };
  const dBad = new LLMDispatcher();
  dBad.register('p', bad);
  dBad.assign('reasoning', 'p');
  await captureSession(dbBad, null, {
    sessionId: 's-bad',
    turns: [
      { role: 'user', content: 'here is some durable content about my life worth extracting' },
      { role: 'assistant', content: 'Acknowledged, noting these durable facts about you.' },
    ],
  });
  await runBiographer(dbBad, dBad, 10, { minSessionBodyChars: 0, draftClaims: true });
  const badCount = dbBad.prepare(`SELECT COUNT(*) AS c FROM claim_failures`).get() as { c: number };
  assert.equal(badCount.c, 1, 'validation failure is dead-lettered');
  closeDb(dbBad);

  // Case B — claims pass returns a valid-but-empty extraction → no dead letter.
  const dbEmpty = freshDb();
  const llmEmpty = dualLLM(
    JSON.stringify({ entities: [], relations: [] }),
    JSON.stringify({ claims: [] }),
  );
  await captureSession(dbEmpty, null, {
    sessionId: 's-empty',
    turns: [
      { role: 'user', content: 'here is some durable content about my life worth extracting' },
      { role: 'assistant', content: 'Acknowledged, noting these durable facts about you.' },
    ],
  });
  const rEmpty = await runBiographer(dbEmpty, llmEmpty, 10, {
    minSessionBodyChars: 0,
    draftClaims: true,
  });
  assert.equal(rEmpty.claimsDrafted, 0);
  const emptyCount = dbEmpty.prepare(`SELECT COUNT(*) AS c FROM claim_failures`).get() as {
    c: number;
  };
  assert.equal(emptyCount.c, 0, 'a clean empty extraction is NOT a failure');
  closeDb(dbEmpty);
});

// Re-failing the same (event_id, chunk_idx) bumps attempts via the upsert rather
// than inserting a duplicate row — the UNIQUE(event_id, chunk_idx) constraint.
test('biographer: re-failing the same chunk bumps attempts instead of duplicating', async () => {
  const db = freshDb();
  // Pre-seed a dead letter for (event 999, chunk 0) at attempts=1.
  db.prepare(
    `INSERT INTO claim_failures (event_id, chunk_idx, chunk_body, last_error)
     VALUES (?,?,?,?)`,
  ).run(999, 0, '[USER]\noriginal chunk text', 'json parse: first failure');

  // A second failure for the same key must upsert (attempts→2), not insert.
  db.prepare(
    `INSERT INTO claim_failures (event_id, chunk_idx, chunk_body, last_error)
     VALUES (?,?,?,?)
     ON CONFLICT(event_id, chunk_idx) DO UPDATE SET
       attempts = attempts + 1, last_error = excluded.last_error, ts = datetime('now')`,
  ).run(999, 0, '[USER]\noriginal chunk text', 'schema: second failure');

  const rows = db
    .prepare(
      `SELECT attempts, last_error FROM claim_failures WHERE event_id = 999 AND chunk_idx = 0`,
    )
    .all() as Array<{ attempts: number; last_error: string }>;
  assert.equal(rows.length, 1, 'no duplicate row for the same (event_id, chunk_idx)');
  assert.equal(rows[0].attempts, 2, 'attempts bumped on re-failure');
  assert.equal(rows[0].last_error, 'schema: second failure', 'last_error updated to the latest');
  closeDb(db);
});

// ─── duplicate-body dead-letter guard ───────────────────────────────────────────
// Incremental re-captures of a growing session re-present byte-identical chunks
// under distinct event ids. One row per body is enough — the canonical row is
// claim-drain's retry vehicle; clones only multiply deterministic failures.
test('recordClaimFailure: a byte-identical body under a NEW key is not re-queued', () => {
  const db = freshDb();
  const body = '[USER]\nthe same skill boilerplate heading every capture snapshot';
  recordClaimFailure(db, 1, 0, body, 'json parse: first failure');

  // A different event presenting the identical body: no second row.
  recordClaimFailure(db, 2, 0, body, 'json parse: first failure');
  // A different chunk index too — still the same body, still no second row.
  recordClaimFailure(db, 3, 4, body, 'json parse: first failure');
  const count = db.prepare(`SELECT COUNT(*) AS c FROM claim_failures`).get() as { c: number };
  assert.equal(count.c, 1, 'identical bodies collapse to one dead-letter row');

  // The canonical row's OWN retry upsert must still go through (attempts bump).
  recordClaimFailure(db, 1, 0, body, 'json parse: second failure');
  const row = db
    .prepare(`SELECT attempts, last_error FROM claim_failures WHERE event_id = 1`)
    .get() as { attempts: number; last_error: string };
  assert.equal(row.attempts, 2, 'self-upsert is unaffected by the guard');
  assert.equal(row.last_error, 'json parse: second failure');

  // A genuinely different body inserts normally.
  recordClaimFailure(db, 4, 0, '[USER]\nentirely different content', 'json parse: first failure');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM claim_failures`).get() as { c: number };
  assert.equal(total.c, 2, 'distinct bodies still dead-letter independently');
  closeDb(db);
});

test('biographer: an already-dead-lettered identical chunk skips the LLM entirely', async () => {
  const db = freshDb();
  let claimsInvocations = 0;
  const p: LLMProvider = {
    name: 'claims-garbage-counting',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      const isClaims = (req.systemPrompt ?? '').includes('DURABLE PERSONAL FACTS');
      if (isClaims) claimsInvocations++;
      return {
        text: isClaims
          ? 'All three agents finished their review.'
          : JSON.stringify({ entities: [], relations: [] }),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'claims-garbage-counting',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('p', p);
  d.assign('reasoning', 'p');

  // Two events with byte-identical bodies. captureSession's own hash dedup keys
  // on user turns, so identical re-captures of a GROWING session slip past it
  // (the hash differs while early chunk bodies stay identical — the observed
  // pattern). Model that here by capturing once and cloning the event row under
  // a fresh hash, exactly what a later snapshot of the same session looks like.
  await captureSession(db, null, {
    sessionId: 's-dup',
    turns: [
      { role: 'user', content: 'durable content about my life worth extracting here' },
      { role: 'assistant', content: 'Acknowledged, noting these durable facts about you.' },
    ],
  });
  db.prepare(
    `INSERT INTO events (ts, kind, source, actor, duration_ms, status, payload, content_ref)
     SELECT ts, kind, source, actor, duration_ms, status,
            json_set(payload, '$.hash', 'recapture-of-the-grown-session'), content_ref
       FROM events WHERE kind = 'session.captured'`,
  ).run();

  const r = await runBiographer(db, d, 10, { minSessionBodyChars: 0, draftClaims: true });
  assert.equal(r.processed, 2, 'both captures are processed for entities');
  assert.equal(claimsInvocations, 1, 'the twin chunk never reaches the LLM');
  assert.equal(r.claimsDeduped, 1, 'the skip is counted');
  const count = db.prepare(`SELECT COUNT(*) AS c FROM claim_failures`).get() as { c: number };
  assert.equal(count.c, 1, 'one dead-letter row for the shared body');
  closeDb(db);
});

// ─── claim-extraction dead-letter RETRY pass (§C3, Task 8) ──────────────────────

/**
 * Claims-only dispatcher for the retry pass. `retryClaimFailures` invokes the
 * claim-extraction prompt directly; `insertCandidateWithDedup` then tries to
 * embed each surviving claim (an extra `llm.invoke`) but degrades to an exact
 * insert when the embed fails — these mocks only serve `reasoning`, so the embed
 * path falls through harmlessly. `onInvoke` lets a test count claim calls.
 */
function claimsLLM(claimsJson: string, onClaimsInvoke?: () => void): LLMDispatcher {
  const p: LLMProvider = {
    name: 'claims-only',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      const isClaims = (req.systemPrompt ?? '').includes('DURABLE PERSONAL FACTS');
      if (isClaims) onClaimsInvoke?.();
      return {
        text: isClaims ? claimsJson : '[]',
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'claims-only',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('p', p);
  d.assign('reasoning', 'p');
  return d;
}

/** Seed a claim_failures row directly; returns the event id it points at. */
function seedDeadLetter(
  db: ReturnType<typeof freshDb>,
  opts: {
    eventId: number;
    chunkIdx?: number;
    chunkBody?: string;
    attempts?: number;
    ageDays?: number;
    lastError?: string;
  },
): void {
  const ts =
    opts.ageDays != null
      ? new Date(Date.now() - opts.ageDays * 86_400_000)
          .toISOString()
          .slice(0, 19)
          .replace('T', ' ')
      : null;
  db.prepare(
    `INSERT INTO claim_failures (event_id, chunk_idx, chunk_body, attempts, last_error, ts)
     VALUES (?,?,?,?,?, COALESCE(?, datetime('now')))`,
  ).run(
    opts.eventId,
    opts.chunkIdx ?? 0,
    opts.chunkBody ?? '[USER]\nmy primary stand mixer is an Acme X1',
    opts.attempts ?? 1,
    opts.lastError ?? 'json parse: seeded',
    ts,
  );
}

test('retry pass re-extracts a dead letter and clears it on success', async () => {
  const db = freshDb();
  // A real source event so provenance recompute has a kind to classify.
  await captureSession(db, null, {
    sessionId: 's-retry-ok',
    turns: [
      { role: 'user', content: 'my primary stand mixer is an Acme X1 and I bake sourdough' },
      { role: 'assistant', content: 'Noted — Acme X1 recorded as your primary stand mixer.' },
    ],
  });
  const eventId = (
    db.prepare(`SELECT id FROM events WHERE kind = 'session.captured'`).get() as { id: number }
  ).id;
  seedDeadLetter(db, { eventId, chunkBody: '[USER]\nmy primary stand mixer is an Acme X1' });

  const llm = claimsLLM(
    JSON.stringify({
      claims: [
        { topic: 'primary-mixer', claim: 'Acme X1', confidence: 0.9, domain: 'preferences' },
      ],
    }),
  );
  const r = await retryClaimFailures(db, llm);
  assert.equal(r.retried, 1);
  assert.equal(r.recovered, 1, 'a clean re-extraction recovers the row');

  // Row deleted, candidate inserted via the normal dedup path.
  const remaining = db.prepare(`SELECT COUNT(*) AS c FROM claim_failures`).get() as { c: number };
  assert.equal(remaining.c, 0, 'recovered dead letter is deleted');
  const cands = listBeliefCandidates(db, { status: 'pending' });
  assert.equal(cands.length, 1, 'recovered claim entered the candidate queue');
  assert.equal(cands[0].topic, 'primary-mixer');
  // Provenance recomputed from the source event kind (session.captured → first-party),
  // NOT hardcoded 'unknown'.
  assert.equal(cands[0].provenance, 'first-party', 'provenance recomputed from source event kind');
  closeDb(db);
});

test('a failed retry bumps attempts; attempts >= 3 rows are not retried', async () => {
  const db = freshDb();
  // One open row (attempts=1) that will re-fail, and one exhausted row (attempts=3).
  seedDeadLetter(db, { eventId: 101, chunkIdx: 0, attempts: 1 });
  seedDeadLetter(db, { eventId: 102, chunkIdx: 0, attempts: 3 });

  let claimCalls = 0;
  // Garbage claims output → extractClaims returns a failure → recordClaimFailure bumps.
  const llm = claimsLLM('not valid json', () => {
    claimCalls++;
  });
  const r = await retryClaimFailures(db, llm);
  assert.equal(r.retried, 1, 'only the open (attempts<3) row is retried');
  assert.equal(claimCalls, 1, 'the exhausted row is never sent to the LLM');
  assert.equal(r.recovered, 0);

  const open = db.prepare(`SELECT attempts FROM claim_failures WHERE event_id = 101`).get() as {
    attempts: number;
  };
  assert.equal(open.attempts, 2, 'a failed retry bumps attempts');
  const exhausted = db
    .prepare(`SELECT attempts FROM claim_failures WHERE event_id = 102`)
    .get() as { attempts: number };
  assert.equal(exhausted.attempts, 3, 'the exhausted row is untouched');
  closeDb(db);
});

// ─── Subscription-limit outage semantics ────────────────────────────────────
// A usage-limited subscription account surfaces as SubscriptionLimitError from
// the claude-agent provider (the SDK returns the limit banner as "successful"
// text). Without outage handling the biographer would burn retry attempts and
// finalize queued sessions with empty extractions while limited.

/** Dispatcher whose `reasoning` invokes throw SubscriptionLimitError, optionally only for claims prompts. */
function limitedLLM(opts: { onlyClaims?: boolean; entityRelJson?: string } = {}): {
  d: LLMDispatcher;
  calls: { claims: number; other: number };
} {
  const calls = { claims: 0, other: 0 };
  const p: LLMProvider = {
    name: 'limited',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      const isClaims = (req.systemPrompt ?? '').includes('DURABLE PERSONAL FACTS');
      if (isClaims) calls.claims++;
      else calls.other++;
      if (!opts.onlyClaims || isClaims) {
        throw new SubscriptionLimitError("You've hit your Sonnet limit · resets Jun 15 at 7am");
      }
      return {
        text: opts.entityRelJson ?? JSON.stringify({ entities: [], relations: [] }),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'limited',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('p', p);
  d.assign('reasoning', 'p');
  return { d, calls };
}

test('retry pass: a subscription-limit outage aborts without burning attempts', async () => {
  const db = freshDb();
  seedDeadLetter(db, { eventId: 401, chunkIdx: 0, attempts: 1, ageDays: 1 });
  seedDeadLetter(db, { eventId: 402, chunkIdx: 0, attempts: 1 });

  const { d, calls } = limitedLLM();
  const r = await retryClaimFailures(db, d);

  assert.equal(calls.claims, 1, 'the pass stops at the first outage — no further LLM calls');
  assert.equal(r.recovered, 0);
  const attempts = db
    .prepare(`SELECT event_id, attempts FROM claim_failures ORDER BY event_id`)
    .all() as Array<{ event_id: number; attempts: number }>;
  assert.deepEqual(
    attempts,
    [
      { event_id: 401, attempts: 1 },
      { event_id: 402, attempts: 1 },
    ],
    'an outage never increments attempts — the rows stay fully retryable',
  );
  closeDb(db);
});

test('entity pass: a subscription-limit outage aborts the tick without advancing the cursor', async () => {
  const db = freshDb();
  await captureSession(db, null, {
    sessionId: 's-outage',
    turns: [
      { role: 'user', content: 'my primary stand mixer is an Acme X1 and I bake sourdough' },
      { role: 'assistant', content: 'Noted — Acme X1 recorded as your primary stand mixer.' },
    ],
  });

  const { d, calls } = limitedLLM();
  const r = await runBiographer(db, d, 10, { minSessionBodyChars: 0, draftClaims: true });

  // No marker → the session is NOT "done"; no silent empty extraction.
  const markers = db
    .prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'biographer.extracted'`)
    .get() as { c: number };
  assert.equal(markers.c, 0, 'no extracted marker is written during an outage');
  assert.equal(r.processed, 0, 'the session does not count as processed');

  // Progress is parked at the failed chunk so the next tick resumes exactly there.
  const progress = db
    .prepare(`SELECT next_chunk, total_chunks FROM biographer_progress`)
    .all() as Array<{ next_chunk: number; total_chunks: number }>;
  assert.equal(progress.length, 1, 'a progress row parks the session for resume');
  assert.equal(progress[0].next_chunk, 0, 'cursor still points at the failed chunk');

  // The tick aborts on the FIRST outage — claims pass and further targets never run.
  assert.equal(calls.other, 1, 'exactly one extraction call before aborting');
  assert.equal(calls.claims, 0, 'the claims pass never runs after an entity-pass outage');
  assert.match(r.errors.join('\n'), /subscription limit/i);
  closeDb(db);
});

test('claims pass: a mid-pass outage dead-letters remaining chunks without LLM calls and keeps entity work', async () => {
  const db = freshDb();
  // Two user turns big enough to land in separate chunks (CHUNK_CHARS = 20000),
  // each carrying [USER] so both are claims-eligible.
  const filler = 'I bake sourdough loaves in Lakeport with my Acme X1 on most weekends. '.repeat(
    170,
  );
  await captureSession(db, null, {
    sessionId: 's-claims-outage',
    turns: [
      { role: 'user', content: `first durable block: ${filler}` },
      { role: 'assistant', content: 'Noted, recording those baking habits.' },
      { role: 'user', content: `second durable block: ${filler}` },
    ],
  });
  const eventId = (
    db.prepare(`SELECT id FROM events WHERE kind = 'session.captured'`).get() as { id: number }
  ).id;

  const { d, calls } = limitedLLM({
    onlyClaims: true,
    entityRelJson: JSON.stringify({
      entities: [{ type: 'product', name: 'Acme X1', domain: 'creative' }],
      relations: [],
    }),
  });
  const r = await runBiographer(db, d, 10, { minSessionBodyChars: 0, draftClaims: true });

  // Entity extraction succeeded → the session finalizes and its work is kept.
  const marker = db
    .prepare(
      `SELECT json_extract(payload, '$.entities') AS e FROM events
        WHERE kind = 'biographer.extracted' AND json_extract(payload, '$.source_event_id') = ?`,
    )
    .get(eventId) as { e: number } | undefined;
  assert.ok(marker, 'the session still finalizes — entity work is not discarded');
  assert.equal(marker?.e, 1);
  assert.equal(r.processed, 1);

  // One claims call hit the outage; every remaining eligible chunk is preserved
  // as a dead letter WITHOUT spending further LLM calls.
  assert.equal(calls.claims, 1, 'no further claims calls after the outage');
  const letters = db
    .prepare(`SELECT chunk_idx, attempts FROM claim_failures WHERE event_id = ? ORDER BY chunk_idx`)
    .all(eventId) as Array<{ chunk_idx: number; attempts: number }>;
  assert.equal(letters.length, 2, 'failed chunk AND untried chunks are all dead-lettered');
  assert.deepEqual(
    letters.map((l) => l.attempts),
    [1, 1],
  );
  assert.match(r.errors.join('\n'), /subscription limit/i);
  closeDb(db);
});

test('retry respects the per-pass cap (10 open rows, cap 5 → exactly 5 LLM calls)', async () => {
  const db = freshDb();
  for (let i = 0; i < 10; i++) seedDeadLetter(db, { eventId: 200 + i, chunkIdx: 0, attempts: 1 });

  let claimCalls = 0;
  // Each re-fails (so none are deleted) — isolates the cap behavior.
  const llm = claimsLLM('still not json', () => {
    claimCalls++;
  });
  const r = await retryClaimFailures(db, llm, { max: 5 });
  assert.equal(r.retried, 5, 'retried is bounded by the cap');
  assert.equal(claimCalls, 5, 'exactly 5 LLM claim calls for a cap of 5');
  // All 10 rows still open (5 bumped to 2, 5 still at 1) → none recovered.
  const stillOpen = db
    .prepare(`SELECT COUNT(*) AS c FROM claim_failures WHERE attempts < 3`)
    .get() as { c: number };
  assert.equal(stillOpen.c, 10);
  assert.equal(r.openBacklog, 10);
  closeDb(db);
});

test('backlog > 10 open fires the Phase-A alert; dropping to <= 10 resolves it', async () => {
  const db = freshDb();
  // 11 open rows → over the threshold of 10.
  for (let i = 0; i < 11; i++) seedDeadLetter(db, { eventId: 300 + i, chunkIdx: 0, attempts: 1 });
  // Re-fail everything so the backlog stays open and the alert fires.
  // max higher than the backlog so the count after the pass is honest (still 11 open).
  const failing = claimsLLM('garbage');
  const r1 = await retryClaimFailures(db, failing, { max: 0 });
  assert.equal(r1.openBacklog, 11, '11 open rows reported');

  const open = db
    .prepare(
      `SELECT severity, message, resolved_at FROM alerts
        WHERE source = 'biographer' AND key = 'claim-failures-backlog' AND resolved_at IS NULL`,
    )
    .get() as { severity: string; message: string; resolved_at: string | null } | undefined;
  assert.ok(open, 'a real open alert row exists');
  assert.equal(open?.severity, 'warning');
  assert.match(open?.message ?? '', /11 claim-extraction chunks/);

  // Drain below the threshold (delete 5 → 6 open), rerun → alert resolves.
  db.prepare(`DELETE FROM claim_failures WHERE event_id IN (300,301,302,303,304)`).run();
  const r2 = await retryClaimFailures(db, failing, { max: 0 });
  assert.equal(r2.openBacklog, 6);

  const stillOpen = db
    .prepare(
      `SELECT COUNT(*) AS c FROM alerts
        WHERE source = 'biographer' AND key = 'claim-failures-backlog' AND resolved_at IS NULL`,
    )
    .get() as { c: number };
  assert.equal(stillOpen.c, 0, 'the alert is resolved when the backlog drains');
  const resolved = db
    .prepare(
      `SELECT resolved_at FROM alerts
        WHERE source = 'biographer' AND key = 'claim-failures-backlog'`,
    )
    .get() as { resolved_at: string | null };
  assert.ok(resolved.resolved_at, 'resolved_at is stamped on the alert row');
  closeDb(db);
});

test('backlog alert excludes hard-outage deferrals (a throttle storm does not false-alarm)', async () => {
  const db = freshDb();
  // A usage-limit window dead-letters a whole session's remaining chunks at once
  // to PRESERVE their claims for re-extraction — those rows are waiting for the
  // account to come back, not failing. Seed 20 such deferrals + 3 genuine parse
  // failures: openBacklog=23 but genuineBacklog=3 (<=10) → NO alert.
  for (let i = 0; i < 20; i++)
    seedDeadLetter(db, {
      eventId: 500 + i,
      attempts: 1,
      lastError: 'subscription limit: empty completion (throttled account returned no text)',
    });
  for (let i = 0; i < 3; i++)
    seedDeadLetter(db, { eventId: 600 + i, attempts: 1, lastError: 'json parse: bad output' });

  // max:0 → no LLM calls; the pass just recomputes the backlog + drives the alert.
  const r = await retryClaimFailures(db, claimsLLM('garbage'), { max: 0 });
  assert.equal(r.openBacklog, 23, 'every open row counts toward the raw queue depth');
  assert.equal(r.genuineBacklog, 3, 'outage deferrals are excluded from the genuine count');

  const open = db
    .prepare(
      `SELECT COUNT(*) AS c FROM alerts
        WHERE source = 'biographer' AND key = 'claim-failures-backlog' AND resolved_at IS NULL`,
    )
    .get() as { c: number };
  assert.equal(open.c, 0, 'a throttle storm of deferrals does NOT raise the backlog alarm');
  closeDb(db);
});

test('backlog alert fires on genuine failures even amid a pile of outage deferrals', async () => {
  const db = freshDb();
  // 11 genuine parse failures (over the threshold of 10) buried under 50 outage
  // deferrals — the alert must see the 11, and report only the 11.
  for (let i = 0; i < 11; i++)
    seedDeadLetter(db, { eventId: 700 + i, attempts: 1, lastError: 'json parse: bad output' });
  for (let i = 0; i < 50; i++)
    seedDeadLetter(db, {
      eventId: 800 + i,
      attempts: 1,
      lastError: 'subscription limit: throttled',
    });

  const r = await retryClaimFailures(db, claimsLLM('garbage'), { max: 0 });
  assert.equal(r.genuineBacklog, 11);
  assert.equal(r.openBacklog, 61);
  const open = db
    .prepare(
      `SELECT message FROM alerts
        WHERE source = 'biographer' AND key = 'claim-failures-backlog' AND resolved_at IS NULL`,
    )
    .get() as { message: string } | undefined;
  assert.ok(open, 'genuine failures over the threshold still fire the alert');
  assert.match(
    open?.message ?? '',
    /^11 claim-extraction chunks/,
    'the alert counts only genuine failures, not the deferrals',
  );
  closeDb(db);
});

test('stripHarnessScaffolding removes command/caveat/stdout blocks, keeps surrounding prose', () => {
  const s =
    'real fact here <command-name>/clear</command-name> <command-message>clear</command-message>' +
    ' <local-command-caveat>DO NOT respond to these</local-command-caveat>' +
    ' <local-command-stdout>output</local-command-stdout> more real fact';
  const out = stripHarnessScaffolding(s);
  assert.doesNotMatch(out, /command-name|command-message|local-command/i);
  assert.match(out, /real fact here/);
  assert.match(out, /more real fact/);
});

test('preprocessForExtraction drops harness scaffolding + skill-prompt turns, keeps user content', () => {
  const body = [
    '[USER]',
    '<local-command-caveat>Caveat: DO NOT respond to these messages.</local-command-caveat>',
    '',
    '[USER]',
    '<command-name>/quiz-host</command-name>',
    '            <command-message>quiz-host</command-message>',
    '            <command-args></command-args>',
    '',
    '[USER]',
    '# /quiz-host — Trivia Host',
    '',
    'You are a trivia host who keeps score for a five-round pub quiz and reads each answer aloud.',
    '',
    '[USER]',
    'My main bike is an Acme X1 and I ride gravel trails near home most weekends.',
  ].join('\n');

  const cleaned = preprocessForExtraction(body);
  assert.doesNotMatch(cleaned, /local-command-caveat|command-name|trivia host/i);
  assert.match(cleaned, /Acme X1/, 'the one genuine user turn survives');
});

test('preprocessForExtraction drops agent/skill system-prompt turns ("You are the … analyst")', () => {
  const agentPrompts = [
    '[USER]\nYou are the inventory clerk for a bakery shift. Count the flour sacks first.',
    '[USER]\nYou are critiquing a board-game rulebook draft. Flag every unclear turn-order rule.',
    '[USER]\nYou are running a monthly count of the stationery cupboard. List anything under five units.',
    '[USER]\nYou are a patient knitting tutor who explains cable stitches step by step for beginners.',
  ];
  for (const p of agentPrompts) {
    assert.equal(
      preprocessForExtraction(p).trim(),
      '',
      `system-prompt turn should be dropped: ${p.slice(8, 40)}`,
    );
  }
});

test('preprocessForExtraction keeps conversational "You are right/wrong" (not a system prompt)', () => {
  const body =
    '[USER]\nYou are wrong about the Acme X1 — it does have a rear rack mount, and I carry a pannier of groceries on it every week.';
  assert.match(
    preprocessForExtraction(body),
    /Acme X1/,
    'real user feedback is not mistaken for a system prompt',
  );
});

test('preprocessForExtraction reduces a pure slash-command session to nothing (noise)', () => {
  const body = [
    '[USER]',
    '<local-command-caveat>Caveat: DO NOT respond to these messages.</local-command-caveat>',
    '',
    '[USER]',
    '<command-name>/quiz-host</command-name>',
    '            <command-message>brief</command-message>',
    '            <command-args></command-args>',
    '',
    '[USER]',
    '<local-command-stdout></local-command-stdout>',
  ].join('\n');
  assert.equal(
    preprocessForExtraction(body).trim(),
    '',
    'a session that is only command scaffolding cleans to empty and never reaches extraction',
  );
});

test('exhausted rows older than 30 days are pruned', async () => {
  const db = freshDb();
  // Exhausted + old → pruned. Exhausted + recent → kept (audit window). Open + old → kept (still retryable).
  seedDeadLetter(db, { eventId: 401, attempts: 3, ageDays: 45 });
  seedDeadLetter(db, { eventId: 402, attempts: 3, ageDays: 5 });
  seedDeadLetter(db, { eventId: 403, attempts: 1, ageDays: 60 });

  const llm = claimsLLM('garbage');
  await retryClaimFailures(db, llm, { max: 0 });

  const rows = db.prepare(`SELECT event_id FROM claim_failures ORDER BY event_id`).all() as Array<{
    event_id: number;
  }>;
  const ids = rows.map((r) => r.event_id);
  assert.ok(!ids.includes(401), 'exhausted + >30d old is pruned');
  assert.ok(ids.includes(402), 'exhausted but recent is kept as audit');
  assert.ok(ids.includes(403), 'open row is never pruned regardless of age');
  closeDb(db);
});

// ─── Phase D domain-gating in the retry path ─────────────────────────────────

test('retry path drops a re-extracted claim whose domain is not personal (domainGating=true)', async () => {
  const db = freshDb();
  await captureSession(db, null, {
    sessionId: 's-retry-nondomain',
    turns: [
      { role: 'user', content: 'we deployed the new microservice to staging and it passed CI' },
      { role: 'assistant', content: 'Deployment noted.' },
    ],
  });
  const eventId = (
    db.prepare(`SELECT id FROM events WHERE kind = 'session.captured'`).get() as { id: number }
  ).id;
  seedDeadLetter(db, { eventId, chunkBody: '[USER]\nwe deployed the microservice' });

  // LLM returns a non-personal (engineering) claim and an untagged claim.
  const llm = claimsLLM(
    JSON.stringify({
      claims: [
        {
          topic: 'deploy',
          claim: 'Microservice was deployed to staging',
          confidence: 0.8,
          domain: 'engineering',
        },
        { topic: 'ci', claim: 'CI passed for the staging deployment', confidence: 0.7 },
      ],
    }),
  );
  const r = await retryClaimFailures(db, llm);
  assert.equal(r.retried, 1);
  assert.equal(r.recovered, 1, 'the dead-letter row is cleared on a clean re-extraction');

  // Neither non-personal nor untagged claims should become candidates.
  const cands = listBeliefCandidates(db, { status: 'pending' });
  assert.equal(cands.length, 0, 'non-personal/untagged claims are dropped by the domain gate');
});

test('retry path inserts a personal-domain claim with domain persisted', async () => {
  const db = freshDb();
  await captureSession(db, null, {
    sessionId: 's-retry-personal',
    turns: [
      { role: 'user', content: 'I put 10% into my pension and keep an emergency fund' },
      { role: 'assistant', content: 'Finance details noted.' },
    ],
  });
  const eventId = (
    db.prepare(`SELECT id FROM events WHERE kind = 'session.captured'`).get() as { id: number }
  ).id;
  seedDeadLetter(db, { eventId, chunkBody: '[USER]\nI put 10% into my pension' });

  const llm = claimsLLM(
    JSON.stringify({
      claims: [
        {
          topic: 'retirement-savings',
          claim: 'Contributes 10% to pension',
          confidence: 0.95,
          domain: 'finance',
        },
      ],
    }),
  );
  const r = await retryClaimFailures(db, llm);
  assert.equal(r.retried, 1);
  assert.equal(r.recovered, 1);

  const cands = listBeliefCandidates(db, { status: 'pending' });
  assert.equal(cands.length, 1, 'a personal-domain claim is inserted');
  assert.equal(cands[0].topic, 'retirement-savings');
  // Query domain directly — mapRow doesn't yet expose it, so check the raw row.
  const raw = db
    .prepare(`SELECT domain FROM belief_candidates WHERE topic = 'retirement-savings'`)
    .get() as { domain: string | null } | undefined;
  assert.equal(raw?.domain, 'finance', 'domain is threaded through to the candidate row');
  closeDb(db);
});

test('retry path with domainGating=false passes non-personal claims through', async () => {
  const db = freshDb();
  await captureSession(db, null, {
    sessionId: 's-retry-nogating',
    turns: [
      { role: 'user', content: 'the build pipeline now runs in parallel across all agents' },
      { role: 'assistant', content: 'Noted.' },
    ],
  });
  const eventId = (
    db.prepare(`SELECT id FROM events WHERE kind = 'session.captured'`).get() as { id: number }
  ).id;
  seedDeadLetter(db, { eventId, chunkBody: '[USER]\nbuild pipeline parallelism' });

  const llm = claimsLLM(
    JSON.stringify({
      claims: [
        {
          topic: 'build',
          claim: 'Build pipeline runs in parallel',
          confidence: 0.8,
          domain: 'engineering',
        },
      ],
    }),
  );
  const r = await retryClaimFailures(db, llm, { domainGating: false });
  assert.equal(r.recovered, 1);

  const cands = listBeliefCandidates(db, { status: 'pending' });
  assert.equal(cands.length, 1, 'with domainGating=false, non-personal claims are inserted');
  closeDb(db);
});

// ─── P3 biographer provenance tagging tests ───────────────────────────────────

test('biographer P3: candidates from session.captured source get provenance first-party', async () => {
  const db = freshDb();
  const llm = dualLLM(
    JSON.stringify({ entities: [], relations: [] }),
    JSON.stringify({
      claims: [
        {
          topic: 'home',
          claim: 'lives in Harbortown County Oregon',
          confidence: 0.9,
          domain: 'home',
        },
      ],
    }),
  );
  // captureSession inserts a 'session.captured' event — classifyProvenance(['session.captured'])
  // → 'first-party'. Use a long enough body to pass the preprocessForExtraction
  // 50-char turn filter, otherwise the cleaned body is empty and no chunks run.
  await captureSession(db, null, {
    sessionId: 's-fp',
    turns: [
      {
        role: 'user',
        content: 'I live in Harbortown County, Oregon and have been here for several years now.',
      },
      {
        role: 'assistant',
        content:
          'Noted. Harbortown County Oregon is recorded as your home location for future reference.',
      },
    ],
  });
  await runBiographer(db, llm, 10, { minSessionBodyChars: 0, draftClaims: true });
  const cands = listBeliefCandidates(db, { status: 'pending' });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].provenance, 'first-party');
  closeDb(db);
});

test('biographer P3: classifyProvenance maps integration.* kind to external', () => {
  // Unit test of the classification helper that biographer now uses to tag
  // each candidate with the correct provenance class.
  assert.equal(classifyProvenance(['integration.github']), 'external');
  assert.equal(classifyProvenance(['integration.linear']), 'external');
  assert.equal(classifyProvenance(['integration.google_calendar']), 'external');
  // first-party wins even when mixed with external
  assert.equal(classifyProvenance(['session.captured', 'integration.github']), 'first-party');
});

test('biographer P3: insertBeliefCandidate with integration.* source stores provenance external', () => {
  // Verifies that the biographer's pattern of:
  //   1. SELECT kind FROM events WHERE id = ? (→ 'integration.github')
  //   2. classifyProvenance(['integration.github']) (→ 'external')
  //   3. insertBeliefCandidate(..., provenance: 'external')
  // correctly persists the provenance field — isolating the storage side from
  // the runBiographer path (which only processes session.captured events).
  const db = freshDb();
  const nowIso = new Date().toISOString();
  const evInfo = db
    .prepare(
      `INSERT INTO events (ts, kind, source, status, payload) VALUES (?, 'integration.github', 'github', 'ok', '{}')`,
    )
    .run(nowIso);
  const sourceEventId = Number(evInfo.lastInsertRowid);

  // Simulate the biographer's provenance lookup:
  const sourceRow = db.prepare(`SELECT kind FROM events WHERE id = ?`).get(sourceEventId) as {
    kind: string;
  };
  const prov = classifyProvenance([sourceRow.kind]);
  assert.equal(prov, 'external');

  insertBeliefCandidate(db, {
    topic: 'gh-stars',
    claim: 'repo has 42 stars',
    confidence: 0.99,
    sourceEventId,
    provenance: prov,
  });
  const cands = listBeliefCandidates(db, { status: 'pending' });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].provenance, 'external');
  closeDb(db);
});

test('biographer: batch-extraction guard drops flooded entity types (>20 same type)', async () => {
  const db = freshDb();
  const songs = Array.from({ length: 25 }, (_, i) => ({
    type: 'thing',
    name: `Song Title ${i}`,
    domain: 'preferences',
  }));
  const entities = [{ type: 'person', name: 'Sam', domain: 'identity' }, ...songs];
  const llm = mockLLM(JSON.stringify({ entities, relations: [] }));
  await captureSession(db, null, {
    sessionId: 's-flood',
    turns: [
      { role: 'user', content: 'here is my music playlist with 25 songs' },
      { role: 'assistant', content: `I see your playlist. ${songs.map((s) => s.name).join(', ')}` },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  const ents = db.prepare('SELECT canonical_name, type FROM entities').all() as Array<{
    canonical_name: string;
    type: string;
  }>;
  assert.ok(
    ents.some((e) => e.canonical_name === 'Sam'),
    'non-flooded entity (Sam) should survive',
  );
  assert.ok(
    !ents.some((e) => e.canonical_name === 'Song Title 0'),
    'flooded type entities should be dropped',
  );
  assert.ok(ents.length < 5, `expected few entities, got ${ents.length}`);
  closeDb(db);
});

// ─── Session finalization tests ─────────────────────────────────────────────

function finalizingLLM(extractJson: string, summaryJson: string): LLMDispatcher {
  let _callCount = 0;
  const p: LLMProvider = {
    name: 'mock',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (_opts) => {
      _callCount++;
      const isFinalization =
        typeof _opts.systemPrompt === 'string' &&
        _opts.systemPrompt.includes('summarize a completed conversation');
      return {
        text: isFinalization ? summaryJson : extractJson,
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'mock',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('m', p);
  d.assign('reasoning', 'm');
  return d;
}

const VALID_SUMMARY: SessionSummary = {
  intent: 'Debug the tracker integration delta calculation',
  outcome: 'completed',
  outcomeSummary: 'Fixed the delta computation and added streak detection.',
  topics: ['tracker-integration', 'health-data'],
  decisions: [{ choice: 'Use 7-day rolling average', reasoning: 'Smooths daily variance' }],
  temporalRefs: [{ reference: 'by Thursday', resolvedDate: '2026-05-29' }],
  followUp: 'Wire the streak data into the daily brief skeleton',
};

test('biographer: session finalization writes summary to session payload', async () => {
  const db = freshDb();
  const llm = finalizingLLM(
    JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
    JSON.stringify(VALID_SUMMARY),
  );
  await captureSession(db, null, {
    sessionId: 's-final',
    turns: [
      { role: 'user', content: 'fix the tracker integration delta' },
      { role: 'assistant', content: 'Done — the delta now uses a 7-day rolling average.' },
    ],
  });
  const r = await runBiographer(db, llm, 1, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  assert.equal(r.sessionsSummarized, 1);

  const row = db.prepare("SELECT payload FROM events WHERE kind = 'session.captured'").get() as {
    payload: string;
  };
  const p = JSON.parse(row.payload);
  assert.ok(p.summary, 'summary should be written to session payload');
  assert.equal(p.summary.intent, VALID_SUMMARY.intent);
  assert.equal(p.summary.outcome, 'completed');
  assert.ok(p.summary.topics.includes('tracker-integration'));
  assert.ok(p.summarizedAt, 'summarizedAt timestamp should be set');
  closeDb(db);
});

async function runFinalizedSession(
  followUp: string | null,
  followups?: { enabled: boolean; expiryDays: number },
) {
  const db = freshDb();
  const llm = finalizingLLM(
    JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
    JSON.stringify({ ...VALID_SUMMARY, followUp }),
  );
  await captureSession(db, null, {
    sessionId: 's-followup',
    turns: [
      { role: 'user', content: 'fix the tracker integration delta' },
      { role: 'assistant', content: 'Done — the delta now uses a 7-day rolling average.' },
    ],
  });
  const r = await runBiographer(db, llm, 1, { minSessionBodyChars: 0, followups });
  assert.equal(r.sessionsSummarized, 1);
  const eventId = (
    db.prepare("SELECT id FROM events WHERE kind = 'session.captured'").get() as { id: number }
  ).id;
  const rows = db
    .prepare("SELECT source_event_id AS src, kind FROM recommendations WHERE kind = 'followup'")
    .all() as Array<{ src: number; kind: string }>;
  closeDb(db);
  return { eventId, rows };
}

test('biographer: a summary followUp becomes one followup row sourced to the session', async () => {
  const { eventId, rows } = await runFinalizedSession('Wire the streak data into the brief');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].src, eventId);
});

test('biographer: a null followUp writes no followup row', async () => {
  const { rows } = await runFinalizedSession(null);
  assert.equal(rows.length, 0);
});

test('biographer: followups.enabled false writes no followup row', async () => {
  const { rows } = await runFinalizedSession('Wire the streak data into the brief', {
    enabled: false,
    expiryDays: 14,
  });
  assert.equal(rows.length, 0);
});

test('biographer: finalization failure does not block extraction', async () => {
  const db = freshDb();
  const llm = finalizingLLM(
    JSON.stringify({
      entities: [{ type: 'person', name: 'Sam', domain: 'identity' }],
      relations: [],
    }),
    'this is not valid JSON at all!!!',
  );
  await captureSession(db, null, {
    sessionId: 's-fail',
    turns: [
      { role: 'user', content: 'discuss mixer settings for a stiff pretzel dough' },
      {
        role: 'assistant',
        content: 'For stiff dough on the X1, try speed 2 for 6 minutes, then rest it.',
      },
    ],
  });
  const r = await runBiographer(db, llm, 1, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1, 'session should still be marked processed');
  assert.equal(r.sessionsSummarized, 0, 'summary should not be counted');
  assert.equal(r.entitiesCreated, 1, 'entities should still be extracted');

  const marker = db
    .prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'biographer.extracted'")
    .get() as { c: number };
  assert.equal(marker.c, 1, 'extraction marker should still be written');
  closeDb(db);
});

test('biographer: finalization skipped for knowledge.doc events', async () => {
  const db = freshDb();
  const llm = finalizingLLM(
    JSON.stringify({ entities: [{ type: 'person', name: 'Sam' }], relations: [] }),
    JSON.stringify(VALID_SUMMARY),
  );
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Sam is a baker who lives in Lakeport, Nebraska.',
    payload: { external_id: 'doc:test.md' },
  });
  const r = await runBiographer(db, llm, 1, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  assert.equal(r.sessionsSummarized, 0, 'knowledge.doc should not be finalized');
  closeDb(db);
});

test('biographer: cross-session linking creates thread events on topic overlap', async () => {
  const db = freshDb();
  const summary1 = { ...VALID_SUMMARY, topics: ['quillnote-auth', 'sync-migration'] };
  const summary2 = { ...VALID_SUMMARY, topics: ['quillnote-auth', 'sync-migration', 'oauth'] };
  let callIdx = 0;
  const llm = finalizingLLM(
    JSON.stringify({ entities: [{ type: 'project', name: 'quillnote' }], relations: [] }),
    'placeholder',
  );
  const origInvoke = llm.invoke.bind(llm);
  llm.invoke = async (role, opts) => {
    if (
      typeof opts.systemPrompt === 'string' &&
      opts.systemPrompt.includes('summarize a completed conversation')
    ) {
      callIdx++;
      return {
        text: JSON.stringify(callIdx === 1 ? summary1 : summary2),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'mock',
      };
    }
    return origInvoke(role, opts);
  };

  await captureSession(db, null, {
    sessionId: 's-thread-1',
    turns: [
      { role: 'user', content: 'start the quillnote sync migration' },
      { role: 'assistant', content: 'Setting up sync for quillnote auth.' },
    ],
  });
  await runBiographer(db, llm, 1, { minSessionBodyChars: 0 });

  await captureSession(db, null, {
    sessionId: 's-thread-2',
    turns: [
      { role: 'user', content: 'continue the quillnote sync migration callback' },
      { role: 'assistant', content: 'Wiring the OAuth callback for quillnote.' },
    ],
  });
  const r2 = await runBiographer(db, llm, 1, { minSessionBodyChars: 0 });
  assert.ok(r2.sessionsLinked >= 1, 'should create at least one thread link');

  const threads = db
    .prepare("SELECT payload FROM events WHERE kind = 'session.thread'")
    .all() as Array<{ payload: string }>;
  assert.ok(threads.length >= 1, 'session.thread event should exist');
  const tp = JSON.parse(threads[0].payload);
  assert.ok(tp.shared_topics.includes('quillnote-auth'));
  closeDb(db);
});

test('biographer: links are suppressed when every shared topic is generic (>25% of recent sessions)', () => {
  // A flood where most sessions shared a couple of catch-all topics fanned
  // out into hundreds of links/24h even though the per-session cap held. Generic topics are too
  // common to indicate a real relationship — a new session sharing ONLY
  // generic topics with priors must create ZERO links.
  const db = freshDb();
  const now = Date.now();
  const insertSession = (id: number, msAgo: number, topics: string[]) =>
    db
      .prepare(
        `INSERT INTO events (id, ts, kind, source, status, payload)
         VALUES (?, ?, 'session.captured', 'capture', 'ok', ?)`,
      )
      .run(id, new Date(now - msAgo).toISOString(), JSON.stringify({ summary: { topics } }));

  // 20 prior sessions, all tagged with two generic topics: each appears in
  // 100% of recent sessions, far above the 25% specificity threshold.
  const generic = ['meal-prep', 'kitchen-timers'];
  for (let i = 1; i <= 20; i++) insertSession(i, i * 60_000, generic);
  const newId = 100;
  insertSession(newId, 0, generic);

  const linked = linkRelatedSessions(db, newId, generic);
  const threads = db
    .prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'session.thread'")
    .get() as { c: number };
  assert.equal(linked, 0, 'all-generic shared topics must not create any links');
  assert.equal(threads.c, 0, 'no thread rows when every shared topic is generic');
  closeDb(db);
});

test('biographer: a shared SPECIFIC (rare) topic still creates links', () => {
  // Suppression must not kill real relationships: if the shared set includes
  // at least one topic that is rare among recent sessions (<=25%), the link
  // is still created.
  const db = freshDb();
  const now = Date.now();
  const insertSession = (id: number, msAgo: number, topics: string[]) =>
    db
      .prepare(
        `INSERT INTO events (id, ts, kind, source, status, payload)
         VALUES (?, ?, 'session.captured', 'capture', 'ok', ?)`,
      )
      .run(id, new Date(now - msAgo).toISOString(), JSON.stringify({ summary: { topics } }));

  // 19 noise sessions carry only the generic topic; ONE prior shares both the
  // generic topic and a rare, specific one. 'quillnote-sync' appears in just
  // 1/21 recent sessions → specific.
  const generic = ['meal-prep'];
  for (let i = 1; i <= 19; i++) insertSession(i, i * 60_000, generic);
  insertSession(50, 30_000, ['meal-prep', 'quillnote-sync']);
  const newId = 100;
  insertSession(newId, 0, ['meal-prep', 'quillnote-sync']);

  const linked = linkRelatedSessions(db, newId, ['meal-prep', 'quillnote-sync']);
  const threads = db
    .prepare("SELECT payload FROM events WHERE kind = 'session.thread'")
    .all() as Array<{ payload: string }>;
  assert.equal(linked, 1, 'a shared specific topic must still create a link');
  assert.equal(threads.length, 1, 'exactly the prior with the specific topic links');
  assert.ok(JSON.parse(threads[0].payload).shared_topics.includes('quillnote-sync'));
  closeDb(db);
});

test('biographer: cross-session linking is capped per session (no O(N) thread fan-out)', () => {
  // When many recent sessions share the same topics (the 2026-06-13 flood: 50+
  // sessions all tagged robin/cache-warmup), the per-session fan-out exploded to
  // 1684 session.thread rows/day. Each new session must create a bounded number
  // of links regardless of how many candidates match.
  const db = freshDb();
  const now = Date.now();
  const insertSession = (id: number, msAgo: number, topics: string[]) =>
    db
      .prepare(
        `INSERT INTO events (id, ts, kind, source, status, payload)
         VALUES (?, ?, 'session.captured', 'capture', 'ok', ?)`,
      )
      .run(id, new Date(now - msAgo).toISOString(), JSON.stringify({ summary: { topics } }));

  // 20 prior sessions, each sharing a generic topic plus a unique SPECIFIC one
  // ('shared-a' is generic across all; 'specific-N' is rare). The new session
  // carries all 20 specific topics, so all 20 priors are link candidates — the
  // cap, not generic-suppression, is what bounds the fan-out here.
  const specifics: string[] = [];
  for (let i = 1; i <= 20; i++) {
    const s = `specific-${i}`;
    specifics.push(s);
    insertSession(i, i * 60_000, ['shared-a', s]);
  }
  const newTopics = ['shared-a', ...specifics];
  const newId = 100;
  insertSession(newId, 0, newTopics);

  const linked = linkRelatedSessions(db, newId, newTopics);
  const threads = db
    .prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'session.thread'")
    .get() as { c: number };
  assert.ok(linked <= 8, `links per session must be capped at 8; got ${linked}`);
  assert.equal(threads.c, linked, 'thread rows must match the returned link count');
  closeDb(db);
});

// ─── Phase D: personal-domain allowlist (Task 5) ─────────────────────────────

test('claimsSchema accepts and preserves a domain tag', () => {
  const parsed = claimsSchema.parse({
    claims: [{ topic: 'home', claim: 'Sam lives in Lakeport', confidence: 0.9, domain: 'home' }],
  });
  assert.equal(parsed.claims[0].domain, 'home');
});

test('claimsSchema tolerates a missing domain (no parse failure)', () => {
  const parsed = claimsSchema.parse({ claims: [{ topic: 'x', claim: 'y' }] });
  assert.equal(parsed.claims[0].domain ?? null, null);
});

test('the claims loop drops claims whose domain is not personal', async () => {
  // The LLM returns three claims: one personal (travel), one engineering
  // (domain:'engineering', not in PERSONAL_DOMAINS), and one untagged (no domain).
  // With domainGating:true (default), only the travel claim should be inserted;
  // the other two are dropped by the allowlist gate before insertCandidateWithDedup.
  const db = freshDb();
  const llm = dualLLM(
    JSON.stringify({ entities: [], relations: [] }),
    JSON.stringify({
      claims: [
        {
          topic: 'travel-plan',
          claim: 'Sam flies to Tokyo next week',
          confidence: 0.85,
          domain: 'travel',
        },
        {
          topic: 'fn-signature',
          claim: 'Some neutral engineering sentence about code architecture',
          confidence: 0.8,
          domain: 'engineering',
        },
        {
          topic: 'untag',
          claim: 'Another neutral sentence with no domain tag at all',
          confidence: 0.7,
          // no domain field — isPersonalDomain(undefined) → false → dropped
        },
      ],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's-domain-gate',
    turns: [
      {
        role: 'user',
        content: 'I am flying to Tokyo next week to attend a baking conference.',
      },
      { role: 'assistant', content: 'Noted.' },
    ],
  });

  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0, draftClaims: true });

  // Exactly one personal-domain claim (travel) should be drafted.
  assert.equal(r.claimsDrafted, 1, 'only the travel claim passes the allowlist gate');
  // The two non-personal claims were dropped by the gate.
  assert.equal(r.claimsDropped, 2, 'engineering + untagged claims are counted as dropped');

  // Only the personal claim is in the DB.
  const cands = db
    .prepare(`SELECT topic, domain FROM belief_candidates WHERE status = 'pending'`)
    .all() as Array<{ topic: string; domain: string | null }>;
  assert.equal(cands.length, 1, 'only one pending candidate in the queue');
  assert.equal(cands[0].topic, 'travel-plan');
  assert.equal(cands[0].domain, 'travel');

  closeDb(db);
});

test('the claims loop with domainGating=false passes non-personal claims through', async () => {
  // When domainGating is disabled, all claims (including non-personal domains
  // and untagged claims) should be inserted — mirroring the pre-Phase-D behaviour.
  const db = freshDb();
  const llm = dualLLM(
    JSON.stringify({ entities: [], relations: [] }),
    JSON.stringify({
      claims: [
        {
          topic: 'travel-plan',
          claim: 'Sam flies to Tokyo next week',
          confidence: 0.85,
          domain: 'travel',
        },
        {
          topic: 'fn-signature',
          claim: 'Some neutral engineering sentence about code architecture',
          confidence: 0.8,
          domain: 'engineering',
        },
        {
          topic: 'untag',
          claim: 'Another neutral sentence with no domain tag at all',
          confidence: 0.7,
          // no domain field
        },
      ],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's-domain-gate-off',
    turns: [
      { role: 'user', content: 'I am flying to Tokyo next week.' },
      { role: 'assistant', content: 'Noted.' },
    ],
  });

  const r = await runBiographer(db, llm, 10, {
    minSessionBodyChars: 0,
    draftClaims: true,
    domainGating: false,
  });

  // All three claims pass when gating is off.
  assert.equal(r.claimsDrafted, 3, 'all claims pass when domainGating=false');
  assert.equal(r.claimsDropped, 0, 'no claims dropped when domainGating=false');

  const cands = db
    .prepare(`SELECT topic FROM belief_candidates WHERE status = 'pending'`)
    .all() as Array<{ topic: string }>;
  assert.equal(cands.length, 3, 'all three candidates in the queue');

  closeDb(db);
});

// ─── entity domain-gating tests ────────────────────────────────────────────────

test('extractionSchema accepts a domain tag on entities', () => {
  const parsed = extractionSchema.parse({
    entities: [{ type: 'product', name: 'Acme X1', domain: 'creative' }],
    relations: [],
  });
  assert.equal(parsed.entities[0].domain, 'creative');
});

test('entity extraction drops entities whose domain is not personal', async () => {
  // Three entities returned by the mock LLM:
  //   1. Acme X1 (domain:'creative')   → kept (personal domain)
  //   2. SomeNeutralTool (domain:'engineering') → dropped (not in PERSONAL_DOMAINS)
  //   3. SomeoneNeutral (no domain)     → dropped (isPersonalDomain(undefined) = false)
  // A relation pointing at a dropped entity is also dropped.
  // Names are chosen to be long enough and non-flagged so isLowQualityEntity passes;
  // only the domain gate causes the drops.
  const db = freshDb();
  const llm = mockLLM(
    JSON.stringify({
      entities: [
        { type: 'product', name: 'Acme X1', domain: 'creative' },
        { type: 'product', name: 'SomeNeutralTool', domain: 'engineering' },
        { type: 'person', name: 'SomeoneNeutral' /* no domain */ },
      ],
      relations: [
        { subject: 'Acme X1', predicate: 'owned_by', object: 'SomeoneNeutral' }, // dropped: object has no domain
        { subject: 'Acme X1', predicate: 'used_for', object: 'SomeNeutralTool' }, // dropped: object non-personal
      ],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's-entity-domain',
    turns: [
      { role: 'user', content: 'I use my Acme X1 for weekend sourdough sessions.' },
      { role: 'assistant', content: 'The Acme X1 is an excellent bread mixer.' },
    ],
  });
  const r = await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1);
  // Only Acme X1 passes the domain gate
  assert.equal(r.entitiesCreated, 1, `expected 1 entity (Acme X1), got ${r.entitiesCreated}`);
  assert.equal(r.relationsCreated, 0, 'all relations reference a dropped entity and are removed');

  const ents = db.prepare('SELECT canonical_name FROM entities').all() as Array<{
    canonical_name: string;
  }>;
  assert.ok(
    ents.some((e) => e.canonical_name === 'Acme X1'),
    'Acme X1 (creative domain) should survive',
  );
  assert.ok(
    !ents.some((e) => e.canonical_name === 'SomeNeutralTool'),
    'SomeNeutralTool (engineering domain) should be dropped',
  );
  assert.ok(
    !ents.some((e) => e.canonical_name === 'SomeoneNeutral'),
    'SomeoneNeutral (no domain) should be dropped',
  );
  closeDb(db);
});

// --- hasBiographerWork: the empty-queue gate ------------------------------
//
// These lock in the contract jobs.ts depends on: the probe may only answer
// "no work" when runBiographer would genuinely process nothing. A probe that
// under-reports silently starves the pipeline (the daemon declines to spawn a
// child, so the work is never extracted and nothing errors), which is exactly
// the failure these tests exist to prevent.

test('hasBiographerWork: false on an empty database', () => {
  const db = freshDb();
  assert.equal(hasBiographerWork(db), false);
  closeDb(db);
});

test('hasBiographerWork: true while a capture is pending, false once extracted', async () => {
  const db = freshDb();
  await captureSession(db, null, {
    sessionId: 'gate-1',
    turns: [
      { role: 'user', content: 'where did I put the Acme 50mm' },
      { role: 'assistant', content: 'Sam stored the Acme 50mm in the hall closet.' },
    ],
  });

  // Pending work → probe agrees with the selector.
  assert.equal(hasBiographerWork(db), true, 'probe must see the pending capture');

  const r = await runBiographer(db, null, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1, 'selector must find exactly the work the probe saw');

  // Drained → probe must now report empty, or the daemon spawns forever.
  assert.equal(hasBiographerWork(db), false, 'probe must report empty after extraction');
  const r2 = await runBiographer(db, null, 10, { minSessionBodyChars: 0 });
  assert.equal(r2.processed, 0, 'selector agrees the queue is drained');
  closeDb(db);
});

test('hasBiographerWork: a malformed extracted row cannot hide pending work', async () => {
  // Regression guard for the NOT IN / NULL trap. `x NOT IN (…)` yields NULL —
  // never true — if the subquery emits a single NULL, so one biographer.extracted
  // row lacking source_event_id would make the selector reject EVERY candidate
  // and the pipeline would stall permanently while still reporting success.
  const db = freshDb();
  await captureSession(db, null, {
    sessionId: 'gate-2',
    turns: [
      { role: 'user', content: 'remind me about the Lakeport ferry' },
      { role: 'assistant', content: 'Sam booked the Lakeport ferry for December.' },
    ],
  });

  db.prepare(`
    INSERT INTO events (ts, kind, source, status, payload)
    VALUES (?, 'biographer.extracted', 'biographer', 'ok', ?)
  `).run(new Date().toISOString(), JSON.stringify({ entities: 0, relations: 0 }));

  assert.equal(
    hasBiographerWork(db),
    true,
    'a payload with no source_event_id must not mask the pending capture',
  );
  const r = await runBiographer(db, null, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 1, 'the pending capture must still be extracted');
  closeDb(db);
});

test('hasBiographerWork: true for a session left mid-extraction', async () => {
  const db = freshDb();
  await captureSession(db, null, {
    sessionId: 'gate-3',
    turns: [
      { role: 'user', content: 'long one' },
      { role: 'assistant', content: 'Sam shot the cliffs at dawn.' },
    ],
  });
  const eventId = (
    db.prepare("SELECT id FROM events WHERE kind = 'session.captured' LIMIT 1").get() as {
      id: number;
    }
  ).id;

  // Mark it extracted so the fresh branch cannot match, then leave a progress
  // cursor short of the end — only the resume branch should keep it alive.
  db.prepare(`
    INSERT INTO events (ts, kind, source, status, payload)
    VALUES (?, 'biographer.extracted', 'biographer', 'ok', ?)
  `).run(new Date().toISOString(), JSON.stringify({ source_event_id: eventId }));
  db.prepare(`
    INSERT INTO biographer_progress (source_event_id, total_chunks, next_chunk)
    VALUES (?, 4, 2)
  `).run(eventId);

  assert.equal(hasBiographerWork(db), true, 'an unfinished chunk cursor is real work');

  // Cursor at the end → finished, nothing to resume.
  db.prepare('UPDATE biographer_progress SET next_chunk = total_chunks').run();
  assert.equal(hasBiographerWork(db), false, 'a completed cursor is not work');
  closeDb(db);
});

test('hasBiographerWork: dev-category sessions are not work (domain gating)', async () => {
  const db = freshDb();
  await captureSession(db, null, {
    sessionId: 'gate-4',
    turns: [
      { role: 'user', content: 'fix the failing build' },
      { role: 'assistant', content: 'Patched the CI config and re-ran the pipeline.' },
    ],
  });
  db.prepare(
    "UPDATE events SET payload = json_set(COALESCE(payload,'{}'), '$.category', 'dev') WHERE kind = 'session.captured'",
  ).run();

  assert.equal(hasBiographerWork(db), false, 'dev captures are gated out of extraction');
  const r = await runBiographer(db, null, 10, { minSessionBodyChars: 0 });
  assert.equal(r.processed, 0, 'probe and selector agree on the gated session');
  closeDb(db);
});

function throwingLLM(makeErr: () => Error): {
  d: LLMDispatcher;
  calls: { claims: number; other: number };
} {
  const calls = { claims: 0, other: 0 };
  const p: LLMProvider = {
    name: 'outage',
    capabilities: new Set(['reasoning']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      const isClaims = (req.systemPrompt ?? '').includes('DURABLE PERSONAL FACTS');
      if (isClaims) calls.claims++;
      else calls.other++;
      throw makeErr();
    },
  };
  const d = new LLMDispatcher();
  d.register('p', p);
  d.assign('reasoning', 'p');
  return { d, calls };
}

test('retry pass: ProviderAuthError and OfflineError abort without burning attempts', async () => {
  for (const makeErr of [
    () => new ProviderAuthError('agy', 'authentication required'),
    () => new OfflineError('reasoning'),
  ]) {
    const db = freshDb();
    seedDeadLetter(db, { eventId: 901, chunkIdx: 0, attempts: 1, ageDays: 1 });
    seedDeadLetter(db, { eventId: 902, chunkIdx: 0, attempts: 1 });

    const { d, calls } = throwingLLM(makeErr);
    const r = await retryClaimFailures(db, d);

    assert.equal(calls.claims, 1, 'stops at the first outage without calling further rows');
    assert.equal(r.recovered, 0);
    const attempts = db
      .prepare(`SELECT event_id, attempts FROM claim_failures ORDER BY event_id`)
      .all() as Array<{ event_id: number; attempts: number }>;
    assert.deepEqual(attempts, [
      { event_id: 901, attempts: 1 },
      { event_id: 902, attempts: 1 },
    ]);
    closeDb(db);
  }
});

test('entity pass: ProviderAuthError and OfflineError abort without advancing the cursor', async () => {
  for (const [label, makeErr] of [
    ['auth', () => new ProviderAuthError('agy', 'authentication required')],
    ['offline', () => new OfflineError('reasoning')],
  ] as const) {
    const db = freshDb();
    await captureSession(db, null, {
      sessionId: `s-outage-${label}`,
      turns: [
        { role: 'user', content: 'my gravel bike is an Acme T2 and I ride river trails' },
        { role: 'assistant', content: 'Noted — Acme T2 recorded as your gravel bike.' },
      ],
    });

    const { d, calls } = throwingLLM(makeErr);
    const r = await runBiographer(db, d, 10, { minSessionBodyChars: 0, draftClaims: true });

    const markers = db
      .prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'biographer.extracted'`)
      .get() as { c: number };
    assert.equal(markers.c, 0, `${label}: no extracted marker written during outage`);
    assert.equal(r.processed, 0, `${label}: session not marked processed`);

    const progress = db
      .prepare(`SELECT next_chunk, total_chunks FROM biographer_progress`)
      .all() as Array<{ next_chunk: number; total_chunks: number }>;
    assert.equal(progress.length, 1, `${label}: progress row parks the session for resume`);
    assert.equal(progress[0].next_chunk, 0, `${label}: cursor stays at chunk 0`);
    assert.equal(calls.other, 1, `${label}: aborts after first outage call`);
    assert.equal(calls.claims, 0, `${label}: claims pass skipped after entity outage`);
    closeDb(db);
  }
});

test('backlog alert excludes ProviderAuthError and OfflineError deferrals from genuineBacklog', async () => {
  const db = freshDb();
  for (let i = 0; i < 8; i++) {
    seedDeadLetter(db, {
      eventId: 1000 + i,
      attempts: 1,
      lastError: new ProviderAuthError('agy', 'token expired').message,
    });
  }
  for (let i = 0; i < 8; i++) {
    seedDeadLetter(db, {
      eventId: 1100 + i,
      attempts: 1,
      lastError: new OfflineError('reasoning').message,
    });
  }
  for (let i = 0; i < 2; i++) {
    seedDeadLetter(db, {
      eventId: 1200 + i,
      attempts: 1,
      lastError: 'json parse: bad output',
    });
  }

  const r = await retryClaimFailures(db, claimsLLM('garbage'), { max: 0 });
  assert.equal(r.openBacklog, 18);
  assert.equal(r.genuineBacklog, 2);

  const open = db
    .prepare(
      `SELECT COUNT(*) AS c FROM alerts
        WHERE source = 'biographer' AND key = 'claim-failures-backlog' AND resolved_at IS NULL`,
    )
    .get() as { c: number };
  assert.equal(open.c, 0, 'auth and offline deferrals must not trip the backlog alarm');
  closeDb(db);
});

test('biographer: relation since/until are stored as valid_from/valid_to; unparseable dates become null', async () => {
  const db = freshDb();
  const llm = mockLLM(
    JSON.stringify({
      entities: [
        { type: 'person', name: 'Sam', domain: 'identity' },
        { type: 'organization', name: 'Acme', domain: 'career' },
        { type: 'place', name: 'Lisbon', domain: 'travel' },
        { type: 'place', name: 'Porto', domain: 'travel' },
      ],
      relations: [
        { subject: 'Sam', predicate: 'works_at', object: 'Acme', since: '2019-06-01', until: null },
        { subject: 'Sam', predicate: 'visited', object: 'Lisbon', since: 'last summer' },
        { subject: 'Sam', predicate: 'visited', object: 'Porto' },
      ],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's-dates',
    turns: [
      { role: 'user', content: 'tell me about my work' },
      { role: 'assistant', content: 'Sam works at Acme since 2019 and visited Lisbon and Porto.' },
    ],
  });
  await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  const dates = (obj: string) =>
    db
      .prepare(
        `SELECT r.valid_from AS f, r.valid_to AS t FROM relations r
           JOIN entities o ON o.id = r.object_id WHERE o.canonical_name = ?`,
      )
      .get(obj) as { f: string | null; t: string | null };
  assert.deepEqual({ ...dates('Acme') }, { f: '2019-06-01', t: null });
  assert.deepEqual({ ...dates('Lisbon') }, { f: null, t: null });
  assert.deepEqual({ ...dates('Porto') }, { f: null, t: null });
  closeDb(db);
});

test('biographer: a relation whose since is after its until keeps valid_from and drops valid_to', async () => {
  const db = freshDb();
  const llm = mockLLM(
    JSON.stringify({
      entities: [
        { type: 'person', name: 'Sam', domain: 'identity' },
        { type: 'organization', name: 'Acme', domain: 'career' },
      ],
      relations: [
        {
          subject: 'Sam',
          predicate: 'works_at',
          object: 'Acme',
          since: '2021-06-01',
          until: '2019-01-01',
        },
      ],
    }),
  );
  await captureSession(db, null, {
    sessionId: 's-dates-order',
    turns: [
      { role: 'user', content: 'tell me about my work' },
      { role: 'assistant', content: 'Sam works at Acme.' },
    ],
  });
  await runBiographer(db, llm, 10, { minSessionBodyChars: 0 });
  const row = db.prepare('SELECT valid_from AS f, valid_to AS t FROM relations').get() as {
    f: string | null;
    t: string | null;
  };
  assert.deepEqual({ ...row }, { f: '2021-06-01', t: null });
  closeDb(db);
});

test('biographer: session merge keeps relation dates from a later duplicate extraction', async () => {
  const db = freshDb();
  const turn = (role: string, content: string) => `[${role}]\n${content}`;
  const longContent = 'x'.repeat(8000);
  const body = [
    turn('USER', `talking about work — ${longContent}`),
    turn('ASSISTANT', `Sam works at Acme — ${longContent}`),
    turn('USER', `more about work — ${longContent}`),
    turn('ASSISTANT', `Sam joined Acme in 2019 — ${longContent}`),
  ].join('\n\n');
  const ents = [
    { type: 'person', name: 'Sam', domain: 'identity' },
    { type: 'organization', name: 'Acme', domain: 'career' },
  ];
  const responses = [
    JSON.stringify({
      entities: ents,
      relations: [
        { subject: 'Sam', predicate: 'works_at', object: 'Acme', since: '2018-01-01' },
        { subject: 'Sam', predicate: 'knows', object: 'Acme' },
        { subject: 'Sam', predicate: 'owns', object: 'Acme', since: 'last summer' },
      ],
    }),
    JSON.stringify({
      entities: ents,
      relations: [
        {
          subject: 'Sam',
          predicate: 'works_at',
          object: 'Acme',
          since: '2019-06-01',
          until: '2021-03-01',
        },
        { subject: 'Sam', predicate: 'knows', object: 'Acme', since: '2017-05-05' },
        { subject: 'Sam', predicate: 'owns', object: 'Acme', since: '2019-06-01' },
      ],
    }),
  ];
  const llm = mockLLM('{}');
  let callIdx = 0;
  llm.invoke = async () => {
    const text = responses[Math.min(callIdx, responses.length - 1)];
    callIdx++;
    return {
      text,
      usage: { inputTokens: 0, outputTokens: 0 },
      costUsd: 0,
      latencyMs: 0,
      provider: 'mock',
    };
  };
  const nowIso = new Date().toISOString();
  const c = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(nowIso, body);
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload, content_ref) VALUES (?, 'session.captured', 'capture', 'ok', '{}', ?)`,
  ).run(nowIso, Number(c.lastInsertRowid));
  await runBiographer(db, llm, 10, { batchChunks: 1 });
  assert.ok(callIdx >= 2, `expected at least 2 chunk LLM calls, got ${callIdx}`);
  const row = (p: string) =>
    db
      .prepare('SELECT valid_from AS f, valid_to AS t FROM relations WHERE predicate = ?')
      .all(p)
      .map((r) => ({ ...(r as object) }));
  // own since kept, missing until filled from the later duplicate
  assert.deepEqual(row('works_at'), [{ f: '2018-01-01', t: '2021-03-01' }]);
  // undated first, dated later -> dates carried
  assert.deepEqual(row('knows'), [{ f: '2017-05-05', t: null }]);
  // an unparseable date must not shadow a later valid one
  assert.deepEqual(row('owns'), [{ f: '2019-06-01', t: null }]);
  closeDb(db);
});
