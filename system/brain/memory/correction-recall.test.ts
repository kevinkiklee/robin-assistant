import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LLMDispatcher } from '../llm/dispatcher.ts';
import type { LLMProvider } from '../llm/types.ts';
import {
  correctionEmbedText,
  embedPendingCorrections,
  isBehavioralCorrection,
  isOperatorOrigin,
  selectRelevantCorrections,
} from './correction-recall.ts';
import { closeDb, openDb, type RobinDb } from './db.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import { LOCAL_RECALL_FLOORS } from './query-embed.ts';

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-corr-recall-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

/** Embeds each input to a vector chosen by `pick(text)`; counts inputs embedded. */
function mockLLM(pick: (text: string) => number[]) {
  const calls: string[][] = [];
  const provider: LLMProvider = {
    name: 'mock',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async (texts: string | string[]) => {
      const arr = Array.isArray(texts) ? texts : [texts];
      calls.push(arr);
      return arr.map(pick);
    },
  };
  const d = new LLMDispatcher();
  d.register('e', provider);
  d.assign('embed', 'e');
  return { llm: d, calls };
}

function addCorrection(db: RobinDb, what: string, correction: string): number {
  return Number(
    db.prepare('INSERT INTO corrections (what, correction) VALUES (?, ?)').run(what, correction)
      .lastInsertRowid,
  );
}

const FLIGHT = [1, 0, 0];
const OTHER = [0, 1, 0];
const pickByTopic = (t: string) => (/flight/i.test(t) ? FLIGHT : OTHER);

test('migration 040: correction_embeddings exists and cascades with its correction', () => {
  const db = freshDb();
  const id = addCorrection(db, 'w', 'c');
  db.prepare(
    `INSERT INTO correction_embeddings (correction_id, text_sha, embedding, embedded_at) VALUES (?, 'x', x'00', 't')`,
  ).run(id);
  db.prepare('DELETE FROM corrections WHERE id = ?').run(id);
  const n = db.prepare('SELECT COUNT(*) AS n FROM correction_embeddings').get() as { n: number };
  assert.equal(n.n, 0);
  closeDb(db);
});

test('embedPendingCorrections: embeds missing rows once, re-embeds only edited ones', async () => {
  const db = freshDb();
  const a = addCorrection(db, 'Robin pitched a 6am flight', 'Sam does not want early flights.');
  addCorrection(db, 'Robin said X2', 'It is the X1.');
  const { llm, calls } = mockLLM(pickByTopic);

  const first = await embedPendingCorrections(db, llm);
  assert.deepEqual(first, { embedded: 2, failed: 0, pending: 0 });
  assert.equal(calls.length, 1, 'one batched embed call');

  const again = await embedPendingCorrections(db, llm);
  assert.deepEqual(again, { embedded: 0, failed: 0, pending: 0 });
  assert.equal(calls.length, 1, 'nothing re-embedded when text is unchanged');

  db.prepare('UPDATE corrections SET correction = ? WHERE id = ?').run(
    'No early flights, ever.',
    a,
  );
  const edited = await embedPendingCorrections(db, llm);
  assert.equal(edited.embedded, 1);
  assert.deepEqual(calls[1], [
    correctionEmbedText({
      what: 'Robin pitched a 6am flight',
      correction: 'No early flights, ever.',
    }),
  ]);
  closeDb(db);
});

test('embedPendingCorrections: an embed failure leaves rows pending, never throws', async () => {
  const db = freshDb();
  addCorrection(db, 'w', 'c');
  const provider: LLMProvider = {
    name: 'mock',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('no');
    },
    embed: async () => {
      throw new Error('provider down');
    },
  };
  const d = new LLMDispatcher();
  d.register('e', provider);
  d.assign('embed', 'e');
  const res = await embedPendingCorrections(db, d);
  assert.deepEqual(res, { embedded: 0, failed: 1, pending: 1 });
  closeDb(db);
});

test('selectRelevantCorrections: returns only corrections above the floor, best first', async () => {
  const db = freshDb();
  const early = addCorrection(db, 'Robin pitched a 6am flight', 'Sam does not want early flights.');
  addCorrection(db, 'Robin said X2', 'It is the X1.');
  await embedPendingCorrections(db, mockLLM(pickByTopic).llm);

  const hits = selectRelevantCorrections(db, FLIGHT);
  assert.deepEqual(
    hits.map((h) => h.id),
    [early],
  );
  assert.ok(hits[0].similarity > 0.99);
  assert.deepEqual(selectRelevantCorrections(db, [0, 0, 1]), [], 'unrelated prompt → nothing');
  closeDb(db);
});

test('selectRelevantCorrections: cap, similarity window, and near-duplicate collapse', async () => {
  const db = freshDb();
  const vecs: Record<string, number[]> = {
    a: [1, 0, 0],
    b: [0.95, 0.3122, 0], // cos ≈ 0.95 → inside the 0.05 window
    dup: [0.95, 0.3122, 0], // same text as b → collapses
    c: [0.8, 0.6, 0], // cos 0.80 → above the floor but outside the window
  };
  const ids: Record<string, number> = {};
  ids.a = addCorrection(db, 'a', 'rule a');
  ids.b = addCorrection(db, 'b', 'rule b');
  ids.dup = addCorrection(db, 'dup', 'rule b');
  ids.c = addCorrection(db, 'c', 'rule c');
  const { llm } = mockLLM((t) => vecs[t.split('\n')[0]]);
  await embedPendingCorrections(db, llm);

  const hits = selectRelevantCorrections(db, [1, 0, 0]);
  assert.equal(hits.length, 2, 'c is outside the window; b/dup collapse to one');
  assert.equal(hits[0].id, ids.a);
  assert.ok([ids.b, ids.dup].includes(hits[1].id));
  assert.equal(selectRelevantCorrections(db, [1, 0, 0], { cap: 1 }).length, 1);
  assert.equal(selectRelevantCorrections(db, [1, 0, 0], { window: 1 }).length, 3);
  closeDb(db);
});

test('isBehavioralCorrection: standing rules vs one-off factual fixes', () => {
  assert.equal(isBehavioralCorrection('Never suggest the escape room again.'), true);
  assert.equal(isBehavioralCorrection('Sam does NOT want meetings before 10am.'), true);
  assert.equal(isBehavioralCorrection("Don't recommend the Acme kettle again."), true);
  assert.equal(isBehavioralCorrection('The book club meeting is Tuesday, not Thursday.'), false);
  assert.equal(isBehavioralCorrection('The office printer takes the 85X toner cartridge.'), false);
});

function seedCorrectionVec(
  db: RobinDb,
  table: 'correction_embeddings' | 'correction_embeddings_local',
  id: number,
  vec: number[],
): void {
  db.prepare(
    `INSERT INTO ${table} (correction_id, text_sha, embedding, embedded_at) VALUES (?, 'sha', ?, ?)`,
  ).run(id, Buffer.from(Float32Array.from(vec).buffer), new Date().toISOString());
}

test('corrections in local space read correction_embeddings_local', () => {
  const db = freshDb();
  const gem = addCorrection(db, 'Robin said the tandem', 'The tandem is the spare.');
  const loc = addCorrection(db, 'Robin said counter-clockwise', 'The gravel loop runs clockwise.');
  seedCorrectionVec(db, 'correction_embeddings', gem, FLIGHT);
  seedCorrectionVec(db, 'correction_embeddings_local', loc, FLIGHT);

  const local = selectRelevantCorrections(db, { vec: FLIGHT, space: 'local' });
  assert.deepEqual(
    local.map((h) => h.id),
    [loc],
  );
  const gemini = selectRelevantCorrections(db, { vec: FLIGHT, space: 'gemini' });
  assert.deepEqual(
    gemini.map((h) => h.id),
    [gem],
  );
  // A bare vector keeps meaning Gemini (every pre-existing caller).
  assert.deepEqual(
    selectRelevantCorrections(db, FLIGHT).map((h) => h.id),
    [gem],
  );
  closeDb(db);
});

test('selectRelevantCorrections: the two spaces cache independently on one db', () => {
  const db = freshDb();
  const gem = addCorrection(db, 'g', 'gemini rule');
  const loc = addCorrection(db, 'l', 'local rule');
  seedCorrectionVec(db, 'correction_embeddings', gem, FLIGHT);
  seedCorrectionVec(db, 'correction_embeddings_local', loc, OTHER);
  // Alternate reads: each space must keep returning its own rows.
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      selectRelevantCorrections(db, { vec: FLIGHT, space: 'gemini' }).map((h) => h.id),
      [gem],
    );
    assert.deepEqual(
      selectRelevantCorrections(db, { vec: OTHER, space: 'local' }).map((h) => h.id),
      [loc],
    );
  }
  closeDb(db);
});

test('isOperatorOrigin: null and local are operator, everything else is not', () => {
  assert.equal(isOperatorOrigin(null), true);
  assert.equal(isOperatorOrigin('local'), true);
  assert.equal(isOperatorOrigin('agent'), false);
  assert.equal(isOperatorOrigin('remote'), false);
});

test('selectRelevantCorrections: results carry the row origin', () => {
  const db = freshDb();
  const a = addCorrection(db, 'Robin said the tandem', 'The tandem is the spare.');
  const b = addCorrection(db, 'Robin said the loop', 'The loop runs clockwise.');
  db.prepare(`UPDATE corrections SET origin = 'agent' WHERE id = ?`).run(b);
  seedCorrectionVec(db, 'correction_embeddings', a, FLIGHT);
  seedCorrectionVec(db, 'correction_embeddings', b, FLIGHT);
  const hits = selectRelevantCorrections(db, FLIGHT);
  const byId = new Map(hits.map((h) => [h.id, h.origin]));
  assert.equal(byId.get(a), null);
  assert.equal(byId.get(b), 'agent');
  closeDb(db);
});

function seedOriginRow(db: RobinDb, text: string, origin: string | null, vec: number[]): number {
  const id = addCorrection(db, 'Robin said otherwise', text);
  db.prepare('UPDATE corrections SET origin = ? WHERE id = ?').run(origin, id);
  seedCorrectionVec(db, 'correction_embeddings', id, vec);
  return id;
}

test('selectRelevantCorrections: operator rows take the slots before closer non-operator rows', () => {
  const db = freshDb();
  // Non-operator rows are the most similar to the query; operator rows are a hair behind.
  const a1 = seedOriginRow(db, 'Agent note one.', 'agent', [1, 0, 0]);
  const a2 = seedOriginRow(db, 'Remote note two.', 'remote', [1, 0.01, 0]);
  const o1 = seedOriginRow(db, 'Operator rule one.', null, [1, 0.05, 0]);
  const o2 = seedOriginRow(db, 'Operator rule two.', 'local', [1, 0.06, 0]);
  const o3 = seedOriginRow(db, 'Operator rule three.', null, [1, 0.07, 0]);
  const hits = selectRelevantCorrections(db, FLIGHT);
  assert.deepEqual(
    hits.map((h) => h.id),
    [o1, o2, o3],
  );
  assert.ok(!hits.some((h) => h.id === a1 || h.id === a2));
  closeDb(db);
});

test('selectRelevantCorrections: the window is anchored per origin group', () => {
  const db = freshDb();
  // Cosine to FLIGHT: agent 0.95, operator 0.88 — 0.07 apart, wider than one window.
  const a1 = seedOriginRow(db, 'Agent note one.', 'agent', [0.95, Math.sqrt(1 - 0.95 ** 2), 0]);
  const o1 = seedOriginRow(db, 'Operator rule one.', null, [0.88, 0, Math.sqrt(1 - 0.88 ** 2)]);
  const hits = selectRelevantCorrections(db, FLIGHT);
  assert.deepEqual(
    hits.map((h) => h.id),
    [o1, a1],
  );
  closeDb(db);
});

test('selectRelevantCorrections: a lone operator row is kept, remaining slots go to non-operator rows', () => {
  const db = freshDb();
  const a1 = seedOriginRow(db, 'Agent note one.', 'agent', [1, 0, 0]);
  const a2 = seedOriginRow(db, 'Remote note two.', 'remote', [1, 0.01, 0]);
  const a3 = seedOriginRow(db, 'Agent note three.', 'agent', [1, 0.02, 0]);
  const o1 = seedOriginRow(db, 'Operator rule one.', null, [1, 0.05, 0]);
  const hits = selectRelevantCorrections(db, FLIGHT);
  assert.deepEqual(
    hits.map((h) => h.id),
    [o1, a1, a2],
  );
  assert.ok(!hits.some((h) => h.id === a3));
  closeDb(db);
});

test('selectRelevantCorrections: local space uses localRecallFloorsFor(q.model).correctionMinSim', () => {
  const db = freshDb();
  const customModel = 'test-corr-floors-model';
  LOCAL_RECALL_FLOORS[customModel] = {
    maxDistance: 1.01,
    lexMaxDistance: 1.04,
    sensitiveMaxDistance: 0.98,
    correctionMinSim: 0.85,
    habitMinSim: 0.6,
    habitSensitiveMinSim: 0.78,
  };
  try {
    // Cosine to [1, 0, 0]: mid = 0.78 (above 0.6b's 0.70, below custom 0.85), strong = 0.92
    const mid = addCorrection(
      db,
      'Robin suggested 65% hydration',
      'Rye loaves prefer 75% hydration.',
    );
    const strong = addCorrection(db, 'Robin said instant yeast', 'Use active sourdough levain.');
    seedCorrectionVec(db, 'correction_embeddings_local', mid, [0.78, Math.sqrt(1 - 0.78 ** 2), 0]);
    seedCorrectionVec(db, 'correction_embeddings_local', strong, [
      0.92,
      Math.sqrt(1 - 0.92 ** 2),
      0,
    ]);

    assert.deepEqual(
      selectRelevantCorrections(db, { vec: FLIGHT, space: 'local', model: customModel }).map(
        (h) => h.id,
      ),
      [strong],
      'custom model floor 0.85 drops 0.78 while keeping 0.92',
    );
    assert.deepEqual(
      selectRelevantCorrections(
        db,
        {
          vec: FLIGHT,
          space: 'local',
          model: 'qwen3-embedding:0.6b',
        },
        { window: 0.25 },
      ).map((h) => h.id),
      [strong, mid],
      '0.6b floor 0.70 keeps both when window permits',
    );
  } finally {
    delete LOCAL_RECALL_FLOORS[customModel];
    closeDb(db);
  }
});
