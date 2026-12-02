import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, test } from 'node:test';
import { LLMDispatcher } from '../../brain/llm/dispatcher.ts';
import type { LLMProvider } from '../../brain/llm/types.ts';
import { believe } from '../../brain/memory/belief.ts';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { ingest } from '../../brain/memory/ingest.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { writeLocalVec } from '../../brain/memory/vec-local.ts';
import { dbFilePath } from '../../lib/paths.ts';
import {
  EMBEDDED_SENTINEL,
  LOCAL_WRAP_INTERVAL_MS,
  reindexForceWarning,
  runReindex,
  runReindexCore,
} from './reindex.ts';

// The test mocks the Ollama embed server. We point ROBIN_USER_DATA_DIR at a temp dir
// and seed a models.yaml that uses Ollama against a localhost stub so the reindex pass
// runs against deterministic vectors instead of a real GPU model.

interface StubServer {
  close: () => Promise<void>;
  port: number;
  callCount: () => number;
}

async function startStubOllama(dim = 3072): Promise<StubServer> {
  const { createServer } = await import('node:http');
  let calls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/embed' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        // Deterministic vector: hash the prompt to a seed, fill the vector with a pattern.
        const parsed = JSON.parse(body) as { input: string[] };
        // Count embedded texts (not HTTP calls): /api/embed takes a batch per request.
        calls += parsed.input.length;
        const embeddings = parsed.input.map((text) => {
          const seed = text.length;
          return new Array<number>(dim).fill(0).map((_, i) => (seed + i) / (dim * 100));
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad addr');
  return {
    port: addr.port,
    callCount: () => calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe('robin reindex', () => {
  let tmpRoot: string;
  let dataDir: string;
  let stub: StubServer;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'robin-reindex-test-'));
    dataDir = join(tmpRoot, 'user-data');
    mkdirSync(join(dataDir, 'config'), { recursive: true });
    mkdirSync(join(dataDir, 'state', 'db'), { recursive: true });
    process.env.ROBIN_USER_DATA_DIR = dataDir;
    stub = await startStubOllama(3072);
    writeFileSync(
      join(dataDir, 'config', 'models.yaml'),
      `roles:\n  embed:\n    provider: ollama\n    baseUrl: http://127.0.0.1:${stub.port}\n    model: stub-embed\n`,
    );
    const db = openDb(dbFilePath(dataDir));
    applyMigrations(db, allMigrations);
    closeDb(db);
  });

  afterEach(async () => {
    delete process.env.ROBIN_USER_DATA_DIR;
    await stub.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('embeds rows in events_content that have NULL embedding', async () => {
    const db = openDb(dbFilePath(dataDir));
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?), (?, ?), (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'one',
      '2026-05-19T00:01:00Z',
      'two-text',
      '2026-05-19T00:02:00Z',
      'three-here',
    );
    closeDb(db);

    const report = await runReindex();
    assert.equal(report.total_eligible, 3);
    assert.equal(report.embedded, 3);
    assert.equal(report.failed, 0);
    assert.equal(stub.callCount(), 3);

    const db2 = openDb(dbFilePath(dataDir));
    const filled = db2
      .prepare(`SELECT COUNT(*) AS n FROM events_content WHERE embedding IS NOT NULL`)
      .get() as { n: number };
    closeDb(db2);
    assert.equal(filled.n, 3);
  });

  it('embeds a body stored as a BLOB (Buffer) — the box-drawing-char regression', async () => {
    // Reproduces a regression where bodies written with a Buffer binding land with
    // BLOB affinity despite the TEXT column, and read back as Node Buffers. Before the fix,
    // the Buffer reached Ollama as a JSON object and the embed call 400'd. The stub here
    // reads `text.length`, so a non-string prompt would crash → 500 → failed row.
    const db = openDb(dbFilePath(dataDir));
    const blobBody = Buffer.from('━'.repeat(2000), 'utf8');
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      blobBody,
    );
    // Confirm the row really has BLOB affinity, mirroring the live DB.
    const stored = db
      .prepare(`SELECT typeof(body) AS t FROM events_content WHERE id = 1`)
      .get() as { t: string };
    assert.equal(stored.t, 'blob');
    closeDb(db);

    const report = await runReindex();
    assert.equal(report.total_eligible, 1);
    assert.equal(report.embedded, 1);
    assert.equal(report.failed, 0);
    assert.equal(report.errors.length, 0);
    assert.equal(stub.callCount(), 1);

    const db2 = openDb(dbFilePath(dataDir));
    const filled = db2
      .prepare(`SELECT COUNT(*) AS n FROM events_content WHERE embedding IS NOT NULL`)
      .get() as { n: number };
    closeDb(db2);
    assert.equal(filled.n, 1);
  });

  it('skips rows that already have an embedding', async () => {
    const db = openDb(dbFilePath(dataDir));
    const dummy = Buffer.alloc(3072 * 4); // zero-filled float32[3072]
    db.prepare(`INSERT INTO events_content (ts, body, embedding) VALUES (?, ?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'already-done',
      dummy,
    );
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:01:00Z',
      'needs-it',
    );
    closeDb(db);

    const report = await runReindex();
    assert.equal(report.total_eligible, 1);
    assert.equal(report.embedded, 1);
    assert.equal(stub.callCount(), 1);
  });

  it('--limit caps the work', async () => {
    const db = openDb(dbFilePath(dataDir));
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 5; i++) ins.run('2026-05-19T00:00:00Z', `row-${i}`);
    closeDb(db);

    const report = await runReindex({ limit: 2 });
    assert.equal(report.total_eligible, 2);
    assert.equal(report.embedded, 2);
    assert.equal(stub.callCount(), 2);
  });

  it('reports missing embed role cleanly', async () => {
    writeFileSync(join(dataDir, 'config', 'models.yaml'), `roles: {}\n`);
    const report = await runReindex();
    assert.equal(report.embedded, 0);
    assert.match(report.errors[0] ?? '', /no embed role configured/);
  });

  it('--ids restricts embed to the named rows', async () => {
    const db = openDb(dbFilePath(dataDir));
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 5; i++) ins.run('2026-05-19T00:00:00Z', `row-${i}`);
    closeDb(db);

    const report = await runReindex({ ids: [2, 4] });
    assert.equal(report.total_eligible, 2);
    assert.equal(report.embedded, 2);
    assert.equal(stub.callCount(), 2);

    const db2 = openDb(dbFilePath(dataDir));
    const filledIds = db2
      .prepare(`SELECT id FROM events_content WHERE embedding IS NOT NULL ORDER BY id`)
      .all() as Array<{ id: number }>;
    closeDb(db2);
    assert.deepEqual(
      filledIds.map((r) => r.id),
      [2, 4],
    );
  });

  it('--ids without --force skips already-embedded rows in the set', async () => {
    const db = openDb(dbFilePath(dataDir));
    const dummy = Buffer.alloc(3072 * 4);
    db.prepare(`INSERT INTO events_content (ts, body, embedding) VALUES (?, ?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'already-embedded',
      dummy,
    );
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:01:00Z',
      'still-null',
    );
    closeDb(db);

    const report = await runReindex({ ids: [1, 2] });
    assert.equal(report.total_eligible, 1, 'id=1 is already embedded → excluded');
    assert.equal(report.embedded, 1);
    assert.equal(stub.callCount(), 1);
  });

  it('--ids with --force re-embeds even rows that already have an embedding', async () => {
    const db = openDb(dbFilePath(dataDir));
    const dummy = Buffer.alloc(3072 * 4);
    db.prepare(`INSERT INTO events_content (ts, body, embedding) VALUES (?, ?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'already-embedded',
      dummy,
    );
    closeDb(db);

    const report = await runReindex({ ids: [1], force: true });
    assert.equal(report.total_eligible, 1);
    assert.equal(report.embedded, 1);
    assert.equal(stub.callCount(), 1);
  });

  it('--force (no ids) also wipes the local vector index', async () => {
    const db = openDb(dbFilePath(dataDir));
    db.prepare(`INSERT INTO events_content (ts, body, embedding) VALUES (?, ?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'already-embedded',
      Buffer.alloc(3072 * 4),
    );
    writeLocalVec(db, 1, new Array(1024).fill(0.03));
    closeDb(db);

    await runReindex({ force: true });

    const after = openDb(dbFilePath(dataDir));
    const n = (after.prepare(`SELECT count(*) AS n FROM events_vec_local`).get() as { n: number })
      .n;
    closeDb(after);
    assert.equal(n, 0);
  });

  it('applies pending migrations first, so --local works on a DB without migration 041', async () => {
    rmSync(join(dataDir, 'state', 'db'), { recursive: true, force: true });
    mkdirSync(join(dataDir, 'state', 'db'), { recursive: true });
    const old = openDb(dbFilePath(dataDir));
    applyMigrations(
      old,
      allMigrations.filter((m) => m.version < 41),
    );
    old
      .prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`)
      .run('2026-05-19T00:00:00Z', 'a knitting pattern');
    closeDb(old);
    const local = await startStubOllama(1024);
    try {
      writeFileSync(
        join(dataDir, 'config', 'models.yaml'),
        `roles:\n  embed-local:\n    provider: ollama\n    baseUrl: http://127.0.0.1:${local.port}\n    model: stub-local\n`,
      );
      const report = await runReindex({ space: 'local' });
      assert.deepEqual(report.errors, []);
      assert.equal(report.embedded, 1);
    } finally {
      await local.close();
    }
  });
});

test('reindexForceWarning: only a Gemini --force without --ids warns about the local index', () => {
  assert.match(String(reindexForceWarning({ force: true })), /wipes the local/);
  assert.match(String(reindexForceWarning({ force: true, space: 'gemini' })), /takes hours/);
  assert.equal(reindexForceWarning({}), null);
  assert.equal(reindexForceWarning({ force: true, space: 'local' }), null);
  assert.equal(reindexForceWarning({ force: true, ids: [3] }), null);
});

// --- Embed policy: noise kinds are never vectorized (Tier 1) ---

function freshPolicyDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-reindex-policy-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function mockEmbedLLM(): LLMDispatcher {
  const provider: LLMProvider = {
    name: 'mock',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('nope');
    },
    embed: async (text: string | string[]) => {
      const arr = Array.isArray(text) ? text : [text];
      return arr.map(() => new Array(3072).fill(0.1));
    },
  };
  const d = new LLMDispatcher();
  d.register('e', provider);
  d.assign('embed', 'e');
  return d;
}

function isEmbedded(db: ReturnType<typeof openDb>, contentId?: number): boolean {
  const r = db
    .prepare(`SELECT embedding IS NOT NULL AS e FROM events_content WHERE id = ?`)
    .get(contentId) as { e: number };
  return r.e === 1;
}

test('reindex embeds high-value kinds and skips denied noise kinds', async () => {
  const db = freshPolicyDb();
  const keep = ingest(db, null, {
    kind: 'knowledge.doc',
    source: 's',
    content: 'sam baking note',
  });
  const denyWeather = ingest(db, null, {
    kind: 'weather.current',
    source: 's',
    content: 'clear 20C',
  });
  const denyTick = ingest(db, null, {
    kind: 'integration.finance_quote.tick',
    source: 's',
    content: 'tick ok',
  });

  const report = await runReindexCore(db, mockEmbedLLM());

  assert.equal(report.embedded, 1, 'only the embeddable row should be embedded');
  assert.equal(isEmbedded(db, keep.contentId), true);
  assert.equal(isEmbedded(db, denyWeather.contentId), false);
  assert.equal(isEmbedded(db, denyTick.contentId), false);

  const vecCount = db.prepare(`SELECT count(*) AS n FROM events_vec`).get() as { n: number };
  assert.equal(vecCount.n, 1, 'vec index holds only the kept row');
  closeDb(db);
});

test('reindex --force re-embeds eligible rows but still skips denied kinds', async () => {
  const db = freshPolicyDb();
  ingest(db, null, { kind: 'belief.update', source: 's', content: 'sam owns an Acme X1' });
  ingest(db, null, { kind: 'integration.chrome.visit', source: 's', content: 'visited a page' });

  const report = await runReindexCore(db, mockEmbedLLM(), { force: true });
  assert.equal(report.embedded, 1);
  closeDb(db);
});

test('reindex still embeds orphan content rows (no event) — preserves prior behavior', async () => {
  const db = freshPolicyDb();
  db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
    '2026-05-19T00:00:00Z',
    'orphan content with no event row',
  );
  const report = await runReindexCore(db, mockEmbedLLM());
  assert.equal(report.embedded, 1);
  closeDb(db);
});

test('reindex stores a 1-byte sentinel in events_content.embedding, not the full vector', async () => {
  const db = freshPolicyDb();
  const e = ingest(db, null, { kind: 'knowledge.doc', source: 's', content: 'note' });
  await runReindexCore(db, mockEmbedLLM());

  // The 3072-d float32 vector lives ONLY in events_vec; events_content.embedding is a
  // tiny sentinel that the embedder eligibility query NULL-checks, avoiding storing
  // a second copy of the full vector in events_content.
  const row = db
    .prepare(`SELECT length(embedding) AS len FROM events_content WHERE id = ?`)
    .get(e.contentId) as { len: number };
  assert.equal(row.len, EMBEDDED_SENTINEL.length);
  assert.equal(EMBEDDED_SENTINEL.length, 1, 'sentinel must be a single byte');

  const vec = db
    .prepare(`SELECT count(*) AS n FROM events_vec WHERE rowid = ?`)
    .get(e.contentId) as {
    n: number;
  };
  assert.equal(vec.n, 1, 'full vector retained in events_vec');
  closeDb(db);
});

describe('runReindexCore space=local', () => {
  function localDb() {
    const dir = mkdtempSync(join(tmpdir(), 'robin-reindex-local-'));
    mkdirSync(join(dir, 'state', 'db'), { recursive: true });
    const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
    applyMigrations(db, allMigrations);
    return db;
  }
  function localLlm(): LLMDispatcher {
    const p = {
      name: 'ollama',
      capabilities: new Set(['embed-local']),
      meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
      embedModelId: 'm1',
      invoke: async () => {
        throw new Error('no');
      },
      embed: async (t: string | string[]) =>
        (Array.isArray(t) ? t : [t]).map(() => new Array(1024).fill(0.03)),
    } as unknown as LLMProvider;
    const llm = new LLMDispatcher();
    llm.register('l', p);
    llm.assign('embed-local', 'l');
    return llm;
  }

  it('embeds only rows missing a local vector, leaves Gemini state alone, is resumable', async () => {
    const db = localDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 5; i++) ins.run('2026-05-19T00:00:00Z', `r${i}`);
    const llm = localLlm();
    const first = await runReindexCore(db, llm, { space: 'local', limit: 3 });
    assert.equal(first.embedded, 3);
    const second = await runReindexCore(db, llm, { space: 'local' });
    assert.equal(second.embedded, 2);
    const third = await runReindexCore(db, llm, { space: 'local' });
    assert.equal(third.total_eligible, 0);
    const n = db.prepare(`SELECT COUNT(*) AS c FROM events_vec_local`).get() as { c: number };
    assert.equal(n.c, 5);
    const g = db
      .prepare(`SELECT COUNT(*) AS c FROM events_content WHERE embedding IS NOT NULL`)
      .get() as {
      c: number;
    };
    assert.equal(g.c, 0);
    closeDb(db);
  });

  it('reports a clear error when no embed-local role exists', async () => {
    const db = localDb();
    const r = await runReindexCore(db, new LLMDispatcher(), { space: 'local' });
    assert.match(r.errors[0] ?? '', /embed-local/);
    closeDb(db);
  });

  it('--force rebuilds after a model change', async () => {
    const db = localDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'a',
    );
    db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES ('model', 'old')`).run();
    const llm = localLlm();
    const blocked = await runReindexCore(db, llm, { space: 'local' });
    assert.equal(blocked.embedded, 0);
    assert.match(blocked.errors[0] ?? '', /model changed/);
    const forced = await runReindexCore(db, llm, { space: 'local', force: true });
    assert.equal(forced.embedded, 1);
    const m = db.prepare(`SELECT value FROM local_embed_meta WHERE key='model'`).get() as {
      value: string;
    };
    assert.equal(m.value, 'm1');
    closeDb(db);
  });

  /** Records the `after` argument of every missing-row selection (the local pass's scan). */
  function spyScans(db: ReturnType<typeof localDb>): number[] {
    const seen: number[] = [];
    const prepare = db.prepare.bind(db);
    (db as { prepare: unknown }).prepare = (sql: string) => {
      const st = prepare(sql);
      if (!sql.includes('WHERE c.id > ?')) return st;
      const all = st.all.bind(st);
      (st as { all: unknown }).all = (...a: unknown[]) => {
        seen.push(Number(a[0]));
        return all(...(a as []));
      };
      return st;
    };
    return seen;
  }

  it('an idle pass on a synced index does not rescan from id 0 every tick', async () => {
    const db = localDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 5; i++) ins.run('2026-05-19T00:00:00Z', `r${i}`);
    const llm = localLlm();
    assert.equal((await runReindexCore(db, llm, { space: 'local' })).embedded, 5);
    const scans = spyScans(db);
    for (let tick = 0; tick < 5; tick++) {
      const r = await runReindexCore(db, llm, { space: 'local' });
      assert.equal(r.total_eligible, 0);
    }
    // First idle tick: the one wrap per interval (none recorded yet); then cursor-only.
    assert.deepEqual(scans, [5, 0, 5, 5, 5, 5]);
    closeDb(db);
  });

  it('rows that failed behind the cursor are retried once the wrap interval has passed', async () => {
    const db = localDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    ins.run('2026-05-19T00:00:00Z', 'bad-0');
    ins.run('2026-05-19T00:00:00Z', 'good-1');
    ins.run('2026-05-19T00:00:00Z', 'good-2');
    let poison = true;
    const p = {
      name: 'ollama',
      capabilities: new Set(['embed-local']),
      meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
      embedModelId: 'm1',
      invoke: async () => {
        throw new Error('no');
      },
      embed: async (t: string | string[]) =>
        (Array.isArray(t) ? t : [t]).map((x) =>
          poison && x.startsWith('bad') ? [] : new Array(1024).fill(0.03),
        ),
    } as unknown as LLMProvider;
    const llm = new LLMDispatcher();
    llm.register('l', p);
    llm.assign('embed-local', 'l');
    const count = () =>
      (db.prepare(`SELECT COUNT(*) AS c FROM events_vec_local`).get() as { c: number }).c;
    await runReindexCore(db, llm, { space: 'local' });
    assert.equal(count(), 2, 'the poison row failed; the cursor walked past it');
    poison = false;
    await runReindexCore(db, llm, { space: 'local' }); // first wrap: retried and now embedded
    assert.equal(count(), 3);

    // A second poison row behind the cursor waits for the next wrap, not the next tick.
    db.prepare(`DELETE FROM events_vec_local WHERE rowid = 2`).run();
    await runReindexCore(db, llm, { space: 'local' });
    assert.equal(count(), 2, 'within the interval: no rescan');
    db.prepare(`UPDATE local_embed_meta SET value = ? WHERE key = 'local_last_wrap_at'`).run(
      String(Date.now() - LOCAL_WRAP_INTERVAL_MS - 1),
    );
    await runReindexCore(db, llm, { space: 'local' });
    assert.equal(count(), 3, 'interval passed: the wrap retried it');
    closeDb(db);
  });

  it('a manual backfill (rescan) starts from id 0 regardless of the cursor', async () => {
    const db = localDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 3; i++) ins.run('2026-05-19T00:00:00Z', `r${i}`);
    db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES ('local_cursor', '3')`).run();
    db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES ('local_last_wrap_at', ?)`).run(
      String(Date.now()),
    );
    const llm = localLlm();
    assert.equal((await runReindexCore(db, llm, { space: 'local' })).embedded, 0);
    assert.equal((await runReindexCore(db, llm, { space: 'local', rescan: true })).embedded, 3);
    closeDb(db);
  });

  it('writes tier partition keys and excludes superseded/retracted beliefs', async () => {
    const db = localDb();
    const b1 = believe(db, null, {
      topic: 'starter-ratio',
      claim: 'feeds starter 1:2:2',
      date: '2026-06-01',
    });
    const b2 = believe(db, null, {
      topic: 'starter-ratio',
      claim: 'feeds starter 1:5:5',
      date: '2026-06-02',
    });
    const r1 = believe(db, null, {
      topic: 'frame-size',
      claim: 'rides 54cm frame',
      date: '2026-06-01',
    });
    const r2 = believe(db, null, {
      topic: 'frame-size',
      claim: 'retracted',
      retracted: true,
      date: '2026-06-02',
    });
    const doc = ingest(db, null, {
      kind: 'knowledge.doc',
      source: 'docs',
      content: 'sourdough crumb guide',
    });
    const sess = ingest(db, null, {
      kind: 'session.captured',
      source: 'claude',
      content: 'casual cycling chat',
    });

    const report = await runReindexCore(db, localLlm(), { space: 'local' });
    assert.equal(report.embedded, 3, 'live belief + doc + session only');

    const rows = db
      .prepare(`SELECT rowid, tier FROM events_vec_local ORDER BY rowid`)
      .all() as Array<{
      rowid: number;
      tier: number | null;
    }>;
    const cid = (eventId: number) =>
      (
        db.prepare(`SELECT content_ref FROM events WHERE id = ?`).get(eventId) as {
          content_ref: number;
        }
      ).content_ref;

    assert.deepEqual(rows, [
      { rowid: cid(b2.eventId), tier: 1 },
      { rowid: doc.contentId, tier: 1 },
      { rowid: sess.contentId, tier: 2 },
    ]);
    for (const staleEventId of [b1.eventId, r1.eventId, r2.eventId]) {
      const c = cid(staleEventId);
      assert.equal(
        rows.some((r) => r.rowid === c),
        false,
        `stale belief content ${c} must not be embedded`,
      );
    }
    closeDb(db);
  });
});

test('reindex (Gemini) writes tier partition keys and excludes superseded/retracted beliefs', async () => {
  const db = freshPolicyDb();
  const b1 = believe(db, null, {
    topic: 'chain-type',
    claim: 'uses 11-speed chain',
    date: '2026-06-01',
  });
  const b2 = believe(db, null, {
    topic: 'chain-type',
    claim: 'uses 12-speed chain',
    date: '2026-06-02',
  });
  const r1 = believe(db, null, {
    topic: 'yarn-brand',
    claim: 'knits cascade wool',
    date: '2026-06-01',
  });
  const r2 = believe(db, null, {
    topic: 'yarn-brand',
    claim: 'retracted',
    retracted: true,
    date: '2026-06-02',
  });
  const sec = ingest(db, null, {
    kind: 'knowledge.doc.section',
    source: 'docs',
    content: 'fermentation schedule',
  });
  const sess = ingest(db, null, {
    kind: 'session.captured',
    source: 'claude',
    content: 'session note',
  });

  const cid = (eventId: number) =>
    (
      db.prepare(`SELECT content_ref FROM events WHERE id = ?`).get(eventId) as {
        content_ref: number;
      }
    ).content_ref;

  const first = await runReindexCore(db, mockEmbedLLM());
  assert.equal(first.embedded, 3);

  const vecRows = db.prepare(`SELECT rowid, tier FROM events_vec ORDER BY rowid`).all() as Array<{
    rowid: number;
    tier: number | null;
  }>;
  assert.deepEqual(vecRows, [
    { rowid: cid(b2.eventId), tier: 1 },
    { rowid: sec.contentId, tier: 1 },
    { rowid: sess.contentId, tier: 2 },
  ]);
  for (const stale of [b1.eventId, r1.eventId, r2.eventId]) {
    assert.equal(isEmbedded(db, cid(stale)), false);
  }

  // --force must also exclude superseded/retracted beliefs
  const forced = await runReindexCore(db, mockEmbedLLM(), { force: true });
  assert.equal(forced.embedded, 3);
  closeDb(db);
});

test('runReindexCore tolerates a pre-047 DB without belief_heads or tier column', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-reindex-pre047-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(
    db,
    allMigrations.filter((m) => m.version < 47),
  );
  ingest(db, null, { kind: 'knowledge.doc', source: 'docs', content: 'pre-047 guide' });
  const r = await runReindexCore(db, mockEmbedLLM());
  assert.equal(r.embedded, 1);
  assert.deepEqual(r.errors, []);
  closeDb(db);
});

test('runReindexCore chunks write transactions to <=25 rows and yields via setImmediate between chunks (Gemini & local)', async () => {
  for (const space of ['gemini', 'local'] as const) {
    const db = freshPolicyDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    db.transaction(() => {
      for (let i = 0; i < 60; i++) {
        ins.run('2026-06-01T00:00:00Z', `sourdough batch loaf ${i}`);
      }
    })();

    const vecTable = space === 'local' ? 'events_vec_local' : 'events_vec';
    const txBatchSizes: number[] = [];
    let currentTxWrites: number | null = null;
    let totalWrites = 0;

    const origPrepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes(`INSERT INTO ${vecTable}`)) {
        const origRun = stmt.run.bind(stmt);
        (stmt as { run: unknown }).run = (...args: unknown[]) => {
          totalWrites++;
          if (currentTxWrites !== null) currentTxWrites++;
          return origRun(...(args as []));
        };
      }
      return stmt;
    }) as typeof db.prepare;

    const origTransaction = db.transaction.bind(db);
    db.transaction = ((fn: (...a: unknown[]) => unknown) => {
      const wrapped = origTransaction((...a: unknown[]) => {
        currentTxWrites = 0;
        try {
          return fn(...a);
        } finally {
          if (currentTxWrites > 0) txBatchSizes.push(currentTxWrites);
          currentTxWrites = null;
        }
      });
      return wrapped;
    }) as typeof db.transaction;

    const dims = space === 'local' ? 1024 : 3072;
    const role = space === 'local' ? 'embed-local' : 'embed';
    const p: LLMProvider = {
      name: 'mock',
      capabilities: new Set(['embed']),
      meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
      embedModelId: space === 'local' ? 'qwen3-embedding:0.6b' : 'gemini-embed-001',
      invoke: async () => {
        throw new Error('no');
      },
      embed: async (text: string | string[]) => {
        const arr = Array.isArray(text) ? text : [text];
        return arr.map(() => new Array(dims).fill(0.03));
      },
    };
    const llm = new LLMDispatcher();
    llm.register('p', p);
    llm.assign(role, 'p');

    const seenMidWriteCounts: number[] = [];
    let probing = true;
    const probe = () => {
      if (!probing) return;
      if (totalWrites > 0 && totalWrites < 60) seenMidWriteCounts.push(totalWrites);
      setImmediate(probe);
    };
    setImmediate(probe);

    const report = await runReindexCore(db, llm, { space });
    probing = false;

    assert.equal(report.embedded, 60);
    assert.equal(report.failed, 0);
    assert.ok(
      txBatchSizes.length >= 3,
      `expected >=3 chunk transactions for 60 rows, got ${JSON.stringify(txBatchSizes)}`,
    );
    assert.ok(
      txBatchSizes.every((n) => n <= 25),
      `every write transaction must write <=25 rows, got ${JSON.stringify(txBatchSizes)}`,
    );
    assert.equal(
      txBatchSizes.reduce((a, b) => a + b, 0),
      60,
      'all 60 writes must occur inside chunked transactions',
    );
    assert.ok(
      seenMidWriteCounts.length >= 2,
      `expected setImmediate probes to observe >=2 yields between chunks, got ${JSON.stringify(seenMidWriteCounts)}`,
    );
    closeDb(db);
  }
});
