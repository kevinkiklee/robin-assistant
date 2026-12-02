import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LLMDispatcher } from '../../llm/dispatcher.ts';
import type { LLMProvider } from '../../llm/types.ts';
import { closeDb, openDb, type RobinDb } from '../../memory/db.ts';
import { allMigrations, applyMigrations } from '../../memory/migrations/index.ts';
import { LOCAL_RECALL_FLOORS } from '../../memory/query-embed.ts';
import {
  embedPendingHabitsLocal,
  habitHintLine,
  SENSITIVE_DOMAINS,
  selectBriefHabitLine,
  selectHabitInjections,
} from './habit-recall.ts';
import { insertHabit, setHabitStatus } from './habits-store.ts';

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-habit-recall-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

// A unit query vector. Habit embeddings below are crafted to land at controlled cosine
// similarities against it: [1,0] = cos 1.0, [0,1] = cos 0, and a mixed vector for the
// in-between band that separates the normal floor (0.60) from the sensitive floor (0.78).
const Q = [1, 0];

// cos([1,0], [cosθ, sinθ]) = cosθ. θ chosen so cos ≈ 0.7 — ABOVE the normal floor (0.60)
// but BELOW the sensitive floor (0.78): the exact band that proves the sensitive gate.
const MID = [0.7, Math.sqrt(1 - 0.7 * 0.7)]; // cosine to Q ≈ 0.70

test('selectHabitInjections: ranks by cosine and caps at 2', () => {
  const db = freshDb();
  // Three relevant (cosine 1.0 / 0.98 / 0.95) + one irrelevant (cosine 0).
  insertHabit(db, {
    statement: 'best match',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [1, 0],
  });
  insertHabit(db, {
    statement: 'second match',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [0.98, 0.2],
  });
  insertHabit(db, {
    statement: 'third match',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [0.95, 0.31],
  });
  insertHabit(db, {
    statement: 'orthogonal',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [0, 1],
  });

  const hits = selectHabitInjections(db, Q);
  assert.equal(hits.length, 2, 'capped at 2');
  assert.equal(hits[0].statement, 'best match', 'highest cosine first');
  assert.equal(hits[1].statement, 'second match');
  assert.ok(hits.every((h) => h.line.startsWith('inferred tendency (hint, not fact):')));
  assert.ok(!hits.some((h) => h.statement === 'orthogonal'), 'sub-floor habit excluded');
  closeDb(db);
});

test('selectHabitInjections: cap option limits the slice', () => {
  const db = freshDb();
  insertHabit(db, {
    statement: 'a',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [1, 0],
  });
  insertHabit(db, {
    statement: 'b',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [0.99, 0.1],
  });
  assert.equal(selectHabitInjections(db, Q, { cap: 1 }).length, 1);
  assert.equal(selectHabitInjections(db, Q, { cap: 0 }).length, 0);
  closeDb(db);
});

test('selectHabitInjections: empty store / no embeddings → nothing', () => {
  const db = freshDb();
  assert.deepEqual(selectHabitInjections(db, Q), []);
  // A habit with no embedding is not a candidate.
  insertHabit(db, { statement: 'no embed', domain: 'creative', patternKind: 'temporal' });
  assert.deepEqual(selectHabitInjections(db, Q), []);
  closeDb(db);
});

test('selectHabitInjections: empty query embedding → nothing', () => {
  const db = freshDb();
  insertHabit(db, {
    statement: 'x',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [1, 0],
  });
  assert.deepEqual(selectHabitInjections(db, []), []);
  closeDb(db);
});

test('selectHabitInjections: retired habits are never candidates', () => {
  const db = freshDb();
  insertHabit(db, {
    statement: 'retired pattern',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [1, 0],
    status: 'retired',
  });
  assert.deepEqual(selectHabitInjections(db, Q), [], 'retired excluded');
  closeDb(db);
});

test('selectHabitInjections: a sensitive-domain habit needs a STRICTER match', () => {
  const db = freshDb();
  // Same MID embedding (cosine ≈ 0.70 to Q) for a creative vs a health habit.
  insertHabit(db, {
    statement: 'creative tendency',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: MID,
  });
  insertHabit(db, {
    statement: 'health tendency',
    domain: 'health',
    patternKind: 'temporal',
    embedding: MID,
  });

  // At cosine ≈ 0.70: ABOVE the normal floor → creative injects; BELOW the sensitive floor
  // → health does NOT.
  const normal = selectHabitInjections(db, Q);
  const domains = normal.map((h) => h.domain);
  assert.ok(domains.includes('creative'), 'creative habit injected at a normal relevance level');
  assert.ok(
    !domains.includes('health'),
    'health (sensitive) NOT injected at a normal relevance level',
  );

  // Drop the sensitive floor below 0.70 → the same health habit now qualifies. Proves the
  // gate is a threshold, not a blanket block.
  const relaxed = selectHabitInjections(db, Q, { sensitiveMinSimilarity: 0.5 });
  assert.ok(
    relaxed.some((h) => h.domain === 'health'),
    'health injects once its (strict) relevance bar is met',
  );
  closeDb(db);
});

test('SENSITIVE_DOMAINS covers health, finance, relationships', () => {
  assert.ok(SENSITIVE_DOMAINS.has('health'));
  assert.ok(SENSITIVE_DOMAINS.has('finance'));
  assert.ok(SENSITIVE_DOMAINS.has('relationships'));
  assert.ok(!SENSITIVE_DOMAINS.has('creative'));
});

test('habitHintLine prefixes a clearly non-factual label', () => {
  assert.equal(
    habitHintLine('  bakes most on Sunday mornings  '),
    'inferred tendency (hint, not fact): bakes most on Sunday mornings',
  );
});

// ── Brief line (design §10) ──────────────────────────────────────────────────

test('selectBriefHabitLine: picks the highest-confidence graduated habit', () => {
  const db = freshDb();
  insertHabit(db, {
    statement: 'prefers wool yarn',
    domain: 'preferences',
    patternKind: 'preference',
    status: 'graduated',
    confidence: 0.6,
  });
  insertHabit(db, {
    statement: 'edits in the evening',
    domain: 'creative',
    patternKind: 'temporal',
    status: 'graduated',
    confidence: 0.9,
  });
  // A soft habit must NOT surface in the brief (graduated only).
  insertHabit(db, {
    statement: 'soft tendency',
    domain: 'creative',
    patternKind: 'temporal',
    status: 'soft',
    confidence: 0.99,
  });

  assert.equal(selectBriefHabitLine(db), 'Behavioral note: edits in the evening');
  closeDb(db);
});

test('selectBriefHabitLine: excludes sensitive domains from the unprompted surface', () => {
  const db = freshDb();
  insertHabit(db, {
    statement: 'spends more before bake sales',
    domain: 'finance',
    patternKind: 'purchase',
    status: 'graduated',
    confidence: 0.95,
  });
  insertHabit(db, {
    statement: 'recovers slowly after late nights',
    domain: 'health',
    patternKind: 'temporal',
    status: 'graduated',
    confidence: 0.95,
  });
  assert.equal(selectBriefHabitLine(db), null, 'no sensitive-domain habit surfaces');
  closeDb(db);
});

test('selectBriefHabitLine: null when there is no graduated habit', () => {
  const db = freshDb();
  insertHabit(db, {
    statement: 'soft only',
    domain: 'creative',
    patternKind: 'temporal',
    status: 'soft',
    confidence: 0.9,
  });
  assert.equal(selectBriefHabitLine(db), null);
  closeDb(db);
});

// ── Local habit embeddings (habit_embeddings_local) ─────────────────────────

function mockLocalDispatcher(pick: (text: string) => number[]) {
  const calls: string[][] = [];
  const provider: LLMProvider = {
    name: 'ollama-mock',
    capabilities: new Set(['embed-local']),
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
  d.register('l', provider);
  d.assign('embed-local', 'l');
  return { llm: d, calls };
}

function seedLocalHabitVec(db: RobinDb, habitId: number, vec: number[], sha = 'sha'): void {
  db.prepare(
    `INSERT INTO habit_embeddings_local (habit_id, text_sha, embedding, embedded_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(habit_id) DO UPDATE SET
       text_sha = excluded.text_sha, embedding = excluded.embedding, embedded_at = excluded.embedded_at`,
  ).run(habitId, sha, Buffer.from(Float32Array.from(vec).buffer), new Date().toISOString());
}

test('embedPendingHabitsLocal: embeds soft and graduated habits, skips retired and unchanged sha, upserts edits', async () => {
  const db = freshDb();
  const soft = insertHabit(db, {
    statement: 'tends to proof sourdough overnight',
    domain: 'creative',
    patternKind: 'temporal',
    status: 'soft',
  });
  const grad = insertHabit(db, {
    statement: 'prefers 38mm gravel tires on wet loops',
    domain: 'preferences',
    patternKind: 'preference',
    status: 'graduated',
  });
  const ret = insertHabit(db, {
    statement: 'retired knitting pattern',
    domain: 'creative',
    patternKind: 'temporal',
    status: 'retired',
  });

  const { llm, calls } = mockLocalDispatcher((t) => (/sourdough/i.test(t) ? [1, 0, 0] : [0, 1, 0]));
  const fixedNow = new Date('2026-07-01T12:00:00.000Z');

  const first = await embedPendingHabitsLocal(db, llm, { now: fixedNow });
  assert.deepEqual(first, { embedded: 2, failed: 0, pending: 0 });
  assert.equal(calls.length, 1, 'one batched embed-local call');
  assert.equal(calls[0].length, 2, 'only soft + graduated embedded');
  assert.ok(!calls[0].some((s) => s.includes('retired knitting pattern')));

  const rows = db
    .prepare(`SELECT habit_id, embedded_at FROM habit_embeddings_local ORDER BY habit_id`)
    .all() as Array<{ habit_id: number; embedded_at: string }>;
  assert.deepEqual(
    rows.map((r) => r.habit_id),
    [soft.id, grad.id],
  );
  assert.equal(rows[0].embedded_at, fixedNow.toISOString());
  assert.equal(
    db.prepare(`SELECT 1 FROM habit_embeddings_local WHERE habit_id = ?`).get(ret.id),
    undefined,
    'retired habit skipped',
  );

  // Unchanged statements -> skipped by text_sha
  const second = await embedPendingHabitsLocal(db, llm, { now: fixedNow });
  assert.deepEqual(second, { embedded: 0, failed: 0, pending: 0 });
  assert.equal(calls.length, 1, 'unchanged sha skips embed-local');

  // Edit statement -> re-embedded and upserted
  db.prepare(`UPDATE habits SET statement = ? WHERE id = ?`).run(
    'tends to cold-ferment rye loaves',
    soft.id,
  );
  const edited = await embedPendingHabitsLocal(db, llm, {
    now: new Date('2026-07-01T13:00:00.000Z'),
  });
  assert.deepEqual(edited, { embedded: 1, failed: 0, pending: 0 });
  assert.deepEqual(calls[1], ['tends to cold-ferment rye loaves']);
  closeDb(db);
});

test('embedPendingHabitsLocal: respects limit, handles failures, and no-ops on pre-047 DB', async () => {
  const db = freshDb();
  for (let i = 0; i < 3; i++) {
    insertHabit(db, {
      statement: `tends to bake rye loaf batch ${i}`,
      domain: 'creative',
      patternKind: 'temporal',
    });
  }
  const { llm } = mockLocalDispatcher(() => [1, 0]);
  const part1 = await embedPendingHabitsLocal(db, llm, { limit: 2 });
  assert.deepEqual(part1, { embedded: 2, failed: 0, pending: 1 });
  const part2 = await embedPendingHabitsLocal(db, llm, { limit: 2 });
  assert.deepEqual(part2, { embedded: 1, failed: 0, pending: 0 });

  // Missing embed-local role / provider failure leaves rows pending, never throws
  insertHabit(db, {
    statement: 'tends to knit merino socks in autumn',
    domain: 'creative',
    patternKind: 'temporal',
  });
  const failRes = await embedPendingHabitsLocal(db, new LLMDispatcher());
  assert.deepEqual(failRes, { embedded: 0, failed: 1, pending: 1 });

  // Pre-047 schema without habit_embeddings_local degrades gracefully
  db.exec(`DROP TABLE habit_embeddings_local`);
  const pre047 = await embedPendingHabitsLocal(db, llm);
  assert.deepEqual(pre047, { embedded: 0, failed: 0, pending: 0 });
  closeDb(db);
});

test('selectHabitInjections: local space scores habit_embeddings_local (never Gemini habits.embedding)', () => {
  const db = freshDb();
  // Gemini-only habit: has habits.embedding matching [1, 0, 0], NO local row
  insertHabit(db, {
    statement: 'gemini baking habit',
    domain: 'creative',
    patternKind: 'temporal',
    embedding: [1, 0, 0],
  });
  // Local-only soft habit: NO Gemini embedding, matching local row
  const localSoft = insertHabit(db, {
    statement: 'local cycling habit',
    domain: 'creative',
    patternKind: 'temporal',
  });
  seedLocalHabitVec(db, localSoft.id, [1, 0, 0]);
  // Local-only graduated habit: orthogonal -> below floor
  const localOrtho = insertHabit(db, {
    statement: 'orthogonal knitting habit',
    domain: 'preferences',
    patternKind: 'preference',
    status: 'graduated',
  });
  seedLocalHabitVec(db, localOrtho.id, [0, 1, 0]);
  // Retired habit with a stale local embedding row must still be excluded
  const retired = insertHabit(db, {
    statement: 'retired pattern',
    domain: 'creative',
    patternKind: 'temporal',
    status: 'retired',
  });
  seedLocalHabitVec(db, retired.id, [1, 0, 0]);

  const localHits = selectHabitInjections(db, { vec: [1, 0, 0], space: 'local' });
  assert.deepEqual(
    localHits.map((h) => h.statement),
    ['local cycling habit'],
  );

  // Gemini QueryEmbedding and bare vector still score habits.embedding only
  assert.deepEqual(
    selectHabitInjections(db, { vec: [1, 0, 0], space: 'gemini' }).map((h) => h.statement),
    ['gemini baking habit'],
  );
  assert.deepEqual(
    selectHabitInjections(db, [1, 0, 0]).map((h) => h.statement),
    ['gemini baking habit'],
  );
  closeDb(db);
});

test('selectHabitInjections: local space enforces stricter sensitive-domain floor', () => {
  const db = freshDb();
  const creative = insertHabit(db, {
    statement: 'creative cycling tendency',
    domain: 'creative',
    patternKind: 'temporal',
  });
  const health = insertHabit(db, {
    statement: 'health recovery tendency',
    domain: 'health',
    patternKind: 'temporal',
  });
  seedLocalHabitVec(db, creative.id, MID);
  seedLocalHabitVec(db, health.id, MID);

  const normal = selectHabitInjections(db, { vec: Q, space: 'local' });
  assert.deepEqual(
    normal.map((h) => h.domain),
    ['creative'],
  );

  const relaxed = selectHabitInjections(
    db,
    { vec: Q, space: 'local' },
    { sensitiveMinSimilarity: 0.5 },
  );
  assert.ok(relaxed.some((h) => h.domain === 'health'));
  closeDb(db);
});

test('selectHabitInjections: WeakMap cache reuses local vectors and invalidates on signature change', () => {
  const db = freshDb();
  const h1 = insertHabit(db, {
    statement: 'first sourdough tendency',
    domain: 'creative',
    patternKind: 'temporal',
  });
  seedLocalHabitVec(db, h1.id, [1, 0], 'sha-1');

  let joinReads = 0;
  const proxyDb = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (sql.includes('FROM habit_embeddings_local') && sql.includes('JOIN habits')) {
            joinReads++;
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as RobinDb;

  assert.deepEqual(
    selectHabitInjections(proxyDb, { vec: Q, space: 'local' }).map((h) => h.habitId),
    [h1.id],
  );
  assert.deepEqual(
    selectHabitInjections(proxyDb, { vec: Q, space: 'local' }).map((h) => h.habitId),
    [h1.id],
  );
  assert.equal(joinReads, 1, 'second call served from WeakMap cache');

  // Insert and embed a second habit -> signature changes -> cache invalidates
  const h2 = insertHabit(db, {
    statement: 'second cycling tendency',
    domain: 'preferences',
    patternKind: 'preference',
    status: 'graduated',
  });
  seedLocalHabitVec(db, h2.id, [0.99, 0.14], 'sha-2');
  const afterAdd = selectHabitInjections(proxyDb, { vec: Q, space: 'local' });
  assert.equal(joinReads, 2, 'cache invalidated after new local embedding');
  assert.deepEqual(
    afterAdd.map((h) => h.habitId),
    [h1.id, h2.id],
  );

  // Retire first habit -> signature changes -> retired habit dropped immediately
  setHabitStatus(db, h1.id, 'retired');
  const afterRetire = selectHabitInjections(proxyDb, { vec: Q, space: 'local' });
  assert.equal(joinReads, 3, 'cache invalidated when habit status changes');
  assert.deepEqual(
    afterRetire.map((h) => h.habitId),
    [h2.id],
  );

  // Pre-047 DB without habit_embeddings_local returns [] gracefully
  db.exec(`DROP TABLE habit_embeddings_local`);
  assert.deepEqual(selectHabitInjections(db, { vec: Q, space: 'local' }), []);
  closeDb(db);
});

test('selectHabitInjections: local space uses localRecallFloorsFor(q.model)', () => {
  const db = freshDb();
  const customModel = 'test-habit-floors-model';
  LOCAL_RECALL_FLOORS[customModel] = {
    maxDistance: 1.01,
    lexMaxDistance: 1.04,
    sensitiveMaxDistance: 0.98,
    correctionMinSim: 0.7,
    habitMinSim: 0.75,
    habitSensitiveMinSim: 0.88,
  };
  try {
    const normalMid = insertHabit(db, {
      statement: 'preheats Dutch oven for 45 minutes before baking',
      domain: 'creative',
      patternKind: 'preference',
    });
    const normalStrong = insertHabit(db, {
      statement: 'checks spoke tension monthly',
      domain: 'creative',
      patternKind: 'temporal',
    });
    const healthMid = insertHabit(db, {
      statement: 'stretches calves after hilly rides',
      domain: 'health',
      patternKind: 'temporal',
    });
    const healthStrong = insertHabit(db, {
      statement: 'logs resting heart rate every Sunday',
      domain: 'health',
      patternKind: 'temporal',
    });

    seedLocalHabitVec(db, normalMid.id, [0.68, Math.sqrt(1 - 0.68 ** 2)]);
    seedLocalHabitVec(db, normalStrong.id, [0.8, Math.sqrt(1 - 0.8 ** 2)]);
    seedLocalHabitVec(db, healthMid.id, [0.82, Math.sqrt(1 - 0.82 ** 2)]);
    seedLocalHabitVec(db, healthStrong.id, [0.92, Math.sqrt(1 - 0.92 ** 2)]);

    const customHits = selectHabitInjections(
      db,
      { vec: Q, space: 'local', model: customModel },
      { cap: 10 },
    );
    assert.deepEqual(
      customHits.map((h) => h.habitId),
      [healthStrong.id, normalStrong.id],
      'custom model uses habitMinSim=0.75 and habitSensitiveMinSim=0.88',
    );

    const defaultHits = selectHabitInjections(
      db,
      { vec: Q, space: 'local', model: 'qwen3-embedding:0.6b' },
      { cap: 10 },
    );
    assert.deepEqual(
      defaultHits.map((h) => h.habitId),
      [healthStrong.id, healthMid.id, normalStrong.id, normalMid.id],
      '0.6b uses habitMinSim=0.60 and habitSensitiveMinSim=0.78',
    );
  } finally {
    delete LOCAL_RECALL_FLOORS[customModel];
    closeDb(db);
  }
});
