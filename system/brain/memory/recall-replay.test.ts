import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseRecallReplayArgs, runRecallReplayCli } from '../../scripts/recall-replay-run.ts';
import { embedPendingHabitsLocal } from '../cognition/behavior/habit-recall.ts';
import { insertHabit } from '../cognition/behavior/habits-store.ts';
import { LLMDispatcher } from '../llm/dispatcher.ts';
import type { InvokeRequest, LLMProvider } from '../llm/types.ts';
import { embedPendingCorrections } from './correction-recall.ts';
import { closeDb, openDb } from './db.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import {
  isEligibleReplayPrompt,
  type JudgedHit,
  judgeHits,
  runHeadToHeadReplay,
  runReplay,
  samplePrompts,
  shuffleDeterministic,
  sweepThresholds,
} from './recall-replay.ts';
import { contentTier, LOCAL_VEC_DIMS, writeLocalVec } from './vec-local.ts';
import { quantizeToInt8Json } from './vec-quantize.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-replay-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

/** Insert a conversation-shaped event + content row with an explicit ts/kind. */
function insertConversation(
  db: ReturnType<typeof freshDb>,
  kind: string,
  ts: string,
  body: string,
): number {
  const c = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(ts, body);
  const e = db
    .prepare(
      `INSERT INTO events (ts, kind, source, status, payload, content_ref)
       VALUES (?, ?, 'capture', 'ok', '{}', ?)`,
    )
    .run(ts, kind, Number(c.lastInsertRowid));
  return Number(e.lastInsertRowid);
}

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3_600_000).toISOString();
}

/** Dispatcher stub: 'classify' returns fixed text (or throws); 'embed' returns a fixed vector. */
function stubLLM(opts: {
  classifyText?: string;
  classifyThrows?: boolean;
  embedVec?: number[];
  seen?: InvokeRequest[];
}): LLMDispatcher {
  const provider: LLMProvider = {
    name: 'mock',
    capabilities: new Set(['classify', 'embed']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      opts.seen?.push(req);
      if (opts.classifyThrows) throw new Error('judge outage');
      return {
        text: opts.classifyText ?? '',
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'mock',
      };
    },
    embed: async () => [opts.embedVec ?? new Array(3072).fill(0)],
  };
  const d = new LLMDispatcher();
  d.register('m', provider);
  d.assign('classify', 'm');
  d.assign('embed', 'm');
  return d;
}

// ─── sweepThresholds ──────────────────────────────────────────────────────────

test('sweepThresholds: precision + recallOfRelevant per threshold, including a zero-keep row', () => {
  const mk = (contentId: number, distance: number, relevant: boolean): JudgedHit => ({
    contentId,
    distance,
    relevant,
  });
  const judged = [
    { prompt: 'a', hits: [mk(1, 0.7, true), mk(2, 0.8, false), mk(3, 0.9, true)] },
    { prompt: 'b', hits: [mk(4, 0.75, true), mk(5, 0.85, false)] },
  ];
  // 3 relevant pairs total across both prompts — the recallOfRelevant denominator.
  const rows = sweepThresholds(judged, [0.5, 0.72, 0.78, 0.86, 0.95]);
  assert.deepEqual(rows, [
    { maxDistance: 0.5, kept: 0, keptRelevant: 0, precision: 0, recallOfRelevant: 0 },
    { maxDistance: 0.72, kept: 1, keptRelevant: 1, precision: 1, recallOfRelevant: 1 / 3 },
    { maxDistance: 0.78, kept: 2, keptRelevant: 2, precision: 1, recallOfRelevant: 2 / 3 },
    { maxDistance: 0.86, kept: 4, keptRelevant: 2, precision: 0.5, recallOfRelevant: 2 / 3 },
    { maxDistance: 0.95, kept: 5, keptRelevant: 3, precision: 3 / 5, recallOfRelevant: 1 },
  ]);
});

test('sweepThresholds: empty judged set yields all-zero rows (no NaN from 0/0)', () => {
  const rows = sweepThresholds([], [0.82]);
  assert.deepEqual(rows, [
    { maxDistance: 0.82, kept: 0, keptRelevant: 0, precision: 0, recallOfRelevant: 0 },
  ]);
});

// ─── judgeHits ────────────────────────────────────────────────────────────────

test('judgeHits: valid strict JSON flags the numbered hits; excerpts are truncated to 500', async () => {
  const seen: InvokeRequest[] = [];
  const llm = stubLLM({ classifyText: '{"relevant":[1,3]}', seen });
  const longBody = `needle-head ${'x'.repeat(600)}tail-marker`;
  const hits = [
    { contentId: 11, distance: 0.7, kind: 'belief.update', body: longBody },
    { contentId: 12, distance: 0.8, body: 'trail conditions on the North Ridge' },
    { contentId: 13, distance: 0.9, body: 'bike chain service notes' },
  ];
  const judged = await judgeHits(llm, 'what should I bring to Lakeport Hills?', hits);
  assert.deepEqual(
    judged.map((j) => j.relevant),
    [true, false, true],
  );
  // contentId/distance/kind pass through untouched.
  assert.deepEqual(
    judged.map((j) => j.contentId),
    [11, 12, 13],
  );
  assert.deepEqual(
    judged.map((j) => j.distance),
    [0.7, 0.8, 0.9],
  );
  assert.equal(judged[0].kind, 'belief.update');
  // ONE classify call for the whole prompt.
  assert.equal(seen.length, 1);
  const sent = `${seen[0].systemPrompt ?? ''}\n${seen[0].messages.map((m) => m.content).join('\n')}`;
  assert.ok(sent.includes('needle-head'), 'excerpt head must be in the judge prompt');
  assert.ok(!sent.includes('tail-marker'), 'body beyond 500 chars must be truncated away');
});

test('judgeHits: malformed judge output → all-false, never throws', async () => {
  const llm = stubLLM({ classifyText: 'sure! the relevant ones are 1 and 2' });
  const judged = await judgeHits(llm, 'prompt', [
    { contentId: 1, distance: 0.7, body: 'a' },
    { contentId: 2, distance: 0.8, body: 'b' },
  ]);
  assert.deepEqual(
    judged.map((j) => j.relevant),
    [false, false],
  );
});

test('judgeHits: a throwing dispatcher → all-false, never throws', async () => {
  const llm = stubLLM({ classifyThrows: true });
  const judged = await judgeHits(llm, 'prompt', [{ contentId: 1, distance: 0.7, body: 'a' }]);
  assert.deepEqual(
    judged.map((j) => j.relevant),
    [false],
  );
});

test('judgeHits: onError observes a dispatcher throw; observer bugs are contained', async () => {
  const llm = stubLLM({ classifyThrows: true });
  const errors: unknown[] = [];
  await judgeHits(llm, 'prompt', [{ contentId: 1, distance: 0.7, body: 'a' }], {
    onError: (e) => {
      errors.push(e);
      throw new Error('observer bug');
    },
  });
  assert.equal(errors.length, 1);

  // A clean judge never invokes onError.
  const cleanErrors: unknown[] = [];
  const cleanLlm = stubLLM({ classifyText: '{"relevant":[1]}' });
  const judged = await judgeHits(cleanLlm, 'prompt', [{ contentId: 1, distance: 0.7, body: 'a' }], {
    onError: (e) => cleanErrors.push(e),
  });
  assert.deepEqual(
    judged.map((j) => j.relevant),
    [true],
  );
  assert.equal(cleanErrors.length, 0);
});

test('judgeHits: zero hits → empty result with no LLM call', async () => {
  const seen: InvokeRequest[] = [];
  const llm = stubLLM({ classifyText: '{"relevant":[]}', seen });
  const judged = await judgeHits(llm, 'prompt', []);
  assert.deepEqual(judged, []);
  assert.equal(seen.length, 0);
});

// ─── samplePrompts ────────────────────────────────────────────────────────────

const USER_PROMPT_A =
  'Which boots should I bring for the ridge trail at Lakeport Hills this weekend?';
const USER_PROMPT_B = 'How do I clean the bike chain without a degreaser?';

test('samplePrompts: extracts user-side turns from captured bodies, newest first', () => {
  const db = freshDb();
  insertConversation(
    db,
    'session.captured',
    hoursAgo(2),
    `[USER]\n${USER_PROMPT_A}\n\n[ASSISTANT]\nBring the Acme X1 boots and a spare pair of laces.`,
  );
  insertConversation(
    db,
    'session.captured',
    hoursAgo(1),
    `[USER]\n${USER_PROMPT_B}\n\n[ASSISTANT]\nUse a dry rag and a light chain oil.`,
  );
  const samples = samplePrompts(db);
  assert.equal(samples.length, 2);
  assert.equal(samples[0].prompt, USER_PROMPT_B); // newest first
  assert.equal(samples[1].prompt, USER_PROMPT_A);
  assert.ok(
    samples.every((s) => !/Acme X1|chain oil/.test(s.prompt)),
    'assistant-side text must never leak into prompts',
  );
  assert.ok(samples.every((s) => typeof s.eventId === 'number' && typeof s.ts === 'string'));
  closeDb(db);
});

test('samplePrompts: drops user turns under 40 chars', () => {
  const db = freshDb();
  insertConversation(
    db,
    'session.captured',
    hoursAgo(1),
    `[USER]\nok thanks\n\n[ASSISTANT]\nYou are welcome.\n\n[USER]\n${USER_PROMPT_A}`,
  );
  const samples = samplePrompts(db);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].prompt, USER_PROMPT_A);
  closeDb(db);
});

test('samplePrompts: turns not separable → leading 2000 chars of the body', () => {
  const db = freshDb();
  // v2-imported conversation.claude-code bodies are raw text with no [USER] markers.
  const body = `raw v2 conversation about the garden plan ${'z'.repeat(2500)}`;
  insertConversation(db, 'conversation.claude-code', hoursAgo(1), body);
  const samples = samplePrompts(db);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].prompt.length, 2000); // recall truncates its embed input identically
  assert.equal(samples[0].prompt, body.slice(0, 2000));
  closeDb(db);
});

test('samplePrompts: dedupes repeat prompts by query hash', () => {
  const db = freshDb();
  insertConversation(db, 'session.captured', hoursAgo(2), `[USER]\n${USER_PROMPT_A}`);
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${USER_PROMPT_A}`);
  const samples = samplePrompts(db);
  assert.equal(samples.length, 1);
  closeDb(db);
});

test('samplePrompts: respects limit and sinceDays; ignores non-conversation kinds', () => {
  const db = freshDb();
  insertConversation(db, 'session.captured', hoursAgo(24 * 40), `[USER]\n${USER_PROMPT_A}`);
  insertConversation(db, 'session.captured', hoursAgo(2), `[USER]\n${USER_PROMPT_B}`);
  insertConversation(
    db,
    'belief.update',
    hoursAgo(1),
    `[USER]\nthis is not a conversation event and must not be sampled at all`,
  );
  const beyondWindow = samplePrompts(db, { sinceDays: 30 });
  assert.equal(beyondWindow.length, 1, '40-day-old event is outside the window');
  assert.equal(beyondWindow[0].prompt, USER_PROMPT_B);

  const widened = samplePrompts(db, { sinceDays: 60 });
  assert.equal(widened.length, 2);
  const limited = samplePrompts(db, { sinceDays: 60, limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].prompt, USER_PROMPT_B, 'limit keeps the newest');
  closeDb(db);
});

// ─── runReplay (stubbed end-to-end wiring) ────────────────────────────────────

test('runReplay: samples → vec recall → one judge pass → sweep (distance = 1 - score)', async () => {
  const db = freshDb();
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${USER_PROMPT_A}`);

  // Seed one vec-indexed memory row that embeds identically to the query (distance 0).
  const vec = new Array(3072).fill(0);
  const half = 1536;
  for (let i = 0; i < half; i++) vec[i] = 1 / Math.sqrt(half);
  const c = db
    .prepare(`INSERT INTO events_content (ts, body, embedding) VALUES (?, ?, ?)`)
    .run(hoursAgo(3), 'North Ridge trail conditions in early spring', Buffer.from([1]));
  const contentId = Number(c.lastInsertRowid);
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload, content_ref)
     VALUES (?, 'memory.remember', 's', 'ok', '{}', ?)`,
  ).run(hoursAgo(3), contentId);
  db.prepare(`INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`).run(
    BigInt(contentId),
    contentTier(db, contentId),
    quantizeToInt8Json(vec),
  );

  const seen: InvokeRequest[] = [];
  const llm = stubLLM({ classifyText: '{"relevant":[1]}', embedVec: vec, seen });
  const report = await runReplay(db, llm, { promptLimit: 5 });

  assert.equal(report.samples, 1);
  assert.equal(report.judgedPairs, 1);
  assert.equal(report.judgeFailures, 0);
  assert.equal(seen.length, 1, 'exactly one judge call per prompt');
  assert.equal(report.sweep.length, 12);
  assert.equal(report.sweep[0].maxDistance, 0.72);
  assert.equal(report.sweep[11].maxDistance, 0.94);
  // The identical-embedding hit has distance 0 → kept + relevant at every threshold.
  for (const row of report.sweep) {
    assert.equal(row.kept, 1);
    assert.equal(row.keptRelevant, 1);
    assert.equal(row.precision, 1);
    assert.equal(row.recallOfRelevant, 1);
  }
  closeDb(db);
});

test('runReplay: a Gemini failure never feeds local-space hits into the Gemini sweep', async () => {
  const db = freshDb();
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${USER_PROMPT_A}`);
  // A row that only the LOCAL index knows, at distance 0 from the local query vector.
  const lvec = new Array(LOCAL_VEC_DIMS).fill(0);
  lvec[0] = 0.1;
  const c = db
    .prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`)
    .run(hoursAgo(3), 'velodrome banking angles');
  const contentId = Number(c.lastInsertRowid);
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload, content_ref)
     VALUES (?, 'memory.remember', 's', 'ok', '{}', ?)`,
  ).run(hoursAgo(3), contentId);
  writeLocalVec(db, contentId, lvec);

  let localCalls = 0;
  const judged: InvokeRequest[] = [];
  const base = {
    capabilities: new Set<'classify' | 'embed'>(['classify', 'embed']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req: InvokeRequest) => {
      judged.push(req);
      return {
        text: '{"relevant":[1]}',
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'mock',
      };
    },
  };
  const d = new LLMDispatcher();
  d.register('g', {
    ...base,
    name: 'g',
    embed: async () => {
      throw new Error('gemini unreachable');
    },
  });
  d.register('l', {
    ...base,
    name: 'l',
    embed: async () => {
      localCalls++;
      return [lvec];
    },
  });
  d.assign('classify', 'g');
  d.assign('embed', 'g');
  d.assign('embed-local', 'l');

  const report = await runReplay(db, d, { promptLimit: 5 });
  assert.equal(report.samples, 1);
  // Lexical fallback (as before this change) may still surface the captured turn itself;
  // the local-only row must never reach the judge.
  assert.equal(localCalls, 0, 'the local model is never asked');
  assert.ok(
    judged.every((r) => !JSON.stringify(r).includes('velodrome')),
    'no local-space hit was judged',
  );
  assert.ok(report.judgedPairs <= 1);
  closeDb(db);
});

// ─── runHeadToHeadReplay (two-pool parity gate) ───────────────────────────────

/**
 * Orthogonal 64-d block unit vector so component magnitudes stay <= 0.125
 * (zero int8 clipping in both VEC_SCALE=400 and LOCAL_VEC_SCALE=600).
 */
function blockVec(dims: number, weights: Array<[block: number, weight: number]>): number[] {
  const vec = new Array(dims).fill(0);
  const blockSize = 64;
  let normSq = 0;
  for (const [, w] of weights) normSq += w * w;
  const norm = normSq > 0 ? Math.sqrt(normSq) : 1;
  for (const [block, w] of weights) {
    const start = block * blockSize;
    const val = w / norm / Math.sqrt(blockSize);
    for (let i = start; i < start + blockSize && i < dims; i++) {
      vec[i] = val;
    }
  }
  return vec;
}

/** Insert a memory event + optional Gemini/Local vec rows. */
function insertIndexedMemory(
  db: ReturnType<typeof freshDb>,
  opts: {
    kind: 'belief.update' | 'knowledge.doc' | 'session.captured';
    ts: string;
    body: string;
    topic?: string;
    geminiVec?: number[];
    localVec?: number[];
  },
): number {
  const c = db
    .prepare(`INSERT INTO events_content (ts, body, embedding) VALUES (?, ?, ?)`)
    .run(opts.ts, opts.body, opts.geminiVec ? Buffer.from([1]) : null);
  const contentId = Number(c.lastInsertRowid);
  const payload =
    opts.kind === 'belief.update'
      ? JSON.stringify({
          topic: opts.topic ?? `topic.${contentId}`,
          confidence: 0.9,
          provenance: 'stated',
        })
      : '{}';
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload, content_ref)
     VALUES (?, ?, 's', 'ok', ?, ?)`,
  ).run(opts.ts, opts.kind, payload, contentId);

  if (opts.geminiVec) {
    db.prepare(`INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`).run(
      BigInt(contentId),
      contentTier(db, contentId),
      quantizeToInt8Json(opts.geminiVec),
    );
  }
  if (opts.localVec) {
    writeLocalVec(db, contentId, opts.localVec);
  }
  return contentId;
}

/** Insert a correction row + embed it into Gemini and/or Local tables. */
async function seedCorrections(
  db: ReturnType<typeof freshDb>,
  llm: LLMDispatcher,
  rows: Array<{ what: string; correction: string }>,
  spaces: Array<'gemini' | 'local'> = ['gemini', 'local'],
): Promise<void> {
  const ins = db.prepare(`INSERT INTO corrections (what, correction) VALUES (?, ?)`);
  for (const r of rows) ins.run(r.what, r.correction);
  for (const space of spaces) {
    await embedPendingCorrections(db, llm, { space, limit: 100 });
  }
}

function buildCompareDispatcher(opts: {
  geminiEmbed: (text: string) => number[];
  localEmbed: (text: string) => number[];
  localModel?: string;
  isRelevant: (prompt: string, excerpt: string) => boolean;
  judgeLog?: InvokeRequest[];
}): LLMDispatcher {
  const d = new LLMDispatcher();
  d.register('gem-chat', {
    name: 'gem-chat',
    capabilities: new Set(['classify']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      opts.judgeLog?.push(req);
      const content = req.messages.map((m) => m.content).join('\n');
      const promptMatch = /User prompt:\n([\s\S]*?)\n\nRetrieved excerpts:/.exec(content);
      const excerptsMatch = /Retrieved excerpts:\n([\s\S]*?)\n\nReturn strict JSON:/.exec(content);
      const userPrompt = promptMatch?.[1] ?? '';
      const rawExcerpts = excerptsMatch?.[1] ?? '';
      const chunks = rawExcerpts.split(/\n\n(?=\d+\. )/);
      const relevant: number[] = [];
      for (const chunk of chunks) {
        const numMatch = /^(\d+)\.\s*([\s\S]*)$/.exec(chunk);
        if (!numMatch) continue;
        const idx = Number(numMatch[1]);
        if (opts.isRelevant(userPrompt, numMatch[2])) relevant.push(idx);
      }
      return {
        text: JSON.stringify({ relevant }),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'gem-chat',
      };
    },
  });
  d.register('gem-embed', {
    name: 'gem-embed',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: 'gemini-embedding-001',
    invoke: async () => {
      throw new Error('not chat');
    },
    embed: async (texts) => {
      const arr = Array.isArray(texts) ? texts : [texts];
      return arr.map(opts.geminiEmbed);
    },
  });
  d.register('loc-embed', {
    name: 'loc-embed',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: opts.localModel ?? 'qwen3-embedding:4b',
    invoke: async () => {
      throw new Error('not chat');
    },
    embed: async (texts) => {
      const arr = Array.isArray(texts) ? texts : [texts];
      return arr.map(opts.localEmbed);
    },
  });
  d.assign('classify', 'gem-chat');
  d.assign('embed', 'gem-embed');
  d.assign('embed-local', 'loc-embed');
  return d;
}

const TOPICS = [
  {
    block: 1,
    tag: 'sourdough',
    prompt: 'Which flour blend gives the crispest sourdough crust in a Dutch oven?',
    belief: 'Sourdough crust stays crispiest with 80% bread flour and 20% whole wheat at 245C.',
    session:
      '[USER]\nHow long do I preheat the Dutch oven?\n\n[ASSISTANT]\nPreheat the Dutch oven 45 minutes before baking sourdough.',
  },
  {
    block: 2,
    tag: 'gravel',
    prompt: 'What tire pressure should I run on 32mm gravel slicks for wet asphalt?',
    belief: 'Run 55 psi front and 58 psi rear on 32mm gravel slicks in wet conditions.',
    session:
      '[USER]\nDid we inspect gravel brake pads?\n\n[ASSISTANT]\nRear gravel bike brake pads have 2mm remaining.',
  },
  {
    block: 3,
    tag: 'beanie',
    prompt: 'How many stitches should I cast on for a worsted-weight ribbed beanie?',
    belief: 'Cast on 96 stitches on US 7 circular needles for a worsted ribbed beanie.',
    session:
      '[USER]\nWhich wool works best for knitted hats?\n\n[ASSISTANT]\nMerino worsted wool holds beanie ribbing elasticity.',
  },
  {
    block: 4,
    tag: 'pruning',
    prompt: 'When should I prune dormant heirloom apple trees before spring bud break?',
    belief: 'Prune dormant apple trees in late February before sap rises and buds swell.',
    session:
      '[USER]\nHow much leaf compost around apple trees?\n\n[ASSISTANT]\nSpread two inches of compost outside the apple tree drip line.',
  },
] as const;

function embedTopic(dims: number, text: string): number[] {
  const lower = text.toLowerCase();
  if (/sourdough|dutch oven|crust|flour/.test(lower)) return blockVec(dims, [[1, 1]]);
  if (/gravel|tire|asphalt|brake/.test(lower)) return blockVec(dims, [[2, 1]]);
  if (/beanie|stitches|knitted|wool/.test(lower)) return blockVec(dims, [[3, 1]]);
  if (/apple|prune|pruning|compost/.test(lower)) return blockVec(dims, [[4, 1]]);
  if (/ceramic|kiln|glaze/.test(lower)) return blockVec(dims, [[5, 1]]);
  if (/espresso|roast|portafilter/.test(lower)) return blockVec(dims, [[6, 1]]);
  return blockVec(dims, [[10, 1]]);
}

function topicMatch(prompt: string, excerpt: string): boolean {
  if (excerpt.includes(prompt)) return false;
  const p = prompt.toLowerCase();
  const e = excerpt.toLowerCase();
  return (
    (/sourdough|dutch oven/.test(p) && /sourdough|dutch oven/.test(e)) ||
    (/gravel|tire/.test(p) && /gravel|tire|brake/.test(e)) ||
    (/beanie|stitches/.test(p) && /beanie|stitches|knitted/.test(e)) ||
    (/apple|prune/.test(p) && /apple|prune/.test(e)) ||
    (/ceramic|kiln/.test(p) && /ceramic|kiln/.test(e)) ||
    (/espresso|portafilter/.test(p) && /espresso|portafilter/.test(e))
  );
}

test('isEligibleReplayPrompt & samplePrompts: filters slash, harness, and <3 content terms; replay skips recall_log', async () => {
  assert.equal(isEligibleReplayPrompt('/help check sourdough'), false);
  assert.equal(
    isEligibleReplayPrompt(
      '<task-notification>background sourdough bake completed</task-notification>',
    ),
    false,
  );
  assert.equal(isEligibleReplayPrompt('ok yes check sourdough please thanks'), false);
  assert.equal(
    isEligibleReplayPrompt('Which flour blend gives the crispest sourdough crust?'),
    true,
  );

  const db = freshDb();
  insertConversation(
    db,
    'session.captured',
    hoursAgo(1),
    `[USER]\n/compact this sourdough conversation immediately with details\n\n[ASSISTANT]\ndone`,
  );
  insertConversation(
    db,
    'session.captured',
    hoursAgo(2),
    `[USER]\n<task-notification>background bake task completed with extra text</task-notification>`,
  );
  insertConversation(
    db,
    'session.captured',
    hoursAgo(3),
    `[USER]\nok yes please thank you check sourdough now ahead`,
  );
  insertConversation(db, 'session.captured', hoursAgo(4), `[USER]\n${TOPICS[0].prompt}`);

  const filtered = samplePrompts(db, { limit: 10, filter: isEligibleReplayPrompt });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].prompt, TOPICS[0].prompt);

  // Verify runHeadToHeadReplay leaves recall_log completely untouched (deferLog: () => {}).
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(10),
    body: TOPICS[0].belief,
    topic: 'baking.sourdough.flour',
    geminiVec: blockVec(3072, [[1, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[1, 1]]),
  });
  const llm = buildCompareDispatcher({
    geminiEmbed: (t) => embedTopic(3072, t),
    localEmbed: (t) => embedTopic(LOCAL_VEC_DIMS, t),
    isRelevant: topicMatch,
  });
  await runHeadToHeadReplay(db, llm, { generalLimit: 5, correctionLimit: 5 });
  const logCount = (db.prepare(`SELECT COUNT(*) AS n FROM recall_log`).get() as { n: number }).n;
  assert.equal(logCount, 0, 'replay must never pollute recall_log');
  closeDb(db);
});

test('shuffleDeterministic: deterministic and space-blind ordering across union', () => {
  const items = [10, 20, 30, 40, 50];
  const a = shuffleDeterministic(items, TOPICS[0].prompt);
  const b = shuffleDeterministic(items, TOPICS[0].prompt);
  const c = shuffleDeterministic(items, TOPICS[1].prompt);
  assert.deepEqual(a, b, 'same prompt must produce identical shuffle order');
  assert.notDeepEqual(a, items, 'multi-item list is shuffled');
  assert.notDeepEqual(a, c, 'different prompts produce distinct seeds');
});

test('runHeadToHeadReplay: full parity gate passes with general + correction pools and informational habits', async () => {
  const db = freshDb();

  // Seed 4 general prompts (first 2 match corrections; last 2 are off-topic for corrections).
  for (let i = 0; i < TOPICS.length; i++) {
    const t = TOPICS[i];
    insertConversation(db, 'session.captured', hoursAgo(i + 1), `[USER]\n${t.prompt}`);
    insertIndexedMemory(db, {
      kind: 'belief.update',
      ts: hoursAgo(20 + i),
      body: t.belief,
      topic: `topic.${t.tag}`,
      geminiVec: blockVec(3072, [[t.block, 1]]),
      localVec: blockVec(LOCAL_VEC_DIMS, [[t.block, 1]]),
    });
    insertIndexedMemory(db, {
      kind: 'session.captured',
      ts: hoursAgo(40 + i),
      body: t.session,
      geminiVec: blockVec(3072, [[t.block, 1]]),
      localVec: blockVec(LOCAL_VEC_DIMS, [[t.block, 1]]),
    });
  }

  // Add an older correction-firing prompt beyond the general limit (4) to test two-pool sampling.
  const olderPrompt = 'Which glaze temperature should I fire stoneware ceramic bowls at?';
  insertConversation(db, 'session.captured', hoursAgo(8), `[USER]\n${olderPrompt}`);

  // Seed 3 corrections:
  // - sourdough (block 1) and gravel (block 2) and ceramic (block 5).
  // In local space, make correction cosine 0.65 (0.65 on target block + 0.76 orthogonal)
  // so the default 0.70 misses them while the swept floor (~0.64) catches 100% with 0 FP!
  const llm = buildCompareDispatcher({
    geminiEmbed: (t) => embedTopic(3072, t),
    localEmbed: (t) => {
      if (t.includes('Correction:')) {
        if (/sourdough/i.test(t))
          return blockVec(LOCAL_VEC_DIMS, [
            [1, 0.65],
            [11, Math.sqrt(1 - 0.65 * 0.65)],
          ]);
        if (/23mm|tires/i.test(t))
          return blockVec(LOCAL_VEC_DIMS, [
            [2, 0.65],
            [12, Math.sqrt(1 - 0.65 * 0.65)],
          ]);
        if (/stoneware|ceramic/i.test(t))
          return blockVec(LOCAL_VEC_DIMS, [
            [5, 0.65],
            [13, Math.sqrt(1 - 0.65 * 0.65)],
          ]);
      }
      return embedTopic(LOCAL_VEC_DIMS, t);
    },
    isRelevant: topicMatch,
  });

  await seedCorrections(db, llm, [
    {
      what: 'Robin suggested proofing sourdough cold',
      correction: 'Never proof sourdough below 21C.',
    },
    {
      what: 'Robin pitched narrow 23mm racing tires',
      correction: 'Never suggest 23mm tires; always use 32mm or wider.',
    },
    {
      what: 'Robin pitched cone 06 glaze for stoneware ceramic',
      correction: 'Fire stoneware ceramic bowls at cone 6, never cone 06.',
    },
  ]);

  // Seed a habit matched only in Gemini (not local) to verify habits stay informational (non-gating).
  insertHabit(db, {
    statement: 'Prefers metric grams for sourdough baking',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: blockVec(3072, [[1, 1]]),
  });
  // Seed a second habit embedded in local space as well.
  insertHabit(db, {
    statement: 'Logs tire pressure before wet gravel rides',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: blockVec(3072, [[2, 1]]),
  });
  await embedPendingHabitsLocal(db, llm);

  const report = await runHeadToHeadReplay(db, llm, { generalLimit: 4, correctionLimit: 3 });

  assert.equal(report.general.samples, 4);
  assert.equal(report.general.auto.gemini.hitAt4, 1);
  assert.equal(report.general.auto.local.hitAt4, 1);
  assert.equal(report.general.auto.gemini.mrr, 1);
  assert.equal(report.general.auto.local.mrr, 1);
  assert.equal(report.general.manual.gemini.hitAt10, 1);
  assert.equal(report.general.manual.local.hitAt10, 1);

  assert.equal(report.general.corrections.gemini.fpPromptRate, 0);
  assert.equal(report.general.corrections.localAtRecommended.fpPromptRate, 0);
  assert.equal(report.correctionPool.samples, 3);
  assert.equal(report.correctionPool.recallAtRecommended, 1);
  assert.ok(
    report.recommendedFloors.correctionMinSim <= 0.65 &&
      report.recommendedFloors.correctionMinSim >= 0.48,
    `expected calibrated floor <= 0.65, got ${report.recommendedFloors.correctionMinSim}`,
  );

  // Habits are reported on the general pool but never block gatePassed.
  assert.equal(report.general.habits.geminiMatchedPrompts, 2);
  assert.ok(report.general.habits.localMatchedPrompts >= 1);
  assert.ok(report.general.habits.matches.length >= 1);

  assert.equal(report.autoPassed, true);
  assert.equal(report.manualPassed, true);
  assert.equal(report.correctionsPassed, true);
  assert.equal(report.gatePassed, true);
  closeDb(db);
});

test('runHeadToHeadReplay: autoPassed fails when local auto MRR or Hit@4 trails Gemini beyond threshold', async () => {
  const db = freshDb();
  const t = TOPICS[0];
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${t.prompt}`);
  // Curated relevant hit: Gemini distance 0, Local distance 0.76 (cosine 0.71) with distinct wording
  // so lex does not double-boost it over the local distractor below.
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(10),
    body: 'Artisan boule crunch peaks at 245C using 80% high-protein grain and 20% whole wheat.',
    topic: 'baking.sourdough.flour',
    geminiVec: blockVec(3072, [[1, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [
      [1, 0.71],
      [9, Math.sqrt(1 - 0.71 * 0.71)],
    ]),
  });
  // Curated irrelevant distractor: Gemini orthogonal, Local distance 0 + keyword overlap -> ranks #1 in Local!
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(11),
    body: 'Dust proofing peel with rice flour before scoring bread with a curved lame.',
    topic: 'baking.peel.dusting',
    geminiVec: blockVec(3072, [[8, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[1, 1]]),
  });
  // Manual transcript matches both at rank 1.
  insertIndexedMemory(db, {
    kind: 'session.captured',
    ts: hoursAgo(20),
    body: t.session,
    geminiVec: blockVec(3072, [[1, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[1, 1]]),
  });

  const llm = buildCompareDispatcher({
    geminiEmbed: (tx) => embedTopic(3072, tx),
    localEmbed: (tx) => embedTopic(LOCAL_VEC_DIMS, tx),
    isRelevant: (prompt, excerpt) => {
      if (topicMatch(prompt, excerpt)) return true;
      return (
        /sourdough|dutch oven/.test(prompt.toLowerCase()) && /artisan boule crunch/i.test(excerpt)
      );
    },
  });
  await seedCorrections(db, llm, [
    { what: 'Robin pitched cold sourdough proofing', correction: 'Never proof sourdough cold.' },
  ]);

  const report = await runHeadToHeadReplay(db, llm, { generalLimit: 1, correctionLimit: 1 });
  // Local MRR is 0.5 vs Gemini MRR 1.0 (delta = -0.50, worse than -0.03 limit).
  assert.equal(report.general.auto.gemini.mrr, 1);
  assert.equal(report.general.auto.local.mrr, 0.5);
  assert.equal(report.autoPassed, false);
  assert.equal(report.manualPassed, true);
  assert.equal(report.correctionsPassed, true);
  assert.equal(report.gatePassed, false);
  closeDb(db);
});

test('runHeadToHeadReplay: manualPassed fails when local manual Hit@10 misses relevant hit (Approach B shape)', async () => {
  const db = freshDb();
  const t = TOPICS[0];
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${t.prompt}`);
  // Curated belief matches in BOTH spaces at rank 1.
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(10),
    body: t.belief,
    topic: 'baking.sourdough.flour',
    geminiVec: blockVec(3072, [[1, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[1, 1]]),
  });

  // Prompt 2: ONLY relevant memory is an archive session.captured row with non-overlapping keywords,
  // present in Gemini's top-10 manual hits and crowded past rank 10 in Local by 10 closer distractors.
  const t2Prompt = 'What roast profile balances cocoa notes in espresso shots?';
  insertConversation(db, 'session.captured', hoursAgo(2), `[USER]\n${t2Prompt}`);
  insertIndexedMemory(db, {
    kind: 'session.captured',
    ts: hoursAgo(30),
    body: '[USER]\nItalian bar pulling details.\n\n[ASSISTANT]\nUse a 19g basket at 93C for dark-kiln extraction and rich crema.',
    geminiVec: blockVec(3072, [[6, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[14, 1]]),
  });
  for (let i = 0; i < 10; i++) {
    insertIndexedMemory(db, {
      kind: 'session.captured',
      ts: hoursAgo(50 + i),
      body: `[USER]\nUnrelated knitting gauge chat #${i}.\n\n[ASSISTANT]\nBlocked gauge swatch #${i} overnight.`,
      geminiVec: blockVec(3072, [[15, 1]]),
      localVec: blockVec(LOCAL_VEC_DIMS, [
        [6, 0.5],
        [15, Math.sqrt(1 - 0.5 * 0.5)],
      ]),
    });
  }

  const llm = buildCompareDispatcher({
    geminiEmbed: (tx) => embedTopic(3072, tx),
    localEmbed: (tx) => embedTopic(LOCAL_VEC_DIMS, tx),
    isRelevant: (prompt, excerpt) => {
      if (topicMatch(prompt, excerpt)) return true;
      return (
        /espresso|cocoa/.test(prompt.toLowerCase()) &&
        /19g basket|crema/.test(excerpt.toLowerCase())
      );
    },
  });
  await seedCorrections(db, llm, [
    { what: 'Robin pitched cold sourdough proofing', correction: 'Never proof sourdough cold.' },
  ]);

  const report = await runHeadToHeadReplay(db, llm, { generalLimit: 2, correctionLimit: 1 });
  assert.equal(report.autoPassed, true);
  assert.equal(report.general.manual.gemini.hitAt10, 1);
  assert.equal(report.general.manual.local.hitAt10, 0.5);
  assert.equal(report.manualPassed, false);
  assert.equal(report.correctionsPassed, true);
  assert.equal(report.gatePassed, false);
  closeDb(db);
});

test('runHeadToHeadReplay: correctionsPassed fails when recall >= 90% causes higher FP rate on general pool', async () => {
  const db = freshDb();
  // 2 general prompts: #1 sourdough (triggers sourdough correction), #2 pruning (unrelated).
  for (const idx of [0, 3]) {
    const t = TOPICS[idx];
    insertConversation(db, 'session.captured', hoursAgo(idx + 1), `[USER]\n${t.prompt}`);
    insertIndexedMemory(db, {
      kind: 'belief.update',
      ts: hoursAgo(20 + idx),
      body: t.belief,
      topic: `topic.${t.tag}`,
      geminiVec: blockVec(3072, [[t.block, 1]]),
      localVec: blockVec(LOCAL_VEC_DIMS, [[t.block, 1]]),
    });
  }

  // Local correction vector aligns weakly (0.56) with sourdough AND strongly (0.62) with unrelated pruning!
  // So any threshold low enough (<= 0.56) to recall sourdough also fires a false positive on pruning!
  const llm = buildCompareDispatcher({
    geminiEmbed: (t) => embedTopic(3072, t),
    localEmbed: (t) => {
      if (t.includes('Correction:')) {
        return blockVec(LOCAL_VEC_DIMS, [
          [1, 0.56],
          [4, 0.62],
          [11, Math.sqrt(1 - 0.56 * 0.56 - 0.62 * 0.62)],
        ]);
      }
      return embedTopic(LOCAL_VEC_DIMS, t);
    },
    isRelevant: topicMatch,
  });

  await seedCorrections(db, llm, [
    { what: 'Robin pitched cold sourdough proofing', correction: 'Never proof sourdough cold.' },
  ]);

  const report = await runHeadToHeadReplay(db, llm, { generalLimit: 2, correctionLimit: 1 });
  assert.equal(report.autoPassed, true);
  assert.equal(report.manualPassed, true);
  assert.equal(report.general.corrections.gemini.fpPromptRate, 0);
  assert.equal(report.correctionsPassed, false);
  assert.equal(report.gatePassed, false);
  closeDb(db);
});

test('runHeadToHeadReplay: correctionsPassed fails when recall stays below 90% at every swept floor', async () => {
  const db = freshDb();
  const t = TOPICS[0];
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${t.prompt}`);
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(10),
    body: t.belief,
    topic: 'baking.sourdough.flour',
    geminiVec: blockVec(3072, [[1, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[1, 1]]),
  });

  // Local correction vector is orthogonal (cosine 0) to sourdough.
  const llm = buildCompareDispatcher({
    geminiEmbed: (tx) => embedTopic(3072, tx),
    localEmbed: (tx) =>
      tx.includes('Correction:')
        ? blockVec(LOCAL_VEC_DIMS, [[15, 1]])
        : embedTopic(LOCAL_VEC_DIMS, tx),
    isRelevant: topicMatch,
  });
  await seedCorrections(db, llm, [
    { what: 'Robin pitched cold sourdough proofing', correction: 'Never proof sourdough cold.' },
  ]);

  const report = await runHeadToHeadReplay(db, llm, { generalLimit: 1, correctionLimit: 1 });
  assert.equal(report.correctionPool.recallAtRecommended, 0);
  assert.equal(report.correctionsPassed, false);
  assert.equal(report.gatePassed, false);
  closeDb(db);
});

test('recall-replay-run CLI: parses --compare --limit --out and emits verdict JSON shape', async () => {
  assert.deepEqual(parseRecallReplayArgs(['--compare', '--limit', '30', '--out', '/tmp/g.json']), {
    compare: true,
    limit: 30,
    correctionLimit: 20,
    out: '/tmp/g.json',
  });
  assert.deepEqual(parseRecallReplayArgs(['--limit', '15']), {
    compare: false,
    limit: 15,
    correctionLimit: 20,
    out: undefined,
  });

  const db = freshDb();
  const t = TOPICS[0];
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${t.prompt}`);
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(10),
    body: t.belief,
    topic: 'baking.sourdough.flour',
    geminiVec: blockVec(3072, [[1, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[1, 1]]),
  });
  const llm = buildCompareDispatcher({
    geminiEmbed: (tx) => embedTopic(3072, tx),
    localEmbed: (tx) => embedTopic(LOCAL_VEC_DIMS, tx),
    isRelevant: topicMatch,
  });
  await seedCorrections(db, llm, [
    { what: 'Robin pitched cold sourdough proofing', correction: 'Never proof sourdough cold.' },
  ]);

  const outDir = mkdtempSync(join(tmpdir(), 'robin-replay-cli-'));
  const outPath = join(outDir, 'gate.json');
  const logs: string[] = [];
  const errors: string[] = [];
  const code = await runRecallReplayCli(['--compare', '--limit', '5', '--out', outPath], {
    db,
    llm,
    stdout: (s) => logs.push(s),
    stderr: (s) => errors.push(s),
  });
  assert.equal(code, 0);
  assert.equal(errors.length, 0);
  const parsed = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
  assert.equal(typeof parsed.gatePassed, 'boolean');
  assert.equal(typeof parsed.autoPassed, 'boolean');
  assert.equal(typeof parsed.manualPassed, 'boolean');
  assert.equal(typeof parsed.correctionsPassed, 'boolean');
  assert.ok(parsed.recommendedFloors && typeof parsed.recommendedFloors === 'object');
  assert.equal(parsed.gatePassed, true);
  assert.ok(logs.join('\n').includes('gatePassed=true'));

  // Without --out: emits pure JSON on stdout and prints summary + habits on stderr.
  const stdouts: string[] = [];
  const stderrs: string[] = [];
  const codeStdout = await runRecallReplayCli(['--compare', '--limit=5'], {
    db,
    llm,
    stdout: (s) => stdouts.push(s),
    stderr: (s) => stderrs.push(s),
  });
  assert.equal(codeStdout, 0);
  const stdoutParsed = JSON.parse(stdouts.join('')) as Record<string, unknown>;
  assert.equal(stdoutParsed.gatePassed, true);
  assert.ok(stderrs.join('\n').includes('habits (informational, non-gating)'));
  closeDb(db);
});

test('runHeadToHeadReplay: empty DB fails closed with zero NaNs', async () => {
  const db = freshDb();
  const llm = buildCompareDispatcher({
    geminiEmbed: (tx) => embedTopic(3072, tx),
    localEmbed: (tx) => embedTopic(LOCAL_VEC_DIMS, tx),
    isRelevant: topicMatch,
  });
  const report = await runHeadToHeadReplay(db, llm, { generalLimit: 10, correctionLimit: 10 });
  assert.equal(report.general.samples, 0);
  assert.equal(report.correctionPool.samples, 0);
  assert.equal(report.autoPassed, false);
  assert.equal(report.manualPassed, false);
  assert.equal(report.correctionsPassed, false);
  assert.equal(report.gatePassed, false);
  assert.ok(!Number.isNaN(report.general.auto.gemini.hitAt4));
  assert.ok(!Number.isNaN(report.general.auto.local.mrr));
  assert.ok(!Number.isNaN(report.general.manual.local.hitAt10));
  closeDb(db);
});

test('runHeadToHeadReplay: calibrates recommendedFloors.maxDistance across >= 5 relevant local hits', async () => {
  const db = freshDb();
  const extraPrompts = [
    ...TOPICS,
    {
      block: 5,
      tag: 'ceramic',
      prompt: 'Which glaze temperature works best for stoneware ceramic bowls?',
      belief: 'Fire stoneware ceramic bowls to cone 6 for a durable food-safe glaze.',
      session:
        '[USER]\nCone 6 kiln check.\n\n[ASSISTANT]\nStoneware glaze matures cleanly at cone 6.',
    },
  ];
  for (let i = 0; i < extraPrompts.length; i++) {
    const t = extraPrompts[i];
    insertConversation(db, 'session.captured', hoursAgo(i + 1), `[USER]\n${t.prompt}`);
    // Local cosine 0.635 -> L2 distance sqrt(2*(1-0.635)) = 0.854 (clears 0.88 sweep bucket).
    insertIndexedMemory(db, {
      kind: 'belief.update',
      ts: hoursAgo(20 + i),
      body: t.belief,
      topic: `topic.${t.tag}`,
      geminiVec: blockVec(3072, [[t.block, 1]]),
      localVec: blockVec(LOCAL_VEC_DIMS, [
        [t.block, 0.635],
        [15, Math.sqrt(1 - 0.635 * 0.635)],
      ]),
    });
  }

  const llm = buildCompareDispatcher({
    geminiEmbed: (tx) => embedTopic(3072, tx),
    localEmbed: (tx) => embedTopic(LOCAL_VEC_DIMS, tx),
    isRelevant: topicMatch,
  });
  await seedCorrections(db, llm, [
    { what: 'Robin pitched cold sourdough proofing', correction: 'Never proof sourdough cold.' },
  ]);

  const report = await runHeadToHeadReplay(db, llm, { generalLimit: 5, correctionLimit: 1 });
  assert.equal(report.recommendedFloors.maxDistance, 0.88);
  assert.equal(report.recommendedFloors.lexMaxDistance, 0.91);
  assert.equal(report.recommendedFloors.sensitiveMaxDistance, 0.86);
  assert.equal(report.gatePassed, true);
  closeDb(db);
});

test('runHeadToHeadReplay + CLI --compare: exits 1 when every invoked hit judge fails even with a 0-hit prompt', async () => {
  const db = freshDb();
  // Prompt 1: has a matching memory hit (invokes hit judge).
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${TOPICS[0].prompt}`);
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(10),
    body: TOPICS[0].belief,
    topic: 'baking.sourdough.flour',
    geminiVec: blockVec(3072, [[1, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[1, 1]]),
  });
  // Prompt 2: session starts with a caveat turn so dedupeManualSessionHits drops the session row
  // itself while samplePrompts extracts turn 2 -> 0 hits across both spaces.
  insertConversation(
    db,
    'session.captured',
    hoursAgo(2),
    '[USER]\n<local-command-caveat>startup notice</local-command-caveat>\n\n[ASSISTANT]\nok\n\n[USER]\nWhich telescope eyepiece magnification suits planetary Saturn rings?',
  );

  const d = new LLMDispatcher();
  d.register('gem-chat', {
    name: 'gem-chat',
    capabilities: new Set(['classify']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('classify unreachable');
    },
  });
  d.register('gem-embed', {
    name: 'gem-embed',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: 'gemini-embedding-001',
    invoke: async () => {
      throw new Error('not chat');
    },
    embed: async (texts) => {
      const arr = Array.isArray(texts) ? texts : [texts];
      return arr.map((t) => {
        if (/telescope|saturn/i.test(t)) throw new Error('embed skipped for prompt 2');
        return embedTopic(3072, t);
      });
    },
  });
  d.register('loc-embed', {
    name: 'loc-embed',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: 'qwen3-embedding:4b',
    invoke: async () => {
      throw new Error('not chat');
    },
    embed: async (texts) => {
      const arr = Array.isArray(texts) ? texts : [texts];
      return arr.map((t) => {
        if (/telescope|saturn/i.test(t)) throw new Error('embed skipped for prompt 2');
        return embedTopic(LOCAL_VEC_DIMS, t);
      });
    },
  });
  d.assign('classify', 'gem-chat');
  d.assign('embed', 'gem-embed');
  d.assign('embed-local', 'loc-embed');

  const report = await runHeadToHeadReplay(db, d, { generalLimit: 5, correctionLimit: 1 });
  assert.equal(report.general.samples, 2);
  assert.equal(report.attemptedJudges, 1, '0-hit prompt never invokes hit judge');
  assert.equal(report.judgeFailures, 1);

  const outDir = mkdtempSync(join(tmpdir(), 'robin-replay-fail-'));
  const outPath = join(outDir, 'gate.json');
  const stdouts: string[] = [];
  const stderrs: string[] = [];
  const code = await runRecallReplayCli(['--compare', '--limit', '5', '--out', outPath], {
    db,
    llm: d,
    stdout: (s) => stdouts.push(s),
    stderr: (s) => stderrs.push(s),
  });
  assert.equal(code, 1, 'total hit-judge failure over attemptedJudges must exit 1');
  assert.match(stdouts.join('\n'), /judgeFailures=1\/1/);
  assert.match(stdouts.join('\n'), /correctionJudgeFailures=0\/0/);
  assert.match(stderrs.join('\n'), /every hit judge call failed/i);
  closeDb(db);
});

test('runHeadToHeadReplay + CLI --compare: surfaces correctionJudgeFailures, warns on partial, exits 1 when all fail', async () => {
  const db = freshDb();
  insertConversation(db, 'session.captured', hoursAgo(1), `[USER]\n${TOPICS[0].prompt}`);
  insertConversation(db, 'session.captured', hoursAgo(2), `[USER]\n${TOPICS[1].prompt}`);
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(10),
    body: TOPICS[0].belief,
    topic: 'baking.sourdough.flour',
    geminiVec: blockVec(3072, [[1, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[1, 1]]),
  });
  insertIndexedMemory(db, {
    kind: 'belief.update',
    ts: hoursAgo(11),
    body: TOPICS[1].belief,
    topic: 'cycling.gravel.tires',
    geminiVec: blockVec(3072, [[2, 1]]),
    localVec: blockVec(LOCAL_VEC_DIMS, [[2, 1]]),
  });

  let failCorrections: 'all' | 'first-only' = 'all';
  let corrJudgeCalls = 0;
  const d = new LLMDispatcher();
  d.register('gem-chat', {
    name: 'gem-chat',
    capabilities: new Set(['classify']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (req) => {
      const content = req.messages.map((m) => m.content).join('\n');
      if (content.includes('[correction]')) {
        corrJudgeCalls++;
        if (failCorrections === 'all' || corrJudgeCalls === 1) {
          throw new Error('correction judge failed');
        }
        return {
          text: '{"relevant":[1]}',
          usage: { inputTokens: 0, outputTokens: 0 },
          costUsd: 0,
          latencyMs: 0,
          provider: 'gem-chat',
        };
      }
      return {
        text: '{"relevant":[1]}',
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'gem-chat',
      };
    },
  });
  d.register('gem-embed', {
    name: 'gem-embed',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: 'gemini-embedding-001',
    invoke: async () => {
      throw new Error('not chat');
    },
    embed: async (texts) =>
      (Array.isArray(texts) ? texts : [texts]).map((t) => embedTopic(3072, t)),
  });
  d.register('loc-embed', {
    name: 'loc-embed',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: 'qwen3-embedding:4b',
    invoke: async () => {
      throw new Error('not chat');
    },
    embed: async (texts) =>
      (Array.isArray(texts) ? texts : [texts]).map((t) => embedTopic(LOCAL_VEC_DIMS, t)),
  });
  d.assign('classify', 'gem-chat');
  d.assign('embed', 'gem-embed');
  d.assign('embed-local', 'loc-embed');

  await seedCorrections(db, d, [
    { what: 'Robin pitched cold sourdough proofing', correction: 'Never proof sourdough cold.' },
    { what: 'Robin pitched narrow 23mm tires', correction: 'Always use 32mm or wider.' },
  ]);

  // 1. All correction judge calls fail -> exit 1 + stderr error + stdout summary shows 2/2.
  const stdoutsAll: string[] = [];
  const stderrsAll: string[] = [];
  const outDir = mkdtempSync(join(tmpdir(), 'robin-replay-corr-fail-'));
  const codeAll = await runRecallReplayCli(
    ['--compare', '--limit', '5', '--out', join(outDir, 'all.json')],
    {
      db,
      llm: d,
      stdout: (s) => stdoutsAll.push(s),
      stderr: (s) => stderrsAll.push(s),
    },
  );
  assert.equal(codeAll, 1);
  assert.match(stdoutsAll.join('\n'), /correctionJudgeFailures=2\/2/);
  assert.match(stderrsAll.join('\n'), /every correction judge call failed/i);

  // 2. Partial correction judge failure (1/2) -> exit 0 with clear warning on stderr.
  failCorrections = 'first-only';
  corrJudgeCalls = 0;
  const stdoutsPartial: string[] = [];
  const stderrsPartial: string[] = [];
  const codePartial = await runRecallReplayCli(['--compare', '--limit', '5'], {
    db,
    llm: d,
    stdout: (s) => stdoutsPartial.push(s),
    stderr: (s) => stderrsPartial.push(s),
  });
  assert.equal(codePartial, 0);
  const parsed = JSON.parse(stdoutsPartial.join('')) as Record<string, unknown>;
  assert.equal(parsed.attemptedCorrectionJudges, 2);
  assert.equal(parsed.correctionJudgeFailures, 1);
  assert.match(stderrsPartial.join('\n'), /correctionJudgeFailures=1\/2/);
  assert.match(stderrsPartial.join('\n'), /WARNING.*correction judge/i);
  closeDb(db);
});
