import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setOperatorProfileForTests } from '../../lib/operator-profile.ts';
import { LLMDispatcher } from '../llm/dispatcher.ts';
import type { LLMProvider } from '../llm/types.ts';
import { believe } from './belief.ts';
import { closeDb, openDb } from './db.ts';
import { ingest } from './ingest.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import {
  CURATED_RECALL_KINDS,
  filterStaleBeliefHits,
  fuseRRF,
  isExactCuratedKinds,
  type RecallHit,
  type RecallLogEntry,
  recall,
  tierForKinds,
  topScoreOf,
} from './recall.ts';
import {
  ARCHIVE_TIER,
  CURATED_TIER,
  contentTier,
  knnLocal,
  LOCAL_VEC_DIMS,
  LOCAL_VEC_SCALES,
  writeLocalVec,
} from './vec-local.ts';
import { quantizeToInt8Json } from './vec-quantize.ts';

// Fixtures name the operator "Sam"; pin the profile so the name-aware topic and
// claim filters see it instead of whatever user-data/config/operator.yaml holds.
setOperatorProfileForTests({
  name: 'Sam',
  context: null,
  aliases: [],
  privateTerms: [],
  home: null,
});

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-recall-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function mockLLM(vec: number[]): LLMDispatcher {
  const provider: LLMProvider = {
    name: 'mock',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('nope');
    },
    embed: async () => [vec],
  };
  const d = new LLMDispatcher();
  d.register('e', provider);
  d.assign('embed', 'e');
  return d;
}

test('recall: lex mode returns FTS hits', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'sam loves photography in Lisbon' });
  ingest(db, null, { kind: 't', source: 's', content: 'the weather today is sunny' });

  const hits = await recall(db, null, 'Lisbon', { mode: 'lex' });
  assert.equal(hits.length, 1);
  assert.match(hits[0].body, /Lisbon/);
  closeDb(db);
});

test('recall: lex returns empty when no matches', async () => {
  const db = freshDb();
  const hits = await recall(db, null, 'nonexistent', { mode: 'lex' });
  assert.equal(hits.length, 0);
  closeDb(db);
});

test('recall: logs every query to recall_log with result count', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'sam loves photography in Lisbon' });

  await recall(db, null, 'Lisbon', { mode: 'lex' });
  // Hyphen would crash a naive FTS5 query (treated as NOT operator) — the sanitizer
  // strips it. Combined with the never-seen word, this asserts both "logs even when
  // no hits" and "doesn't crash on natural-language punctuation."
  await recall(db, null, 'nonexistent-thing-xyz', { mode: 'lex' });

  const rows = db
    .prepare(`SELECT query_hash, result_count, outcome FROM recall_log ORDER BY id`)
    .all() as Array<{ query_hash: string; result_count: number; outcome: string }>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].result_count, 1);
  assert.equal(rows[0].outcome, 'answered'); // ≥1 hit → answered, set at log time
  assert.equal(rows[1].result_count, 0);
  assert.equal(rows[1].outcome, 'miss'); // 0 hits → miss, no longer stuck 'pending'
  // Distinct hashes for distinct queries
  assert.notEqual(rows[0].query_hash, rows[1].query_hash);
  closeDb(db);
});

test('recall: stores top_score, session_id, and surfaced content ids', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'sam loves photography in Lisbon' });
  const hits = await recall(db, null, 'Lisbon', { mode: 'lex', sessionId: 'sess-42' });
  assert.equal(hits.length, 1);
  const row = db
    .prepare(
      `SELECT outcome, top_score, session_id, injected_content_ids FROM recall_log ORDER BY id DESC LIMIT 1`,
    )
    .get() as {
    outcome: string;
    top_score: number | null;
    session_id: string | null;
    injected_content_ids: string | null;
  };
  assert.equal(row.outcome, 'answered');
  assert.equal(typeof row.top_score, 'number');
  assert.equal(row.session_id, 'sess-42');
  const ids = JSON.parse(row.injected_content_ids ?? '[]') as number[];
  assert.deepEqual(ids, [hits[0].contentId]);
  closeDb(db);
});

test('recall: a miss stores no top_score and an empty content-id set', async () => {
  const db = freshDb();
  await recall(db, null, 'nothing-here-zzz', { mode: 'lex', sessionId: 'sess-7' });
  const row = db
    .prepare(
      `SELECT outcome, top_score, session_id, injected_content_ids FROM recall_log ORDER BY id DESC LIMIT 1`,
    )
    .get() as {
    outcome: string;
    top_score: number | null;
    session_id: string | null;
    injected_content_ids: string | null;
  };
  assert.equal(row.outcome, 'miss');
  assert.equal(row.top_score, null);
  assert.equal(row.session_id, 'sess-7');
  assert.deepEqual(JSON.parse(row.injected_content_ids ?? '[]'), []);
  closeDb(db);
});

test('recall: repeat queries share the same query_hash so aggregation is meaningful', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'a body about Lisbon' });
  await recall(db, null, 'Lisbon', { mode: 'lex' });
  await recall(db, null, 'Lisbon', { mode: 'lex' });
  const rows = db.prepare(`SELECT query_hash FROM recall_log`).all() as Array<{
    query_hash: string;
  }>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].query_hash, rows[1].query_hash);
  closeDb(db);
});

test('recall: belief.update hit carries confidence, provenance, ageDays; non-belief hit does not', async () => {
  const db = freshDb();
  // Seed a belief.update event
  believe(db, null, {
    topic: 'test.role',
    claim: 'Software Engineer',
    confidence: 0.9,
    provenance: 'first-party',
    date: '2026-05-23',
  });
  // Seed a non-belief event
  ingest(db, null, { kind: 'memory.remember', source: 's', content: 'Software Engineer at Acme' });

  const hits = await recall(db, null, 'Software Engineer', { mode: 'lex' });
  // At least one hit
  assert.ok(hits.length >= 1);

  const beliefHit = hits.find((h) => h.kind === 'belief.update');
  assert.ok(beliefHit, 'should have a belief.update hit');
  assert.ok(typeof beliefHit.ageDays === 'number' && beliefHit.ageDays >= 0);
  assert.equal(typeof beliefHit.confidence, 'number');
  assert.equal(beliefHit.provenance, 'first-party');

  const nonBeliefHit = hits.find((h) => h.kind !== 'belief.update');
  assert.ok(nonBeliefHit, 'should have a non-belief hit');
  assert.equal(typeof nonBeliefHit.ageDays, 'number');
  assert.equal(nonBeliefHit.confidence, undefined);
  assert.equal(nonBeliefHit.provenance, undefined);

  closeDb(db);
});

test('recall: enrichment is best-effort — non-belief hits carry kind + ageDays only', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 'session.captured', source: 's', content: 'favorite color is blue' });

  const hits = await recall(db, null, 'favorite color', { mode: 'lex' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'session.captured');
  assert.equal(typeof hits[0].ageDays, 'number');
  assert.equal(hits[0].confidence, undefined);
  assert.equal(hits[0].provenance, undefined);

  closeDb(db);
});

test('recall: vec mode finds the row whose embedding the dispatcher returned', async () => {
  // ingest no longer embeds inline (deferred to the embedder job), so this test
  // writes the vector directly into events_content + events_vec to set up the recall
  // surface, then verifies vec recall works against the seeded data.
  const db = freshDb();
  const targetVec = new Array(3072).fill(0.0);
  targetVec[0] = 1.0;
  const llm = mockLLM(targetVec);
  const r = ingest(db, llm, {
    kind: 't',
    source: 's',
    content: 'sam loves photography in Lisbon',
  });
  assert.ok(r.contentId);
  // events_vec is int8 (migration 023); store a sentinel in events_content + the int8 vector.
  db.prepare('UPDATE events_content SET embedding = ? WHERE id = ?').run(
    Buffer.from([1]),
    r.contentId,
  );
  // vec0 requires BigInt rowid + tier bindings (rejects JS Number with "only integers allowed").
  db.prepare('INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))').run(
    BigInt(r.contentId),
    contentTier(db, r.contentId),
    quantizeToInt8Json(targetVec),
  );

  const hits = await recall(db, llm, 'unrelated query', { mode: 'vec' });
  assert.equal(hits.length, 1);
  assert.match(hits[0].body, /Lisbon/);
  closeDb(db);
});

test('fuseRRF: an item ranked in both lists outranks items in only one', () => {
  const mk = (contentId: number): RecallHit => ({
    eventId: contentId,
    contentId,
    body: `body-${contentId}`,
    score: 0,
    source: 'lex',
  });
  // lex order: [1, 2]; vec order: [2, 3]. Item 2 appears (well-ranked) in BOTH lists,
  // so RRF lifts it above item 1 (lex-only #1) and item 3 (vec-only #2).
  const out = fuseRRF(
    [
      [mk(1), mk(2)],
      [mk(2), mk(3)],
    ],
    10,
  );
  assert.deepEqual(
    out.map((h) => h.contentId),
    [2, 1, 3],
  );
});

test('fuseRRF: respects the limit', () => {
  const mk = (contentId: number): RecallHit => ({
    eventId: contentId,
    contentId,
    body: `b${contentId}`,
    score: 0,
    source: 'vec',
  });
  const out = fuseRRF([[mk(1), mk(2), mk(3), mk(4)]], 2);
  assert.equal(out.length, 2);
  assert.deepEqual(
    out.map((h) => h.contentId),
    [1, 2],
  );
});

test('recall: maxDistance floor drops vec hits beyond the L2 threshold', async () => {
  const db = freshDb();
  // Two orthogonal UNIT vectors with components spread across many dims (~0.0255 each) so
  // int8 quantization doesn't clip — preserving the float L2 distance √2 ≈ 1.414 through
  // the int8 round-trip. (One-hot vectors with a single 1.0 component would clip to 127
  // and distort the distance.)
  const dim = 3072;
  const half = dim / 2;
  const e0 = new Array(dim).fill(0);
  for (let i = 0; i < half; i++) e0[i] = 1 / Math.sqrt(half);
  const e1 = new Array(dim).fill(0);
  for (let i = half; i < dim; i++) e1[i] = 1 / Math.sqrt(half);
  const near = ingest(db, null, { kind: 't', source: 's', content: 'near apple' });
  const far = ingest(db, null, { kind: 't', source: 's', content: 'far banana' });
  const put = (contentId: number, vecArr: number[]) => {
    db.prepare('UPDATE events_content SET embedding = ? WHERE id = ?').run(
      Buffer.from([1]),
      contentId,
    );
    db.prepare('INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))').run(
      BigInt(contentId),
      contentTier(db, contentId),
      quantizeToInt8Json(vecArr),
    );
  };
  put(near.contentId as number, e0);
  put(far.contentId as number, e1);
  const llm = mockLLM(e0); // the query embeds to e0

  const noFloor = await recall(db, llm, 'q', { mode: 'vec' });
  assert.equal(noFloor.length, 2, 'without a floor both rows return');

  const floored = await recall(db, llm, 'q', { mode: 'vec', maxDistance: 1.0 });
  assert.equal(floored.length, 1, 'the floor drops the orthogonal (distance √2) row');
  assert.match(floored[0].body, /near/);
  closeDb(db);
});

test('recall: truncates the query to 2000 chars before embedding', async () => {
  const db = freshDb();
  let seen = '';
  const provider: LLMProvider = {
    name: 'capture',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('nope');
    },
    embed: async (text) => {
      seen = Array.isArray(text) ? (text[0] ?? '') : text;
      return [new Array(3072).fill(0)];
    },
  };
  const d = new LLMDispatcher();
  d.register('e', provider);
  d.assign('embed', 'e');

  await recall(db, d, 'x'.repeat(3000), { mode: 'vec' });
  assert.equal(seen.length, 2000);
  closeDb(db);
});

test('recall: a retracted belief is not surfaced (its superseded original stays indexed)', async () => {
  const db = freshDb();
  // Original assertion, later retracted with no replacement. The fixture must be a life-fact: machinery claims (the old
  // SurrealDB-backend example) are now blocked at write time by the
  // dev-artifact backstop in `believe()` and never reach the index.
  const orig = believe(db, null, {
    topic: 'sam.swim',
    claim: 'Sam swims daily at Harbortown Pool',
    date: '2026-05-28',
  });
  believe(db, null, {
    topic: 'sam.swim',
    claim: 'Sam swims daily at Harbortown Pool',
    retracted: true,
    supersedes: orig.eventId,
    date: '2026-05-29',
  });

  const hits = await recall(db, null, 'Harbortown Pool swims', { mode: 'lex' });
  assert.equal(
    hits.filter((h) => h.kind === 'belief.update').length,
    0,
    'no belief.update hit should surface for a retracted topic',
  );
  closeDb(db);
});

test('recall: a current non-retracted belief is still surfaced', async () => {
  const db = freshDb();
  believe(db, null, {
    topic: 'role',
    claim: 'Sam is a software engineer at Acme',
    confidence: 0.9,
    date: '2026-05-29',
  });
  const hits = await recall(db, null, 'software engineer Acme', { mode: 'lex' });
  const beliefHit = hits.find((h) => h.kind === 'belief.update');
  assert.ok(beliefHit, 'the live belief head must still be recallable');
  assert.match(beliefHit.body, /software engineer/i);
  closeDb(db);
});

test('recall: a superseded-but-replaced belief surfaces only the head, not the old event', async () => {
  const db = freshDb();
  const orig = believe(db, null, {
    topic: 'city',
    claim: 'Sam lives in Harbortown metropolis',
    date: '2026-05-20',
  });
  believe(db, null, {
    topic: 'city',
    claim: 'Sam lives in Lakeport metropolis',
    supersedes: orig.eventId,
    date: '2026-05-29',
  });
  const hits = await recall(db, null, 'metropolis', { mode: 'lex' });
  const beliefHits = hits.filter((h) => h.kind === 'belief.update');
  assert.equal(beliefHits.length, 1, 'only the current head should surface');
  assert.match(beliefHits[0].body, /Lakeport/);
  assert.ok(
    !beliefHits.some((h) => /Harbortown/.test(h.body)),
    'the superseded original must be dropped',
  );
  closeDb(db);
});

test('migration: recall_log has a nullable kept_json column', () => {
  const db = freshDb();
  const cols = db.prepare(`PRAGMA table_info(recall_log)`).all() as Array<{
    name: string;
    notnull: number;
  }>;
  const kept = cols.find((c) => c.name === 'kept_json');
  assert.ok(kept, 'kept_json column must exist on recall_log');
  assert.equal(kept.notnull, 0, 'kept_json must be nullable (no backfill)');
  closeDb(db);
});

test('recall: onLogged receives the rowid of the recall_log row just written', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'sam loves photography in Lisbon' });
  let logRowId: number | undefined;
  await recall(db, null, 'Lisbon', {
    mode: 'lex',
    onLogged: (id) => {
      logRowId = id;
    },
  });
  assert.equal(typeof logRowId, 'number');
  const row = db.prepare(`SELECT query_hash FROM recall_log WHERE id = ?`).get(logRowId) as
    | { query_hash: string }
    | undefined;
  assert.ok(row, 'the rowid must SELECT back to the row just written');
  // Same hash idiom logRecall uses — proves the id points at THIS query's row.
  assert.equal(row.query_hash, Buffer.from('Lisbon').toString('base64').slice(0, 64));
  closeDb(db);
});

test("recall: a throwing onLogged does not break recall()'s return or the log write", async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'sam loves photography in Lisbon' });
  const hits = await recall(db, null, 'Lisbon', {
    mode: 'lex',
    onLogged: () => {
      throw new Error('caller bug');
    },
  });
  assert.equal(hits.length, 1, 'recall must still return its hits');
  const count = db.prepare(`SELECT COUNT(*) AS n FROM recall_log`).get() as { n: number };
  assert.equal(count.n, 1, 'the log row must still have been written');
  closeDb(db);
});

test('recall: tags recall_log rows with the source (auto vs manual)', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'lisbon photos' });
  await recall(db, null, 'lisbon', { mode: 'lex', source: 'auto' });
  await recall(db, null, 'lisbon', { mode: 'lex' }); // defaults to manual
  const rows = db.prepare('SELECT source FROM recall_log ORDER BY id').all() as Array<{
    source: string;
  }>;
  assert.deepEqual(
    rows.map((r) => r.source),
    ['auto', 'manual'],
  );
  closeDb(db);
});

// ── kinds filter, lexical floors, honest top_score (2026-10-03) ──────────────────

/** Small-magnitude 3072-dim vector (int8 scale 400 clips above ~0.32 per component). */
function vec2(a: number, b: number): number[] {
  const v = new Array(3072).fill(0);
  v[0] = a;
  v[1] = b;
  return v;
}

function seedEmbedding(db: ReturnType<typeof freshDb>, contentId: number, v: number[]): void {
  db.prepare('UPDATE events_content SET embedding = ? WHERE id = ?').run(
    Buffer.from([1]),
    contentId,
  );
  db.prepare('INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))').run(
    BigInt(contentId),
    contentTier(db, contentId),
    quantizeToInt8Json(v),
  );
}

const Q = vec2(0.25, 0);

test('recall: punctuation-heavy prompts no longer crash the lexical branch', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'Lakeport lodge is booked solid' });
  const hits = await recall(db, null, "also lakeport lodge's full? [Image #3] <x/>", {
    mode: 'lex',
    lexMatch: 'any',
  });
  assert.equal(hits.length, 1);
  closeDb(db);
});

test('recall: lex kinds filter applies before the LIMIT (junk cannot crowd out curated)', async () => {
  const db = freshDb();
  for (let i = 0; i < 30; i++) {
    ingest(db, null, {
      kind: 'session.captured',
      source: 's',
      content: `lisbon trip transcript ${i} lisbon lisbon`,
    });
  }
  ingest(db, null, {
    kind: 'belief.update',
    source: 's',
    content: 'lisbon trip curated',
    payload: { topic: 'lisbon' },
  });

  const unfiltered = await recall(db, null, 'lisbon trip', { mode: 'lex', limit: 5 });
  assert.ok(
    unfiltered.every((h) => h.kind === 'session.captured'),
    'baseline: transcripts fill the pool',
  );

  const hits = await recall(db, null, 'lisbon trip', {
    mode: 'lex',
    limit: 5,
    kinds: ['belief.update', 'knowledge.doc'],
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'belief.update');
  closeDb(db);
});

test('recall: vec kinds filter over-fetches past nearer non-curated rows', async () => {
  const db = freshDb();
  const llm = mockLLM(Q);
  // 20 transcripts nearer to the query than the one curated doc.
  for (let i = 0; i < 20; i++) {
    const r = ingest(db, null, {
      kind: 'session.captured',
      source: 's',
      content: `transcript ${i}`,
    });
    seedEmbedding(db, r.contentId as number, vec2(0.25, 0.001 * (i + 1)));
  }
  const doc = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'curated doc' });
  seedEmbedding(db, doc.contentId as number, vec2(0.25, 0.05));

  const plain = await recall(db, llm, 'zzz', { mode: 'vec', limit: 5 });
  assert.ok(plain.every((h) => h.kind === 'session.captured'));

  const hits = await recall(db, llm, 'zzz', { mode: 'vec', limit: 5, kinds: ['knowledge.doc'] });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'knowledge.doc');
  assert.ok(hits[0].distance !== undefined && Math.abs(hits[0].distance - 0.05) < 0.01);
  closeDb(db);
});

test('recall: lexMaxDistance keeps a lex hit only when the vector branch corroborates it', async () => {
  const db = freshDb();
  const llm = mockLLM(Q);
  const near = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 's',
    content: 'heron rookery near',
  });
  seedEmbedding(db, near.contentId as number, vec2(0.25, 0.1)); // d = 0.10
  const far = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 's',
    content: 'heron rookery far',
  });
  seedEmbedding(db, far.contentId as number, vec2(0, 0.25)); // d ≈ 0.354
  // Un-embedded row (embedder lag): judged by the bm25 term floor instead.
  ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'heron rookery pending' });

  const strict = await recall(db, llm, 'heron rookery', {
    mode: 'hybrid',
    lexMatch: 'any',
    kinds: ['knowledge.doc'],
    maxDistance: 0.05, // the vec branch alone admits nothing
    lexMaxDistance: 0.2,
    lexMinTermScore: 1e9, // and the un-embedded fallback is impossible to pass
  });
  assert.deepEqual(
    strict.map((h) => h.body),
    ['heron rookery near'],
  );
  assert.ok(strict[0].distance !== undefined && Math.abs(strict[0].distance - 0.1) < 0.01);

  const lenient = await recall(db, llm, 'heron rookery', {
    mode: 'hybrid',
    lexMatch: 'any',
    kinds: ['knowledge.doc'],
    maxDistance: 0.05,
    lexMaxDistance: 0.2,
    lexMinTermScore: 0,
  });
  assert.deepEqual(lenient.map((h) => h.body).sort(), [
    'heron rookery near',
    'heron rookery pending',
  ]);
  closeDb(db);
});

test('recall: lexMinTermScore drops weak bm25 matches in lex mode', async () => {
  const db = freshDb();
  ingest(db, null, { kind: 't', source: 's', content: 'sam loves photography in Lisbon' });
  const kept = await recall(db, null, 'lisbon', { mode: 'lex', lexMinTermScore: 0 });
  assert.equal(kept.length, 1);
  const dropped = await recall(db, null, 'lisbon', { mode: 'lex', lexMinTermScore: 1e9 });
  assert.equal(dropped.length, 0);
  closeDb(db);
});

test('topScoreOf: best vector similarity when any hit has a distance, else raw top score', () => {
  const h = (score: number, distance?: number): RecallHit => ({
    eventId: 1,
    contentId: 1,
    body: '',
    score,
    source: distance === undefined ? 'lex' : 'vec',
    ...(distance === undefined ? {} : { distance }),
  });
  assert.equal(topScoreOf([]), null);
  assert.equal(topScoreOf([h(1 / 60), h(1 / 61, 0.7), h(1 / 62, 0.75)]), 1 - 0.7);
  assert.equal(topScoreOf([h(12.5), h(9)]), 12.5);
});

test('recall: hybrid recall_log.top_score is the vector similarity, not the constant 1/60', async () => {
  const db = freshDb();
  const llm = mockLLM(Q);
  const r = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'egret colony' });
  seedEmbedding(db, r.contentId as number, vec2(0.25, 0.1));
  await recall(db, llm, 'egret colony', { mode: 'hybrid' });
  const row = db.prepare('SELECT top_score FROM recall_log').get() as { top_score: number };
  assert.ok(Math.abs(row.top_score - 0.9) < 0.01, `top_score ${row.top_score}`);
  closeDb(db);
});

// ── Local embedding space (offline): events_vec_local, never events_vec ──

/** A 1024-d local-space vector with two leading components (int8 scale 600 keeps 0.1 exact-ish). */
function lvec(a: number, b: number): number[] {
  const v = new Array(LOCAL_VEC_DIMS).fill(0);
  v[0] = a;
  v[1] = b;
  return v;
}
const LQ = lvec(0.1, 0);

/** Embed spy: counts calls per role and returns a fixed vector per role. */
function spyLLM(vecs: { gemini?: number[] | 'throw'; local?: number[] }) {
  const calls = { gemini: 0, local: 0 };
  const mk = (name: 'gemini' | 'local', v: number[] | 'throw'): LLMProvider => ({
    name,
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('nope');
    },
    embed: async () => {
      calls[name]++;
      if (v === 'throw') throw new Error(`${name} embed unavailable`);
      return [v];
    },
  });
  const d = new LLMDispatcher();
  if (vecs.gemini) {
    d.register('g', mk('gemini', vecs.gemini));
    d.assign('embed', 'g');
  }
  if (vecs.local) {
    d.register('l', mk('local', vecs.local));
    d.assign('embed-local', 'l');
  }
  return { llm: d, calls };
}

test('recall with a local QueryEmbedding searches events_vec_local, never events_vec', async () => {
  const db = freshDb();
  const { llm } = spyLLM({ gemini: Q, local: LQ });
  const g = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'gemini only row' });
  seedEmbedding(db, g.contentId as number, vec2(0.25, 0.05));
  const l = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'local only row' });
  writeLocalVec(db, l.contentId as number, lvec(0.1, 0.05));

  const local = await recall(db, llm, 'zzz', { mode: 'vec', query: { vec: LQ, space: 'local' } });
  assert.deepEqual(
    local.map((h) => h.body),
    ['local only row'],
  );
  assert.ok(local[0].distance !== undefined && Math.abs(local[0].distance - 0.05) < 0.01);

  const gem = await recall(db, llm, 'zzz', { mode: 'vec', query: { vec: Q, space: 'gemini' } });
  assert.deepEqual(
    gem.map((h) => h.body),
    ['gemini only row'],
  );
  closeDb(db);
});

test('recall: preferLocal embeds with embed-local and searches the local index', async () => {
  const db = freshDb();
  const { llm, calls } = spyLLM({ gemini: Q, local: LQ });
  const l = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'local only row' });
  writeLocalVec(db, l.contentId as number, lvec(0.1, 0.05));
  const hits = await recall(db, llm, 'zzz', { mode: 'vec', preferLocal: true });
  assert.deepEqual(
    hits.map((h) => h.body),
    ['local only row'],
  );
  assert.deepEqual(calls, { gemini: 0, local: 1 });
  closeDb(db);
});

test('recall logs space=local|gemini|lex', async () => {
  const db = freshDb();
  const { llm } = spyLLM({ gemini: Q, local: LQ });
  ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'sourdough starter feeding' });
  await recall(db, null, 'sourdough', { mode: 'lex' });
  await recall(db, llm, 'sourdough', { query: { vec: Q, space: 'gemini' } });
  await recall(db, llm, 'sourdough', { query: { vec: LQ, space: 'local' } });
  await recall(db, llm, 'sourdough', { query: null });
  await recall(db, llm, 'sourdough', { queryEmbedding: Q });
  const spaces = (
    db.prepare('SELECT space FROM recall_log ORDER BY id').all() as Array<{ space: string }>
  ).map((r) => r.space);
  assert.deepEqual(spaces, ['lex', 'gemini', 'local', 'lex', 'gemini']);
  closeDb(db);
});

test('recall with query:null does not embed again', async () => {
  const db = freshDb();
  const { llm, calls } = spyLLM({ gemini: Q, local: LQ });
  ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'sourdough starter feeding' });
  const hits = await recall(db, llm, 'sourdough', { query: null });
  assert.equal(hits.length, 1, 'lexical-only result still returned');
  assert.equal(hits[0].source, 'lex');
  assert.deepEqual(calls, { gemini: 0, local: 0 });
  closeDb(db);
});

test('recall: a Gemini embed failure falls back to the local space in the same call', async () => {
  const db = freshDb();
  const { llm, calls } = spyLLM({ gemini: 'throw', local: LQ });
  const l = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'local only row' });
  writeLocalVec(db, l.contentId as number, lvec(0.1, 0.05));
  const hits = await recall(db, llm, 'zzz', { mode: 'vec' });
  assert.deepEqual(
    hits.map((h) => h.body),
    ['local only row'],
  );
  assert.deepEqual(calls, { gemini: 1, local: 1 });
  const row = db.prepare('SELECT space FROM recall_log').get() as { space: string };
  assert.equal(row.space, 'local');
  closeDb(db);
});

test('recall: local kinds filter over-fetches past nearer non-curated rows', async () => {
  const db = freshDb();
  const { llm } = spyLLM({ local: LQ });
  for (let i = 0; i < 20; i++) {
    const r = ingest(db, null, {
      kind: 'session.captured',
      source: 's',
      content: `transcript ${i}`,
    });
    writeLocalVec(db, r.contentId as number, lvec(0.1, 0.002 * (i + 1)));
  }
  const doc = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'curated doc' });
  writeLocalVec(db, doc.contentId as number, lvec(0.1, 0.06));
  const q = { vec: LQ, space: 'local' as const };

  const plain = await recall(db, llm, 'zzz', { mode: 'vec', limit: 5, query: q });
  assert.equal(plain.length, 5);
  assert.ok(plain.every((h) => h.kind === 'session.captured'));

  const hits = await recall(db, llm, 'zzz', {
    mode: 'vec',
    limit: 5,
    kinds: ['knowledge.doc'],
    query: q,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'knowledge.doc');
  assert.ok(hits[0].distance !== undefined && Math.abs(hits[0].distance - 0.06) < 0.01);
  closeDb(db);
});

test('recall: local maxDistance and lexMaxDistance use the local distances', async () => {
  const db = freshDb();
  const { llm } = spyLLM({ local: LQ });
  const near = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'near rye loaf' });
  writeLocalVec(db, near.contentId as number, lvec(0.1, 0.05));
  const far = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'far rye loaf' });
  writeLocalVec(db, far.contentId as number, lvec(0.1, 0.2));
  const hits = await recall(db, llm, 'rye', {
    query: { vec: LQ, space: 'local' },
    maxDistance: 0.1,
    lexMaxDistance: 0.1,
    lexMatch: 'any',
  });
  assert.deepEqual(
    hits.map((h) => h.body),
    ['near rye loaf'],
  );
  closeDb(db);
});

test('recall: space=gemini is strict — no local fallback, and a local query vector is ignored', async () => {
  const db = freshDb();
  const { llm, calls } = spyLLM({ gemini: 'throw', local: LQ });
  const l = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'local only row' });
  writeLocalVec(db, l.contentId as number, lvec(0.1, 0.05));

  const hits = await recall(db, llm, 'zzz', { mode: 'vec', space: 'gemini' });
  assert.deepEqual(hits, [], 'Gemini failed → lexical-only (nothing here), never local');
  assert.deepEqual(calls, { gemini: 1, local: 0 });

  const supplied = await recall(db, llm, 'zzz', {
    mode: 'vec',
    space: 'gemini',
    query: { vec: LQ, space: 'local' },
  });
  assert.deepEqual(supplied, []);
  const spaces = (
    db.prepare('SELECT space FROM recall_log ORDER BY id').all() as Array<{ space: string }>
  ).map((r) => r.space);
  assert.deepEqual(spaces, ['lex', 'lex']);
  closeDb(db);
});

test('recall: lexMaxDistance checks direct vector distance when an embedded FTS hit falls outside top-K KNN', async () => {
  const db = freshDb();
  const { llm } = spyLLM({ local: LQ });
  // Fill top-2 KNN slots with unrelated rows slightly closer than `target`, so `target`
  // ranks #3 and is excluded from the limit=2 KNN pool.
  for (let i = 0; i < 3; i++) {
    const filler = ingest(db, null, {
      kind: 'knowledge.doc',
      source: 's',
      content: `filler bread log ${i}`,
    });
    writeLocalVec(db, filler.contentId as number, lvec(0.1, 0.01));
  }
  const target = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 's',
    content: 'sourdough starter hydration note',
  });
  writeLocalVec(db, target.contentId as number, lvec(0.1, 0.06));
  const tooFar = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 's',
    content: 'sourdough distant archive note',
  });
  writeLocalVec(db, tooFar.contentId as number, lvec(0.1, 0.3));

  const hits = await recall(db, llm, 'sourdough hydration', {
    limit: 2,
    source: 'auto',
    kinds: ['knowledge.doc'],
    query: { vec: LQ, space: 'local' },
    maxDistance: 0.05, // filler rows are within 0.05; target (0.06) is outside vec floor
    lexMaxDistance: 0.08, // target (0.06) passes direct corroboration; tooFar (0.3) fails
    lexMatch: 'any',
  });
  assert.ok(
    hits.some((h) => h.contentId === target.contentId),
    'expected FTS hit outside top-K KNN to be rescued via direct vector distance',
  );
  assert.ok(
    !hits.some((h) => h.contentId === tooFar.contentId),
    'expected distant FTS hit to remain filtered out',
  );
  closeDb(db);
});

test('recall: manual recall falls back to OR when strict AND hits nothing, and dedupes noisy session captures', async () => {
  const db = freshDb();
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Sam Rivera cycling club card SSN 000-00-0002',
  });
  // Multiple identical-prefix session captures + harness caveat echoes should not crowd out curated docs.
  for (let i = 0; i < 4; i++) {
    ingest(db, null, {
      kind: 'session.captured',
      source: 'claude-code',
      content: `[USER] <local-command-caveat> echo ${i} about sam cycling`,
    });
    ingest(db, null, {
      kind: 'session.captured',
      source: 'claude-code',
      content: `[USER] repeated cycling session header about sam ${'x'.repeat(140)} tail ${i}`,
    });
  }

  // "number" is absent from the doc, so strict AND returns 0 and triggers OR fallback.
  const hits = await recall(db, null, 'sam social security number', { mode: 'lex', limit: 5 });
  assert.ok(
    hits.some((h) => h.kind === 'knowledge.doc'),
    'OR fallback should find the doc',
  );
  assert.ok(
    !hits.some((h) => h.body.includes('<local-command-caveat>')),
    'harness caveat captures should be excluded',
  );
  const sessionHits = hits.filter((h) => h.kind === 'session.captured');
  assert.ok(sessionHits.length <= 1, 'duplicate-prefix session captures should collapse to 1');
  closeDb(db);
});

// ── Task 3: curated_fts, partitioned vec0, belief_heads filter, deferLog ───────

function spyPrepare(db: ReturnType<typeof freshDb>) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const proxy = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          return new Proxy(stmt, {
            get(sTarget, sProp) {
              if (sProp === 'all' || sProp === 'get' || sProp === 'run') {
                return (...params: unknown[]) => {
                  queries.push({ sql, params });
                  return (sTarget[sProp] as (...args: unknown[]) => unknown)(...params);
                };
              }
              const v = Reflect.get(sTarget, sProp);
              return typeof v === 'function' ? v.bind(sTarget) : v;
            },
          });
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as typeof db;
  return { db: proxy, queries };
}

test('isExactCuratedKinds & tierForKinds classify curated, archive, and mixed kinds', () => {
  assert.equal(isExactCuratedKinds(undefined), false);
  assert.equal(isExactCuratedKinds([]), false);
  assert.equal(isExactCuratedKinds(['belief.update']), false);
  assert.equal(isExactCuratedKinds(['knowledge.doc', 'knowledge.doc.section']), false);
  assert.equal(
    isExactCuratedKinds([...CURATED_RECALL_KINDS]),
    true,
    'exact curated set returns true',
  );
  assert.equal(
    isExactCuratedKinds(['knowledge.doc.section', 'belief.update', 'knowledge.doc']),
    true,
    'order-independent curated set returns true',
  );
  assert.equal(
    isExactCuratedKinds([...CURATED_RECALL_KINDS, 'belief.update']),
    true,
    'duplicates within curated set return true',
  );
  assert.equal(isExactCuratedKinds([...CURATED_RECALL_KINDS, 'session.captured']), false);

  assert.equal(tierForKinds(undefined), undefined);
  assert.equal(tierForKinds([]), undefined);
  assert.equal(tierForKinds([...CURATED_RECALL_KINDS]), CURATED_TIER);
  assert.equal(tierForKinds(['belief.update']), CURATED_TIER);
  assert.equal(tierForKinds(['knowledge.doc', 'knowledge.doc.section']), CURATED_TIER);
  assert.equal(tierForKinds(['session.captured']), ARCHIVE_TIER);
  assert.equal(tierForKinds(['memory.remember', 'session.captured']), ARCHIVE_TIER);
  assert.equal(tierForKinds(['belief.update', 'session.captured']), undefined);
});

test('recall: curated hybrid uses events_content_curated_fts and tier=1 without 8x over-fetch (Gemini & local)', async () => {
  const rawDb = freshDb();
  const { db, queries } = spyPrepare(rawDb);
  const { llm } = spyLLM({ gemini: Q, local: LQ });

  // 20 closer session.captured rows (tier = 2) that would fill a small k=3 global KNN
  for (let i = 0; i < 20; i++) {
    const sess = ingest(rawDb, null, {
      kind: 'session.captured',
      source: 's',
      content: `sourdough transcript ${i} sourdough sourdough`,
    });
    seedEmbedding(rawDb, sess.contentId as number, vec2(0.25, 0.001 * (i + 1)));
    writeLocalVec(rawDb, sess.contentId as number, lvec(0.1, 0.001 * (i + 1)));
  }

  // Superseded belief + live head + retracted belief
  const oldBelief = believe(rawDb, null, {
    topic: 'bakery.flour',
    claim: 'Sam uses bleached sourdough flour',
    date: '2026-06-01',
  });
  const liveBelief = believe(rawDb, null, {
    topic: 'bakery.flour',
    claim: 'Sam uses stone-milled sourdough spelt flour',
    supersedes: oldBelief.eventId,
    date: '2026-06-05',
  });
  const liveBeliefRef = (
    rawDb.prepare(`SELECT content_ref FROM events WHERE id = ?`).get(liveBelief.eventId) as {
      content_ref: number;
    }
  ).content_ref;
  seedEmbedding(rawDb, liveBeliefRef, vec2(0.25, 0.06));
  writeLocalVec(rawDb, liveBeliefRef, lvec(0.1, 0.04));

  const retOrig = believe(rawDb, null, {
    topic: 'knitting.mittens',
    claim: 'Sam uses mohair yarn for sourdough pot holders',
    date: '2026-06-01',
  });
  believe(rawDb, null, {
    topic: 'knitting.mittens',
    claim: 'Retracted mohair pot holder claim',
    retracted: true,
    supersedes: retOrig.eventId,
    date: '2026-06-02',
  });

  const doc = ingest(rawDb, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Sourdough hydration schedule guide',
  });
  seedEmbedding(rawDb, doc.contentId as number, vec2(0.25, 0.07));
  writeLocalVec(rawDb, doc.contentId as number, lvec(0.1, 0.05));

  const sec = ingest(rawDb, null, {
    kind: 'knowledge.doc.section',
    source: 'docs',
    content: '# Sourdough › Starter Ratio',
  });
  seedEmbedding(rawDb, sec.contentId as number, vec2(0.25, 0.08));
  writeLocalVec(rawDb, sec.contentId as number, lvec(0.1, 0.06));

  // Gemini curated hybrid with limit=3
  queries.length = 0;
  const gemHits = await recall(db, llm, 'sourdough', {
    mode: 'hybrid',
    limit: 3,
    kinds: [...CURATED_RECALL_KINDS],
    query: { vec: Q, space: 'gemini' },
  });
  assert.equal(gemHits.length, 3);
  assert.ok(
    gemHits.every((h) => h.kind && CURATED_RECALL_KINDS.has(h.kind)),
    'all Gemini hits must be curated',
  );
  assert.ok(!gemHits.some((h) => /bleached|mohair|transcript/.test(h.body)));

  const gemFts = queries.find((q) => q.sql.includes('MATCH') && q.sql.includes('fts'));
  assert.ok(gemFts, 'expected an FTS query');
  assert.match(gemFts.sql, /events_content_curated_fts/);
  assert.doesNotMatch(gemFts.sql, /\bevents_content_fts\b/);

  const gemVec = queries.find((q) => q.sql.includes('events_vec') && q.sql.includes('MATCH'));
  assert.ok(gemVec, 'expected an events_vec KNN query');
  assert.match(gemVec.sql, /tier\s*=/);
  assert.ok(gemVec.params.includes(3), 'exact k = limit (3), no 8x over-fetch');
  assert.ok(!gemVec.params.includes(24), 'must not over-fetch 8x=24');
  assert.ok(gemVec.params.includes(CURATED_TIER));

  // Local curated hybrid with limit=3
  queries.length = 0;
  const locHits = await recall(db, llm, 'sourdough', {
    mode: 'hybrid',
    limit: 3,
    kinds: [...CURATED_RECALL_KINDS],
    query: { vec: LQ, space: 'local' },
  });
  assert.equal(locHits.length, 3);
  assert.ok(locHits.every((h) => h.kind && CURATED_RECALL_KINDS.has(h.kind)));
  assert.ok(!locHits.some((h) => /bleached|mohair|transcript/.test(h.body)));

  const locVec = queries.find((q) => q.sql.includes('events_vec_local') && q.sql.includes('MATCH'));
  assert.ok(locVec, 'expected an events_vec_local KNN query');
  assert.match(locVec.sql, /tier\s*=/);
  assert.ok(locVec.params.includes(3), 'local exact k = limit (3)');
  assert.ok(!locVec.params.includes(24), 'local must not over-fetch 8x=24');
  assert.ok(locVec.params.includes(CURATED_TIER));

  closeDb(rawDb);
});

test('recall: uncurated recall (kinds: undefined) queries across both tier=1 and tier=2 via single-lookup FTS', async () => {
  const rawDb = freshDb();
  const { db, queries } = spyPrepare(rawDb);
  const { llm } = spyLLM({ gemini: Q, local: LQ });

  const doc = ingest(rawDb, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'cycling jersey fit notes',
  });
  seedEmbedding(rawDb, doc.contentId as number, vec2(0.25, 0.02));
  writeLocalVec(rawDb, doc.contentId as number, lvec(0.1, 0.02));

  const sess = ingest(rawDb, null, {
    kind: 'session.captured',
    source: 'claude',
    content: 'cycling cassette swap transcript',
  });
  seedEmbedding(rawDb, sess.contentId as number, vec2(0.25, 0.03));
  writeLocalVec(rawDb, sess.contentId as number, lvec(0.1, 0.03));

  queries.length = 0;
  const gemHits = await recall(db, llm, 'cycling', {
    mode: 'hybrid',
    limit: 5,
    source: 'auto',
    query: { vec: Q, space: 'gemini' },
  });
  assert.equal(gemHits.length, 2);
  assert.deepEqual(gemHits.map((h) => h.kind).sort(), ['knowledge.doc', 'session.captured']);

  const fts = queries.find((q) => q.sql.includes('MATCH') && q.sql.includes('fts'));
  assert.ok(fts);
  assert.match(fts.sql, /\bevents_content_fts\b/);
  assert.doesNotMatch(fts.sql, /events_content_curated_fts/);
  assert.match(fts.sql, /\bEXISTS\b/);

  const gemVec = queries.find((q) => q.sql.includes('events_vec') && q.sql.includes('MATCH'));
  assert.ok(gemVec);
  assert.doesNotMatch(gemVec.sql, /\btier\b/, 'uncurated KNN omits tier filter');

  // Also verify local uncurated returns both tier 1 and tier 2
  queries.length = 0;
  const locHits = await recall(db, llm, 'cycling', {
    mode: 'vec',
    limit: 5,
    source: 'auto',
    query: { vec: LQ, space: 'local' },
  });
  assert.equal(locHits.length, 2);
  const locVec = queries.find((q) => q.sql.includes('events_vec_local') && q.sql.includes('MATCH'));
  assert.ok(locVec);
  assert.doesNotMatch(locVec.sql, /\btier\b/);

  closeDb(rawDb);
});

test('recall: custom kinds subsets route to tier=1, tier=2, or all tiers accurately', async () => {
  const rawDb = freshDb();
  const { db, queries } = spyPrepare(rawDb);
  const { llm } = spyLLM({ gemini: Q, local: LQ });

  const b = believe(rawDb, null, {
    topic: 'cycling.cadence',
    claim: 'Target 90 rpm cadence on climbs',
    date: '2026-06-01',
  });
  const bRef = (
    rawDb.prepare(`SELECT content_ref FROM events WHERE id = ?`).get(b.eventId) as {
      content_ref: number;
    }
  ).content_ref;
  seedEmbedding(rawDb, bRef, vec2(0.25, 0.04));
  writeLocalVec(rawDb, bRef, lvec(0.1, 0.04));

  const doc = ingest(rawDb, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Climb pacing doc',
  });
  seedEmbedding(rawDb, doc.contentId as number, vec2(0.25, 0.01));
  writeLocalVec(rawDb, doc.contentId as number, lvec(0.1, 0.01));

  const sess = ingest(rawDb, null, {
    kind: 'session.captured',
    source: 'claude',
    content: 'Climb pacing session note',
  });
  seedEmbedding(rawDb, sess.contentId as number, vec2(0.25, 0.02));
  writeLocalVec(rawDb, sess.contentId as number, lvec(0.1, 0.02));

  // 1. ['belief.update'] → tier = 1 + over-fetch past closer knowledge.doc
  for (const space of ['gemini', 'local'] as const) {
    queries.length = 0;
    const hits = await recall(db, llm, 'cadence', {
      mode: 'vec',
      limit: 2,
      kinds: ['belief.update'],
      query: { vec: space === 'gemini' ? Q : LQ, space },
    });
    assert.deepEqual(
      hits.map((h) => h.kind),
      ['belief.update'],
      `${space}: belief.update subset`,
    );
    const vecQ = queries.find((q) => q.sql.includes('MATCH') && q.sql.includes('events_vec'));
    assert.ok(vecQ && /\btier\s*=/.test(vecQ.sql) && vecQ.params.includes(CURATED_TIER));
    assert.ok(vecQ.params.includes(16), `${space}: custom subset uses 8x over-fetch`);
  }

  // 2. ['session.captured'] → tier = 2 + over-fetch
  for (const space of ['gemini', 'local'] as const) {
    queries.length = 0;
    const hits = await recall(db, llm, 'pacing', {
      mode: 'vec',
      limit: 2,
      kinds: ['session.captured'],
      query: { vec: space === 'gemini' ? Q : LQ, space },
    });
    assert.deepEqual(
      hits.map((h) => h.kind),
      ['session.captured'],
      `${space}: session.captured subset`,
    );
    const vecQ = queries.find((q) => q.sql.includes('MATCH') && q.sql.includes('events_vec'));
    assert.ok(vecQ && /\btier\s*=/.test(vecQ.sql) && vecQ.params.includes(ARCHIVE_TIER));
  }

  // 3. Mixed ['belief.update', 'session.captured'] → all tiers (omit tier) + over-fetch
  for (const space of ['gemini', 'local'] as const) {
    queries.length = 0;
    const hits = await recall(db, llm, 'pacing', {
      mode: 'vec',
      limit: 5,
      source: 'auto',
      kinds: ['belief.update', 'session.captured'],
      query: { vec: space === 'gemini' ? Q : LQ, space },
    });
    assert.deepEqual(hits.map((h) => h.kind).sort(), ['belief.update', 'session.captured']);
    const vecQ = queries.find((q) => q.sql.includes('MATCH') && q.sql.includes('events_vec'));
    assert.ok(vecQ && !/\btier\b/.test(vecQ.sql), `${space}: mixed kinds omit tier`);
  }

  closeDb(rawDb);
});

test('knnLocal supports tier partition filter, custom scale, and pre-047 fallback', () => {
  const db = freshDb();
  const doc = ingest(db, null, { kind: 'knowledge.doc', source: 'docs', content: 'doc' });
  const sess = ingest(db, null, { kind: 'session.captured', source: 's', content: 'sess' });
  writeLocalVec(db, doc.contentId as number, lvec(0.1, 0.05), { scale: 300 });
  writeLocalVec(db, sess.contentId as number, lvec(0.1, 0.01), { scale: 300 });

  const tier1 = knnLocal(db, lvec(0.1, 0), 5, { tier: CURATED_TIER, scale: 300 });
  assert.deepEqual(
    tier1.map((h) => h.contentId),
    [doc.contentId],
  );
  assert.ok(Math.abs(tier1[0].distance - 0.05) < 0.01);

  const tier2 = knnLocal(db, lvec(0.1, 0), 5, { tier: ARCHIVE_TIER, scale: 300 });
  assert.deepEqual(
    tier2.map((h) => h.contentId),
    [sess.contentId],
  );
  assert.ok(Math.abs(tier2[0].distance - 0.01) < 0.01);
  closeDb(db);

  // Pre-047 fallback without tier column
  const dir = mkdtempSync(join(tmpdir(), 'robin-knn-pre047-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const oldDb = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(
    oldDb,
    allMigrations.filter((m) => m.version < 47),
  );
  const oldDoc = ingest(oldDb, null, { kind: 'knowledge.doc', source: 'docs', content: 'old doc' });
  writeLocalVec(oldDb, oldDoc.contentId as number, lvec(0.1, 0.02));
  const fallback = knnLocal(oldDb, lvec(0.1, 0), 5, { tier: CURATED_TIER });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].contentId, oldDoc.contentId);
  closeDb(oldDb);
});

test('filterStaleBeliefHits queries belief_heads and preserves non-belief and topicless hits', () => {
  const rawDb = freshDb();
  const { db, queries } = spyPrepare(rawDb);

  const b1 = believe(rawDb, null, {
    topic: 'baking.yeast',
    claim: 'Instant dry yeast',
    date: '2026-06-01',
  });
  const b2 = believe(rawDb, null, {
    topic: 'baking.yeast',
    claim: 'Fresh cake yeast',
    supersedes: b1.eventId,
    date: '2026-06-02',
  });
  const bRetOld = believe(rawDb, null, {
    topic: 'knitting.fiber',
    claim: 'Acrylic yarn',
    date: '2026-06-01',
  });
  const bRet = believe(rawDb, null, {
    topic: 'knitting.fiber',
    claim: 'Retracted fiber claim',
    retracted: true,
    supersedes: bRetOld.eventId,
    date: '2026-06-02',
  });
  const topicless = ingest(rawDb, null, {
    kind: 'belief.update',
    source: 's',
    content: 'Topicless belief note',
    payload: {},
  });
  const doc = ingest(rawDb, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Baking doc',
  });

  const mkHit = (eventId: number, contentId: number, body: string): RecallHit => ({
    eventId,
    contentId,
    body,
    score: 1,
    source: 'lex',
  });
  const input: RecallHit[] = [
    mkHit(b1.eventId, 1, 'Instant dry yeast'),
    mkHit(b2.eventId, 2, 'Fresh cake yeast'),
    mkHit(bRetOld.eventId, 3, 'Acrylic yarn'),
    mkHit(bRet.eventId, 4, 'Retracted fiber claim'),
    mkHit(topicless.eventId, topicless.contentId as number, 'Topicless belief note'),
    mkHit(doc.eventId, doc.contentId as number, 'Baking doc'),
  ];

  queries.length = 0;
  const out = filterStaleBeliefHits(db, input);
  assert.deepEqual(
    out.map((h) => h.eventId),
    [b2.eventId, topicless.eventId, doc.eventId],
  );
  assert.ok(
    queries.some((q) => q.sql.includes('belief_heads') && q.sql.includes('retracted = 0')),
    'must query belief_heads',
  );
  assert.ok(
    !queries.some((q) => /ROW_NUMBER\s*\(\s*\)\s*OVER/i.test(q.sql)),
    'must not scan events with ROW_NUMBER() window',
  );
  closeDb(rawDb);
});

test('recall: pre-047 schema fallback works cleanly without migration 047 tables', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-recall-pre047-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(
    db,
    allMigrations.filter((m) => m.version < 47),
  );
  const llm = mockLLM(Q);

  for (let i = 0; i < 10; i++) {
    const s = ingest(db, null, {
      kind: 'session.captured',
      source: 's',
      content: `sourdough transcript ${i}`,
    });
    db.prepare(`UPDATE events_content SET embedding = ? WHERE id = ?`).run(
      Buffer.from([1]),
      s.contentId,
    );
    db.prepare(`INSERT INTO events_vec(rowid, embedding) VALUES (?, vec_int8(?))`).run(
      BigInt(s.contentId as number),
      quantizeToInt8Json(vec2(0.25, 0.001 * (i + 1))),
    );
  }
  const bOld = believe(db, null, {
    topic: 'bread.salt',
    claim: '1 percent sourdough salt',
    date: '2026-06-01',
  });
  const bNew = believe(db, null, {
    topic: 'bread.salt',
    claim: '2 percent sourdough salt',
    supersedes: bOld.eventId,
    date: '2026-06-02',
  });
  const bNewRef = (
    db.prepare(`SELECT content_ref FROM events WHERE id = ?`).get(bNew.eventId) as {
      content_ref: number;
    }
  ).content_ref;
  db.prepare(`UPDATE events_content SET embedding = ? WHERE id = ?`).run(Buffer.from([1]), bNewRef);
  db.prepare(`INSERT INTO events_vec(rowid, embedding) VALUES (?, vec_int8(?))`).run(
    BigInt(bNewRef),
    quantizeToInt8Json(vec2(0.25, 0.05)),
  );

  const hits = await recall(db, llm, 'sourdough salt', {
    mode: 'hybrid',
    limit: 5,
    kinds: [...CURATED_RECALL_KINDS],
    query: { vec: Q, space: 'gemini' },
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].eventId, bNew.eventId);
  assert.match(hits[0].body, /2 percent/);
  closeDb(db);
});

test('recall: deferLog receives complete RecallLogEntry and writes 0 synchronous recall_log rows', async () => {
  const db = freshDb();
  const { llm } = spyLLM({ gemini: Q, local: LQ });
  const doc = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Sourdough starter feeding guide',
  });
  seedEmbedding(db, doc.contentId as number, vec2(0.25, 0.05));

  const entries: RecallLogEntry[] = [];
  const hits = await recall(db, llm, 'sourdough starter', {
    mode: 'hybrid',
    source: 'auto',
    sessionId: 'sess-defer-1',
    kinds: [...CURATED_RECALL_KINDS],
    query: { vec: Q, space: 'gemini' },
    deferLog: (entry) => entries.push(entry),
  });
  assert.equal(hits.length, 1);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM recall_log`).get() as { n: number }).n,
    0,
    'must write 0 synchronous rows when deferLog is supplied',
  );
  assert.equal(entries.length, 1);
  assert.equal(
    entries[0].queryHash,
    Buffer.from('sourdough starter').toString('base64').slice(0, 64),
  );
  assert.equal(entries[0].resultCount, 1);
  assert.equal(entries[0].source, 'auto');
  assert.equal(entries[0].outcome, 'answered');
  assert.ok(entries[0].topScore !== null && Math.abs(entries[0].topScore - 0.95) < 0.02);
  assert.equal(entries[0].sessionId, 'sess-defer-1');
  assert.deepEqual(JSON.parse(entries[0].injectedContentIds), [doc.contentId]);
  assert.equal(entries[0].space, 'gemini');
  assert.ok(Date.parse(entries[0].ts) > 0);

  // Miss in lex mode + throwing deferLog still returns cleanly
  const missEntries: RecallLogEntry[] = [];
  const missHits = await recall(db, null, 'nonexistent-quokka-xyz', {
    mode: 'lex',
    source: 'manual',
    deferLog: (entry) => missEntries.push(entry),
  });
  assert.equal(missHits.length, 0);
  assert.equal(missEntries.length, 1);
  assert.equal(missEntries[0].resultCount, 0);
  assert.equal(missEntries[0].outcome, 'miss');
  assert.equal(missEntries[0].topScore, null);
  assert.equal(missEntries[0].sessionId, null);
  assert.equal(missEntries[0].injectedContentIds, '[]');
  assert.equal(missEntries[0].space, 'lex');

  const safeHits = await recall(db, null, 'sourdough starter', {
    mode: 'lex',
    deferLog: () => {
      throw new Error('deferLog boom');
    },
  });
  assert.equal(safeHits.length, 1);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM recall_log`).get() as { n: number }).n, 0);

  closeDb(db);
});

test('recall: localVecRows and directVecDistances pass scale: localVecScaleFor(q.model)', async () => {
  const db = freshDb();
  const customModel = 'test-local-scale-200';
  LOCAL_VEC_SCALES[customModel] = 200;
  try {
    const { llm } = spyLLM({ local: LQ });
    // Two filler rows at distance 0.01 fill top-2 KNN window so `target` goes to directVecDistances.
    for (let i = 0; i < 2; i++) {
      const filler = ingest(db, null, {
        kind: 'knowledge.doc',
        source: 's',
        content: `scale filler ${i}`,
      });
      writeLocalVec(db, filler.contentId as number, lvec(0.1, 0.01), { scale: 200 });
    }
    const target = ingest(db, null, {
      kind: 'knowledge.doc',
      source: 's',
      content: 'spelt baguette autolyse note',
    });
    // True distance = 0.25 at scale 200. At wrong default scale 600, int8 dist 50 would read 0.083!
    writeLocalVec(db, target.contentId as number, lvec(0.1, 0.25), { scale: 200 });

    // 1. localVecRows in vec mode reports true distance ~0.25 (not 0.083)
    const vecHits = await recall(db, llm, 'zzz', {
      mode: 'vec',
      limit: 5,
      query: { vec: LQ, space: 'local', model: customModel },
    });
    const vecTarget = vecHits.find((h) => h.contentId === target.contentId);
    assert.ok(vecTarget?.distance !== undefined);
    assert.ok(
      Math.abs(vecTarget.distance - 0.25) < 0.02,
      `expected ~0.25 with scale=200, got ${vecTarget.distance}`,
    );

    // 2. directVecDistances in hybrid mode (outside top-2 KNN) uses scale=200 so 0.25 > 0.15 is dropped
    const hybridDropped = await recall(db, llm, 'spelt baguette', {
      mode: 'hybrid',
      limit: 2,
      maxDistance: 0.15,
      lexMaxDistance: 0.15,
      lexMatch: 'any',
      query: { vec: LQ, space: 'local', model: customModel },
    });
    assert.equal(
      hybridDropped.some((h) => h.contentId === target.contentId),
      false,
      'directVecDistances with scale=200 sees ~0.25 > 0.15 (would falsely pass at default scale=600 -> 0.083)',
    );

    // 3. Raising lexMaxDistance to 0.30 recovers it with true distance ~0.25
    const hybridKept = await recall(db, llm, 'spelt baguette', {
      mode: 'hybrid',
      limit: 2,
      maxDistance: 0.15,
      lexMaxDistance: 0.3,
      lexMatch: 'any',
      query: { vec: LQ, space: 'local', model: customModel },
    });
    const keptTarget = hybridKept.find((h) => h.contentId === target.contentId);
    assert.ok(keptTarget?.distance !== undefined);
    assert.ok(
      Math.abs(keptTarget.distance - 0.25) < 0.02,
      `expected ~0.25 from directVecDistances, got ${keptTarget.distance}`,
    );
  } finally {
    delete LOCAL_VEC_SCALES[customModel];
    closeDb(db);
  }
});
