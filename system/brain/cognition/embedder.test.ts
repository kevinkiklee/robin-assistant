import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { LLMDispatcher } from '../llm/dispatcher.ts';
import type { LLMProvider } from '../llm/types.ts';
import { closeDb, openDb } from '../memory/db.ts';
import { EMBED_MAX_CHARS } from '../memory/embed-content.ts';
import { allMigrations, applyMigrations } from '../memory/migrations/index.ts';
import { insertHabit } from './behavior/habits-store.ts';
import {
  BATTERY_PAUSE_INFO_MS,
  EMBEDDER_LOCAL_WINDOW,
  type EmbedderResult,
  embedderWarnings,
  OFFLINE_NO_LOCAL_WARN_MS,
  runEmbedder,
} from './embedder.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-backfill-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function embedProvider(): LLMProvider {
  return {
    name: 'embed-mock',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('not used');
    },
    embed: async () => [new Array(3072).fill(0.1)],
  };
}

describe('embedder', () => {
  it('returns no-embed when no LLM dispatcher is provided', async () => {
    const db = freshDb();
    const r = await runEmbedder(db, null);
    assert.equal(r.status, 'no-embed');
    assert.equal(r.embedded, 0);
    closeDb(db);
  });

  it('returns no-embed when the embed role is missing', async () => {
    const db = freshDb();
    const llm = new LLMDispatcher(); // no providers registered
    const r = await runEmbedder(db, llm);
    assert.equal(r.status, 'no-embed');
    closeDb(db);
  });

  it('embeds NULL-embedding rows up to the batch ceiling', async () => {
    const db = freshDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 5; i++) ins.run('2026-05-19T00:00:00Z', `row-${i}`);

    const llm = new LLMDispatcher();
    llm.register('e', embedProvider());
    llm.assign('embed', 'e');

    const r = await runEmbedder(db, llm, 3);
    assert.equal(r.status, 'ok');
    assert.equal(r.embedded, 3);
    assert.equal(r.failed, 0);
    assert.equal(r.total_eligible, 3);

    // 2 rows still NULL, picked up next tick
    const remaining = db
      .prepare(`SELECT COUNT(*) AS c FROM events_content WHERE embedding IS NULL`)
      .get() as { c: number };
    assert.equal(remaining.c, 2);
    closeDb(db);
  });

  it('is a no-op when no rows need embedding', async () => {
    const db = freshDb();
    const llm = new LLMDispatcher();
    llm.register('e', embedProvider());
    llm.assign('embed', 'e');
    const r = await runEmbedder(db, llm);
    assert.equal(r.status, 'ok');
    assert.equal(r.embedded, 0);
    assert.equal(r.total_eligible, 0);
    closeDb(db);
  });
});

function localProvider(model = 'local-model-a', seen?: string[][]): LLMProvider {
  const p = {
    name: 'ollama',
    capabilities: new Set(['embed-local']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    embedModelId: model,
    invoke: async () => {
      throw new Error('not used');
    },
    embed: async (text: string | string[]) => {
      const texts = Array.isArray(text) ? text : [text];
      seen?.push(texts);
      return texts.map(() => new Array(1024).fill(0.03));
    },
  };
  return p as unknown as LLMProvider;
}

function throwingGemini(): LLMProvider {
  return {
    name: 'gemini-down',
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('not used');
    },
    embed: async () => {
      throw new Error('gemini unreachable');
    },
  };
}

function localCount(db: ReturnType<typeof freshDb>): number {
  return (db.prepare(`SELECT COUNT(*) AS c FROM events_vec_local`).get() as { c: number }).c;
}

describe('embedder local pass', () => {
  it('local pass embeds rows missing a local vector, independent of Gemini state', async () => {
    const db = freshDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 3; i++) ins.run('2026-05-19T00:00:00Z', `row-${i}`);
    const llm = new LLMDispatcher();
    llm.register('g', throwingGemini());
    llm.assign('embed', 'g');
    llm.register('l', localProvider());
    llm.assign('embed-local', 'l');
    const r = await runEmbedder(db, llm);
    assert.equal(r.local_embedded, 3);
    assert.equal(r.local_failed, 0);
    assert.equal(localCount(db), 3);
    closeDb(db);
  });

  it('gemini pass is skipped, not failed, when networkMode is local-only', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'x',
    );
    const llm = new LLMDispatcher();
    llm.register('e', embedProvider());
    llm.assign('embed', 'e');
    llm.register('l', localProvider());
    llm.assign('embed-local', 'l');
    const r = await runEmbedder(db, llm, 200, { networkMode: 'local-only' });
    assert.equal(r.status, 'ok');
    assert.equal(r.gemini_skipped_offline, true);
    assert.equal(r.embedded, 0);
    assert.equal(r.local_embedded, 1);
    const nulls = db
      .prepare(`SELECT COUNT(*) AS c FROM events_content WHERE embedding IS NULL`)
      .get() as { c: number };
    assert.equal(nulls.c, 1, 'gemini embedding untouched');
    closeDb(db);
  });

  it('gemini pass runs as before when online', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'x',
    );
    const llm = new LLMDispatcher();
    llm.register('e', embedProvider());
    llm.assign('embed', 'e');
    const r = await runEmbedder(db, llm, 200, { networkMode: 'online' });
    assert.equal(r.embedded, 1);
    assert.equal(r.gemini_skipped_offline, false);
    assert.equal(r.local_embedded, 0);
    closeDb(db);
  });

  it('local pass embeds a Buffer body as text', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      Buffer.from('buffer body', 'utf8'),
    );
    const seen: string[][] = [];
    const llm = new LLMDispatcher();
    llm.register('l', localProvider('local-model-a', seen));
    llm.assign('embed-local', 'l');
    const r = await runEmbedder(db, llm, 200, { networkMode: 'local-only' });
    assert.equal(r.local_embedded, 1);
    assert.deepEqual(seen.flat(), ['buffer body']);
    closeDb(db);
  });

  it('local pass respects EMBED_MAX_CHARS', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'z'.repeat(EMBED_MAX_CHARS + 500),
    );
    const seen: string[][] = [];
    const llm = new LLMDispatcher();
    llm.register('l', localProvider('local-model-a', seen));
    llm.assign('embed-local', 'l');
    await runEmbedder(db, llm, 200, { networkMode: 'local-only' });
    assert.equal(seen.flat()[0].length, EMBED_MAX_CHARS);
    closeDb(db);
  });

  it('model mismatch stops the local pass with a clear message', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'x',
    );
    db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES ('model', 'old-model')`).run();
    const llm = new LLMDispatcher();
    llm.register('l', localProvider('local-model-b'));
    llm.assign('embed-local', 'l');
    const r = await runEmbedder(db, llm, 200, { networkMode: 'local-only' });
    assert.equal(r.local_embedded, 0);
    assert.equal(localCount(db), 0);
    assert.match(r.message ?? '', /local embedding model changed.*reindex --local --force/);
    closeDb(db);
  });

  it('local pass is skipped when no embed-local role is configured', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'x',
    );
    const llm = new LLMDispatcher();
    llm.register('e', embedProvider());
    llm.assign('embed', 'e');
    const r = await runEmbedder(db, llm);
    assert.equal(r.local_embedded, 0);
    assert.equal(localCount(db), 0);
    closeDb(db);
  });

  it('local pass embeds pending soft and graduated habits into habit_embeddings_local', async () => {
    const db = freshDb();
    const soft = insertHabit(db, {
      statement: 'tends to bake sourdough on Sundays',
      domain: 'creative',
      patternKind: 'temporal',
      status: 'soft',
    });
    const grad = insertHabit(db, {
      statement: 'prefers wool yarn for winter sweaters',
      domain: 'preferences',
      patternKind: 'preference',
      status: 'graduated',
    });
    const ret = insertHabit(db, {
      statement: 'retired habit pattern',
      domain: 'creative',
      patternKind: 'temporal',
      status: 'retired',
    });

    const seen: string[][] = [];
    const llm = new LLMDispatcher();
    llm.register('l', localProvider('local-model-a', seen));
    llm.assign('embed-local', 'l');

    const r1 = await runEmbedder(db, llm, 200, { networkMode: 'local-only' });
    assert.equal(r1.status, 'ok');
    assert.equal(r1.local_pass, true);

    const rows = db
      .prepare(`SELECT habit_id FROM habit_embeddings_local ORDER BY habit_id`)
      .all() as Array<{ habit_id: number }>;
    assert.deepEqual(
      rows.map((row) => row.habit_id),
      [soft.id, grad.id],
    );
    assert.equal(
      db.prepare(`SELECT 1 FROM habit_embeddings_local WHERE habit_id = ?`).get(ret.id),
      undefined,
    );

    // Second tick with unchanged habits skips re-embedding them.
    seen.length = 0;
    await runEmbedder(db, llm, 200, { networkMode: 'local-only' });
    assert.deepEqual(seen, []);
    closeDb(db);
  });

  it('local pass skips habit embedding when local model changed', async () => {
    const db = freshDb();
    insertHabit(db, {
      statement: 'tends to ride gravel loops on Saturdays',
      domain: 'creative',
      patternKind: 'temporal',
      status: 'soft',
    });
    db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES ('model', 'old-model')`).run();

    const llm = new LLMDispatcher();
    llm.register('l', localProvider('local-model-b'));
    llm.assign('embed-local', 'l');

    const r = await runEmbedder(db, llm, 200, { networkMode: 'local-only' });
    assert.match(r.message ?? '', /local embedding model changed/);
    const count = (
      db.prepare(`SELECT COUNT(*) AS c FROM habit_embeddings_local`).get() as { c: number }
    ).c;
    assert.equal(count, 0);
    closeDb(db);
  });
});

describe('embedder pass independence and cursor', () => {
  it('a Gemini-side throw does not skip the local pass', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'x',
    );
    const llm = new LLMDispatcher();
    // `embed` getter throws inside runReindexCore (outside its own try), not a provider error.
    const bad = {
      name: 'bad',
      capabilities: new Set(['embed']),
      meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
      invoke: async () => {
        throw new Error('no');
      },
      get embed(): never {
        throw new Error('gemini dependency exploded');
      },
    } as unknown as LLMProvider;
    llm.register('g', bad);
    llm.assign('embed', 'g');
    llm.register('l', localProvider());
    llm.assign('embed-local', 'l');
    const r = await runEmbedder(db, llm);
    assert.equal(r.local_embedded, 1);
    assert.match(r.message ?? '', /gemini dependency exploded/);
    assert.equal(r.status, 'skipped');
    assert.equal(r.local_pass, true);
    const logged = embedderWarnings(r, {}).map((w) => w.msg);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /Gemini pass failed — the local pass ran/);
    assert.doesNotMatch(logged[0], /not running/);
    closeDb(db);
  });

  it('a local-pass failure leaves the Gemini result unaffected', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'x',
    );
    const llm = new LLMDispatcher();
    llm.register('e', embedProvider());
    llm.assign('embed', 'e');
    const down = localProvider();
    down.embed = async () => {
      throw new Error('ollama down');
    };
    llm.register('l', down);
    llm.assign('embed-local', 'l');
    const r = await runEmbedder(db, llm);
    assert.equal(r.status, 'ok');
    assert.equal(r.embedded, 1);
    assert.equal(r.failed, 0);
    assert.equal(r.local_embedded, 0);
    assert.equal(r.local_failed, 1);
    assert.match(r.message ?? '', /ollama down/);
    closeDb(db);
  });

  it('local pass advances past permanently failing rows (cursor)', async () => {
    const db = freshDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 3; i++) ins.run('2026-05-19T00:00:00Z', `bad-${i}`);
    for (let i = 0; i < 5; i++) ins.run('2026-05-19T00:00:00Z', `good-${i}`);
    const p = localProvider();
    p.embed = async (text: string | string[]) =>
      (Array.isArray(text) ? text : [text]).map((t) =>
        t.startsWith('bad') ? [] : new Array(1024).fill(0.03),
      );
    const llm = new LLMDispatcher();
    llm.register('l', p);
    llm.assign('embed-local', 'l');
    let failedTotal = 0;
    for (let pass = 0; pass < 4; pass++) {
      const r = await runEmbedder(db, llm, 3, { networkMode: 'local-only' });
      failedTotal += r.local_failed;
      if (pass === 0) assert.match(r.message ?? '', /expected 1024-d|no vector/);
    }
    const good = db.prepare(`SELECT COUNT(*) AS c FROM events_vec_local WHERE rowid > 3`).get() as {
      c: number;
    };
    assert.equal(good.c, 5);
    assert.ok(failedTotal >= 3);
    closeDb(db);
  });

  it('local pass refuses to run when the provider exposes no model id', async () => {
    const db = freshDb();
    db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(
      '2026-05-19T00:00:00Z',
      'x',
    );
    const p = localProvider();
    (p as unknown as { embedModelId?: string }).embedModelId = undefined;
    const llm = new LLMDispatcher();
    llm.register('l', p);
    llm.assign('embed-local', 'l');
    const r = await runEmbedder(db, llm, 200, { networkMode: 'local-only' });
    assert.equal(r.local_embedded, 0);
    assert.match(r.message ?? '', /no model id/);
    closeDb(db);
  });
});

describe('embedderWarnings', () => {
  const base: EmbedderResult = {
    status: 'ok',
    embedded: 0,
    failed: 0,
    total_eligible: 0,
    local_embedded: 0,
    local_failed: 0,
    gemini_skipped_offline: false,
  };

  it('a healthy idle tick logs nothing', () => {
    assert.deepEqual(embedderWarnings({ ...base, local_pass: true }, {}), []);
  });

  it('off-network with no embed-local role warns once per hour, not every tick', async () => {
    const db = freshDb();
    const llm = new LLMDispatcher();
    llm.register('e', embedProvider());
    llm.assign('embed', 'e');
    const r = await runEmbedder(db, llm, 200, { networkMode: 'offline' });
    closeDb(db);
    assert.equal(r.status, 'no-embed');
    const throttle = {};
    const t0 = Date.parse('2030-04-01T08:00:00Z');
    let total = 0;
    for (let min = 0; min < 60; min++)
      total += embedderWarnings(r, throttle, t0 + min * 60_000).length;
    assert.equal(total, 1, 'one line in the first hour');
    assert.equal(embedderWarnings(r, throttle, t0 + OFFLINE_NO_LOCAL_WARN_MS).length, 1);
  });

  it('a stalled embedder with no local pass still warns every tick', () => {
    const r = { ...base, status: 'no-embed' as const, message: 'no LLM' };
    const throttle = {};
    assert.match(embedderWarnings(r, throttle)[0]?.msg ?? '', /not running/);
    assert.match(embedderWarnings(r, throttle)[0]?.msg ?? '', /not running/);
  });

  it('ok status keeps the local-trouble and failed-rows warnings', () => {
    const msgs = embedderWarnings({ ...base, local_failed: 2, failed: 1 }, {}).map((w) => w.msg);
    assert.equal(msgs.length, 2);
    assert.match(msgs[0], /local pass had problems/);
    assert.match(msgs[1], /some rows failed/);
  });

  it('battery pause emits an info notice once per hour, not every tick', () => {
    const r: EmbedderResult = {
      ...base,
      local_pass: true,
      local_battery_paused: true,
      local_pending: 120,
      local_embedded: 10,
    };
    const throttle: { offlineNoLocalAt?: number; batteryPausedAt?: number } = {};
    const t0 = Date.parse('2030-04-01T08:00:00Z');
    const emitted: Array<{ level?: string; msg: string }> = [];
    for (let min = 0; min < 60; min++) {
      emitted.push(...embedderWarnings(r, throttle, t0 + min * 60_000));
    }
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].level, 'info');
    assert.match(emitted[0].msg, /battery/i);

    const afterHour = embedderWarnings(r, throttle, t0 + BATTERY_PAUSE_INFO_MS);
    assert.equal(afterHour.length, 1);
    assert.equal(afterHour[0].level, 'info');
  });
});

describe('embedder micro-batching and battery guard', () => {
  it('local pass uses EMBEDDER_LOCAL_WINDOW = 4 per embed-local call', async () => {
    const db = freshDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 0; i < 10; i++) ins.run('2026-06-01T00:00:00Z', `loaf-${i}`);
    const seen: string[][] = [];
    const llm = new LLMDispatcher();
    llm.register('l', localProvider('local-model-a', seen));
    llm.assign('embed-local', 'l');

    assert.equal(EMBEDDER_LOCAL_WINDOW, 4);
    const r = await runEmbedder(db, llm, 200, {
      networkMode: 'local-only',
      isOnBattery: () => false,
    });
    assert.equal(r.local_embedded, 10);
    assert.deepEqual(
      seen.map((b) => b.length),
      [4, 4, 2],
    );
    closeDb(db);
  });

  it('on battery with >50 pending local rows, caps batch to <=10 most recent rows and pauses bulk backfill until AC', async () => {
    const db = freshDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    db.transaction(() => {
      for (let i = 1; i <= 60; i++) ins.run('2026-06-01T00:00:00Z', `backlog-${i}`);
    })();

    const seen: string[][] = [];
    const llm = new LLMDispatcher();
    llm.register('l', localProvider('local-model-a', seen));
    llm.assign('embed-local', 'l');

    let onBattery = true;
    const t1 = await runEmbedder(db, llm, 200, {
      networkMode: 'local-only',
      isOnBattery: () => onBattery,
    });
    assert.equal(t1.local_embedded, 10);
    assert.equal(t1.local_battery_paused, true);
    assert.equal(t1.local_pending, 60);
    assert.ok(
      seen.every((b) => b.length <= 4),
      `micro-batches on battery must still honor window<=4, got ${JSON.stringify(seen.map((b) => b.length))}`,
    );
    const embeddedIds1 = (
      db.prepare(`SELECT rowid FROM events_vec_local ORDER BY rowid`).all() as Array<{
        rowid: number;
      }>
    ).map((r) => r.rowid);
    assert.deepEqual(
      embeddedIds1,
      [51, 52, 53, 54, 55, 56, 57, 58, 59, 60],
      'must embed the 10 most recent rows first',
    );

    // Second tick still on battery with no new rows: bulk backfill remains paused (0 embedded)
    seen.length = 0;
    const t2 = await runEmbedder(db, llm, 200, {
      networkMode: 'local-only',
      isOnBattery: () => onBattery,
    });
    assert.equal(t2.local_embedded, 0);
    assert.equal(t2.local_battery_paused, true);
    assert.equal(localCount(db), 10);

    // Newly-ingested rows while on battery still embed (up to 10/tick)
    for (let i = 61; i <= 63; i++) ins.run('2026-06-01T00:01:00Z', `fresh-${i}`);
    const t3 = await runEmbedder(db, llm, 200, {
      networkMode: 'local-only',
      isOnBattery: () => onBattery,
    });
    assert.equal(t3.local_embedded, 3);
    assert.equal(t3.local_battery_paused, true);
    assert.equal(localCount(db), 13);

    // Back on AC power: bulk backfill resumes and embeds remaining 50 rows
    onBattery = false;
    const t4 = await runEmbedder(db, llm, 200, {
      networkMode: 'local-only',
      isOnBattery: () => onBattery,
    });
    assert.equal(t4.local_embedded, 50);
    assert.equal(t4.local_battery_paused, false);
    assert.equal(localCount(db), 63);
    closeDb(db);
  });

  it('on battery with <=50 pending local rows embeds normally without pausing', async () => {
    const db = freshDb();
    const ins = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`);
    for (let i = 1; i <= 12; i++) ins.run('2026-06-01T00:00:00Z', `small-${i}`);

    const llm = new LLMDispatcher();
    llm.register('l', localProvider());
    llm.assign('embed-local', 'l');

    const r = await runEmbedder(db, llm, 200, {
      networkMode: 'local-only',
      isOnBattery: () => true,
    });
    assert.equal(r.local_embedded, 12);
    assert.equal(r.local_battery_paused ?? false, false);
    assert.equal(localCount(db), 12);
    closeDb(db);
  });
});
