import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LLMDispatcher } from '../llm/dispatcher.ts';
import type { LLMProvider } from '../llm/types.ts';
import { closeDb, openDb } from './db.ts';
import { ingest } from './ingest.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import type { QueryEmbedding } from './query-embed.ts';
import { embedCacheKey, QueryEmbedCache, startCachedQueryEmbed } from './query-embed-cache.ts';
import { CURATED_RECALL_KINDS, recall } from './recall.ts';
import { LOCAL_VEC_DIMS, writeLocalVec } from './vec-local.ts';
import { quantizeToInt8Json } from './vec-quantize.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-embedcache-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function geminiVec(x = 0.25): number[] {
  const v = new Array<number>(3072).fill(0);
  v[0] = x;
  return v;
}

function localVec(x = 0.1): number[] {
  const v = new Array<number>(LOCAL_VEC_DIMS).fill(0);
  v[0] = x;
  return v;
}

test('QueryEmbedCache: LRU eviction past default 500 entries refreshes recency on get()', () => {
  const cache = new QueryEmbedCache();
  for (let i = 0; i < 500; i++) {
    cache.set(embedCacheKey('gemini', 'text-embedding-004', `query ${i}`), {
      vec: [i, 1],
      space: 'gemini',
    });
  }
  assert.equal(cache.size, 500);

  // Access key-0 to bump its LRU recency ahead of key-1.
  const hit0 = cache.get(embedCacheKey('gemini', 'text-embedding-004', 'query 0'));
  assert.deepEqual(hit0, { vec: [0, 1], space: 'gemini' });

  // Inserting #500 must evict key-1 (least recently used), keeping key-0 and key-500.
  cache.set(embedCacheKey('gemini', 'text-embedding-004', 'query 500'), {
    vec: [500, 1],
    space: 'gemini',
  });
  assert.equal(cache.size, 500);
  assert.equal(cache.get(embedCacheKey('gemini', 'text-embedding-004', 'query 1')), undefined);
  assert.deepEqual(cache.get(embedCacheKey('gemini', 'text-embedding-004', 'query 0')), {
    vec: [0, 1],
    space: 'gemini',
  });
  assert.deepEqual(cache.get(embedCacheKey('gemini', 'text-embedding-004', 'query 500')), {
    vec: [500, 1],
    space: 'gemini',
  });
});

test('QueryEmbedCache: expires entries after default 15-minute TTL and custom ttlMs', async () => {
  let fakeNow = 1_000_000;
  const cache15m = new QueryEmbedCache({ now: () => fakeNow });
  const key = embedCacheKey('local', 'qwen3-embedding:4b', 'sourdough hydration');
  cache15m.set(key, { vec: [1, 0], space: 'local' });

  fakeNow += 15 * 60_000 - 1;
  assert.deepEqual(cache15m.get(key), { vec: [1, 0], space: 'local' });

  fakeNow += 1;
  assert.equal(cache15m.get(key), undefined, 'entry must expire at 15 minutes');
  assert.equal(cache15m.size, 0);

  // Wall-clock test with short ttlMs.
  const shortCache = new QueryEmbedCache({ ttlMs: 25 });
  shortCache.set(key, { vec: [1, 0], space: 'local' });
  assert.equal(shortCache.size, 1);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(shortCache.get(key), undefined);
  assert.equal(shortCache.size, 0);
});

test('embedCacheKey: distinguishes space, model, and trims query without delimiter collisions', () => {
  const kGem = embedCacheKey('gemini', 'text-embedding-004', 'sourdough starter');
  const kLoc = embedCacheKey('local', 'qwen3-embedding:0.6b', 'sourdough starter');
  const kAuto = embedCacheKey('auto', 'text-embedding-004', 'sourdough starter');
  const k4b = embedCacheKey('local', 'qwen3-embedding:4b', 'sourdough starter');
  const kUndef = embedCacheKey('local', undefined, 'sourdough starter');

  assert.equal(new Set([kGem, kLoc, kAuto, k4b, kUndef]).size, 5);
  assert.equal(
    embedCacheKey('local', 'qwen3-embedding:4b', '  sourdough starter \n '),
    k4b,
    'trimmed query matches untrimmed key',
  );
  assert.notEqual(
    embedCacheKey('local', 'a:b', 'c'),
    embedCacheKey('local', 'a', 'b:c'),
    'colons in model names cannot collide with query text',
  );
});

test('QueryEmbedCache: never stores null/empty failed embeddings and clear() empties cache', () => {
  const cache = new QueryEmbedCache();
  const k = embedCacheKey('gemini', 'm', 'baking rye');

  cache.set(k, null as unknown as QueryEmbedding);
  cache.set(k, undefined as unknown as QueryEmbedding);
  cache.set(k, { vec: [], space: 'gemini' });
  assert.equal(cache.size, 0);
  assert.equal(cache.get(k), undefined);

  cache.set(k, { vec: [0.5, 0.5], space: 'gemini' });
  assert.equal(cache.size, 1);
  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.get(k), undefined);
});

test('recall: reuses QueryEmbedCache across repeat queries, isolates spaces/models, never caches failures', async () => {
  const db = freshDb();
  const doc = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Rye sourdough starter hydration notes',
  });
  const cid = doc.contentId as number;
  db.prepare(`INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`).run(
    BigInt(cid),
    1n,
    quantizeToInt8Json(geminiVec(0.25)),
  );
  writeLocalVec(db, cid, localVec(0.1), { tier: 1n });

  const calls = { gemini: 0, local: 0 };
  let gemFail = false;
  let localModel = 'qwen3-embedding:0.6b';
  const mkProvider = (space: 'gemini' | 'local'): LLMProvider => ({
    name: space,
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    get embedModelId() {
      return space === 'local' ? localModel : 'gemini-embed-001';
    },
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => {
      calls[space]++;
      if (space === 'gemini' && gemFail) throw new Error('gemini outage');
      return [space === 'gemini' ? geminiVec(0.25) : localVec(0.1)];
    },
  });
  const llm = new LLMDispatcher();
  llm.register('g', mkProvider('gemini'));
  llm.register('l', mkProvider('local'));
  llm.assign('embed', 'g');
  llm.assign('embed-local', 'l');

  const cache = new QueryEmbedCache();

  // 1. Cold Gemini query warms cache.
  const h1 = await recall(db, llm, 'sourdough starter', {
    mode: 'hybrid',
    kinds: [...CURATED_RECALL_KINDS],
    embedCache: cache,
  });
  assert.equal(h1.length, 1);
  assert.deepEqual(calls, { gemini: 1, local: 0 });
  assert.equal(cache.size, 1);

  // 2. Repeat Gemini query hits cache (0 embed calls).
  const h2 = await recall(db, llm, '  sourdough starter  ', {
    mode: 'hybrid',
    kinds: [...CURATED_RECALL_KINDS],
    embedCache: cache,
  });
  assert.equal(h2.length, 1);
  assert.deepEqual(calls, { gemini: 1, local: 0 });

  // 3. Switching to local space misses Gemini cache and embeds in local space.
  const h3 = await recall(db, llm, 'sourdough starter', {
    mode: 'hybrid',
    kinds: [...CURATED_RECALL_KINDS],
    space: 'local',
    embedCache: cache,
  });
  assert.equal(h3.length, 1);
  assert.deepEqual(calls, { gemini: 1, local: 1 });
  assert.equal(cache.size, 2);

  // 4. Switching local model misses 0.6b cache and embeds under 4b key.
  localModel = 'qwen3-embedding:4b';
  await recall(db, llm, 'sourdough starter', {
    mode: 'hybrid',
    kinds: [...CURATED_RECALL_KINDS],
    space: 'local',
    embedCache: cache,
  });
  assert.deepEqual(calls, { gemini: 1, local: 2 });
  assert.equal(cache.size, 3);

  // 5. Failed embed never caches null (retries on next call).
  gemFail = true;
  await recall(db, llm, 'failed rye query', {
    mode: 'hybrid',
    space: 'gemini',
    embedCache: cache,
  });
  assert.equal(cache.size, 3, 'failed embed must not add an entry');
  await recall(db, llm, 'failed rye query', {
    mode: 'hybrid',
    space: 'gemini',
    embedCache: cache,
  });
  assert.deepEqual(calls, { gemini: 3, local: 2 });

  closeDb(db);
});

test('recall: overlaps FTS5 lexical query while embedPromise is in flight and handles rejections cleanly', async () => {
  const db = freshDb();
  const doc = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'Sourdough levain feeding ratio',
  });
  db.prepare(`INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`).run(
    BigInt(doc.contentId as number),
    1n,
    quantizeToInt8Json(geminiVec(0.25)),
  );

  const timeline: string[] = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql.includes('events_content_curated_fts') || sql.includes('events_content_fts')) {
      timeline.push('fts:exec');
    }
    return origPrepare(sql);
  }) as typeof db.prepare;

  const llm = new LLMDispatcher();
  llm.register('g', {
    name: 'g',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: () => {
      timeline.push('embed:start');
      return new Promise((resolve) => {
        queueMicrotask(() => {
          timeline.push('embed:resolve');
          resolve([geminiVec(0.25)]);
        });
      });
    },
  });
  llm.assign('embed', 'g');

  const hits = await recall(db, llm, 'levain ratio', {
    mode: 'hybrid',
    kinds: [...CURATED_RECALL_KINDS],
  });
  assert.equal(hits.length, 1);
  assert.deepEqual(timeline, ['embed:start', 'fts:exec', 'embed:resolve']);

  // Rejection safety: failing embed must not cause unhandledRejection.
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled++;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const failingLlm = new LLMDispatcher();
    failingLlm.register('bad', {
      name: 'bad',
      capabilities: new Set(['embed']),
      meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
      invoke: async () => {
        throw new Error('no invoke');
      },
      embed: async () => {
        throw new Error('embed rejected');
      },
    });
    failingLlm.assign('embed', 'bad');
    const lexHits = await recall(db, failingLlm, 'levain ratio', {
      mode: 'hybrid',
      kinds: [...CURATED_RECALL_KINDS],
    });
    assert.equal(lexHits.length, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  closeDb(db);
});

test('startCachedQueryEmbed: honors offline=true vs online preferLocal=true and populates model', async () => {
  const calls = { gemini: 0, local: 0 };
  let failLocal = false;
  const mk = (space: 'gemini' | 'local'): LLMProvider => ({
    name: space,
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: space === 'local' ? 'qwen3-embedding:4b' : undefined,
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async () => {
      calls[space]++;
      if (space === 'local' && failLocal) throw new Error('ollama cold');
      return [space === 'gemini' ? geminiVec(0.25) : localVec(0.1)];
    },
  });
  const llm = new LLMDispatcher();
  llm.register('g', mk('gemini'));
  llm.register('l', mk('local'));
  llm.assign('embed', 'g');
  llm.assign('embed-local', 'l');

  const cache = new QueryEmbedCache();

  // 1. Online preferLocal=true with local failure falls back to Gemini and caches under gemini (NOT local).
  failLocal = true;
  const h1 = startCachedQueryEmbed(
    llm,
    'levain feeding',
    { preferLocal: true, offline: false },
    cache,
  );
  assert.equal(h1.hit, undefined);
  const r1 = await h1.promise;
  assert.equal(r1?.space, 'gemini');
  assert.deepEqual(calls, { gemini: 1, local: 1 });
  assert.equal(
    cache.get(embedCacheKey('local', 'qwen3-embedding:4b', 'levain feeding')),
    undefined,
  );
  assert.equal(cache.get(embedCacheKey('gemini', undefined, 'levain feeding'))?.space, 'gemini');

  // 2. When local recovers, online preferLocal misses 'local' cache, hits local, and populates model.
  failLocal = false;
  const h2 = startCachedQueryEmbed(
    llm,
    'levain feeding',
    { preferLocal: true, offline: false },
    cache,
  );
  const r2 = await h2.promise;
  assert.equal(r2?.space, 'local');
  assert.equal(r2?.model, 'qwen3-embedding:4b');
  assert.deepEqual(calls, { gemini: 1, local: 2 });

  // 3. Offline: hits local cache even if preferLocal=false is passed alongside offline=true.
  const h3 = startCachedQueryEmbed(
    llm,
    'levain feeding',
    { preferLocal: false, offline: true },
    cache,
  );
  assert.equal(h3.hit?.space, 'local');
  assert.equal(h3.hit?.model, 'qwen3-embedding:4b');
  assert.deepEqual(calls, { gemini: 1, local: 2 });
});
