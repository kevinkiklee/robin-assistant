import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scrubMacOnlyRows, snapshotDb } from '../../../lib/cloud/transfer.ts';
import { closeDb, openDb, type RobinDb } from '../db.ts';
import { ingest } from '../ingest.ts';
import { quantizeToInt8Json } from '../vec-quantize.ts';
import { migration047 } from './047-fast-recall-indexes.ts';
import { allMigrations, applyMigrations } from './index.ts';

function openTempDb(prefix = 'robin-mig047-'): { dir: string; dbPath: string; db: RobinDb } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const dbPath = join(dir, 'state', 'db', 'robin.sqlite');
  const db = openDb(dbPath);
  return { dir, dbPath, db };
}

function dbBelow47(): { dir: string; dbPath: string; db: RobinDb } {
  const ctx = openTempDb();
  applyMigrations(
    ctx.db,
    allMigrations.filter((m) => m.version < 47),
  );
  return ctx;
}

function dbAt47(): { dir: string; dbPath: string; db: RobinDb } {
  const ctx = openTempDb();
  applyMigrations(ctx.db, [...allMigrations.filter((m) => m.version < 47), migration047]);
  return ctx;
}

function insertEvent(
  db: RobinDb,
  opts: {
    ts: string;
    kind: string;
    source?: string;
    payload: Record<string, unknown>;
    body?: string | null;
    embedGemini?: number[];
    embedLocal?: number[];
  },
): { eventId: number; contentId: number | null } {
  let contentId: number | null = null;
  if (opts.body !== undefined && opts.body !== null) {
    const cInfo = db
      .prepare(`INSERT INTO events_content (ts, body, embedding) VALUES (?, ?, ?)`)
      .run(opts.ts, opts.body, opts.embedGemini ? Buffer.from([1]) : null);
    contentId = Number(cInfo.lastInsertRowid);
    if (opts.embedGemini) {
      db.prepare(`INSERT INTO events_vec(rowid, embedding) VALUES (?, vec_int8(?))`).run(
        BigInt(contentId),
        quantizeToInt8Json(opts.embedGemini),
      );
    }
    if (opts.embedLocal) {
      db.prepare(`INSERT INTO events_vec_local(rowid, embedding) VALUES (?, vec_int8(?))`).run(
        BigInt(contentId),
        quantizeToInt8Json(opts.embedLocal, 600),
      );
    }
  }
  const eInfo = db
    .prepare(
      `INSERT INTO events (ts, kind, source, status, payload, content_ref)
       VALUES (?, ?, ?, 'ok', ?, ?)`,
    )
    .run(opts.ts, opts.kind, opts.source ?? 'test', JSON.stringify(opts.payload), contentId);
  return { eventId: Number(eInfo.lastInsertRowid), contentId };
}

function oneHot(dims: number, idx: number, val = 0.2): number[] {
  const arr = new Array<number>(dims).fill(0);
  arr[idx] = val;
  return arr;
}

function curatedFtsRowIds(db: RobinDb): number[] {
  const rows = db
    .prepare(`SELECT rowid AS id FROM events_content_curated_fts ORDER BY rowid`)
    .all() as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

function curatedFtsMatch(db: RobinDb, query: string): Array<{ rowid: number; body: string }> {
  return db
    .prepare(
      `SELECT rowid, body FROM events_content_curated_fts WHERE events_content_curated_fts MATCH ? ORDER BY rowid`,
    )
    .all(query) as Array<{ rowid: number; body: string }>;
}

test('047 upgrades from 046: backfills belief_heads, curated_fts, partitioned vec0, and habit_embeddings_local', () => {
  const { dir, db } = dbBelow47();
  try {
    // Topic A: older superseded belief + newer live head
    const aOld = insertEvent(db, {
      ts: '2026-10-01T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'sourdough-hydration', retracted: false },
      body: 'Targets 68 percent hydration for country loaves',
      embedGemini: oneHot(3072, 0),
      embedLocal: oneHot(1024, 0),
    });
    const aLive = insertEvent(db, {
      ts: '2026-10-05T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'sourdough-hydration', retracted: false },
      body: 'Targets 75 percent hydration for open crumb',
      embedGemini: oneHot(3072, 1),
      embedLocal: oneHot(1024, 1),
    });

    // Topic B: same-timestamp tiebreak by id DESC
    const bFirst = insertEvent(db, {
      ts: '2026-10-06T12:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'road-cassette', retracted: false },
      body: 'Runs 11-28 cassette on flat routes',
      embedGemini: oneHot(3072, 2),
      embedLocal: oneHot(1024, 2),
    });
    const bSecond = insertEvent(db, {
      ts: '2026-10-06T12:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'road-cassette', retracted: false },
      body: 'Switched to 11-32 cassette for mountain climbs',
      embedGemini: oneHot(3072, 3),
      embedLocal: oneHot(1024, 3),
    });

    // Topic C: live claim later retracted
    const cLive = insertEvent(db, {
      ts: '2026-10-02T09:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'knitting-needles', retracted: false },
      body: 'Uses bamboo circular needles exclusively',
      embedGemini: oneHot(3072, 4),
      embedLocal: oneHot(1024, 4),
    });
    const cRetracted = insertEvent(db, {
      ts: '2026-10-07T09:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'knitting-needles', retracted: true },
      body: 'Retracted bamboo needle preference',
      embedGemini: oneHot(3072, 5),
      embedLocal: oneHot(1024, 5),
    });

    // Topic-less malformed belief.update (should be ignored cleanly)
    insertEvent(db, {
      ts: '2026-10-08T09:00:00.000Z',
      kind: 'belief.update',
      payload: {},
      body: 'Stray topicless belief note',
    });

    // Curated docs and sections
    const doc = insertEvent(db, {
      ts: '2026-10-09T09:00:00.000Z',
      kind: 'knowledge.doc',
      payload: { path: 'content/knowledge/baking/starter.md' },
      body: 'Feed rye levain at 1:4:4 ratio overnight',
      embedGemini: oneHot(3072, 6),
      embedLocal: oneHot(1024, 6),
    });
    const sec = insertEvent(db, {
      ts: '2026-10-09T09:01:00.000Z',
      kind: 'knowledge.doc.section',
      payload: { path: 'content/knowledge/baking/starter.md', section_index: 0 },
      body: 'Autolyse flour and water for 45 minutes',
      embedGemini: oneHot(3072, 7),
      embedLocal: oneHot(1024, 7),
    });

    // Uncurated transcript
    const sess = insertEvent(db, {
      ts: '2026-10-10T09:00:00.000Z',
      kind: 'session.captured',
      payload: { session_id: 's1' },
      body: 'Transcript mentioning hydration cassette and levain',
      embedGemini: oneHot(3072, 8),
      embedLocal: oneHot(1024, 8),
    });

    // Apply migration 047
    applyMigrations(db, [migration047]);

    // 1. belief_heads holds only latest (ts DESC, id DESC) per topic with correct retracted flag
    const heads = db
      .prepare(
        `SELECT topic, head_event_id, content_ref, retracted, ts FROM belief_heads ORDER BY topic`,
      )
      .all() as Array<{
      topic: string;
      head_event_id: number;
      content_ref: number;
      retracted: number;
      ts: string;
    }>;
    assert.deepEqual(heads, [
      {
        topic: 'knitting-needles',
        head_event_id: cRetracted.eventId,
        content_ref: cRetracted.contentId,
        retracted: 1,
        ts: '2026-10-07T09:00:00.000Z',
      },
      {
        topic: 'road-cassette',
        head_event_id: bSecond.eventId,
        content_ref: bSecond.contentId,
        retracted: 0,
        ts: '2026-10-06T12:00:00.000Z',
      },
      {
        topic: 'sourdough-hydration',
        head_event_id: aLive.eventId,
        content_ref: aLive.contentId,
        retracted: 0,
        ts: '2026-10-05T10:00:00.000Z',
      },
    ]);

    // 2. events_content_curated_fts contains ONLY live non-retracted belief heads + docs + sections
    assert.deepEqual(
      curatedFtsRowIds(db),
      [aLive.contentId, bSecond.contentId, doc.contentId, sec.contentId].sort((x, y) => x! - y!),
    );
    assert.equal(curatedFtsMatch(db, 'bamboo').length, 0);
    assert.equal(curatedFtsMatch(db, 'Transcript').length, 0);
    assert.equal(curatedFtsMatch(db, '68').length, 0);
    assert.equal(curatedFtsMatch(db, '75').length, 1);

    // 3. Partitioned vec0 tables: tier=1 curated, tier=2 session, 0 rows for superseded/retracted
    for (const vecTable of ['events_vec', 'events_vec_local'] as const) {
      const rows = db.prepare(`SELECT rowid, tier FROM ${vecTable} ORDER BY rowid`).all() as Array<{
        rowid: number;
        tier: number | null;
      }>;
      assert.deepEqual(rows, [
        { rowid: aLive.contentId, tier: 1 },
        { rowid: bSecond.contentId, tier: 1 },
        { rowid: doc.contentId, tier: 1 },
        { rowid: sec.contentId, tier: 1 },
        { rowid: sess.contentId, tier: 2 },
      ]);
    }

    // Partitioned MATCH query returns only tier = 1 when filtered
    const gemQuery = quantizeToInt8Json(oneHot(3072, 8));
    const gemTier1 = db
      .prepare(
        `SELECT rowid FROM events_vec WHERE embedding MATCH vec_int8(?) AND k = 5 AND tier = 1`,
      )
      .all(gemQuery) as Array<{ rowid: number }>;
    assert.ok(!gemTier1.some((r) => r.rowid === sess.contentId));
    assert.equal(gemTier1.length, 4);

    const locQuery = quantizeToInt8Json(oneHot(1024, 8), 600);
    const locTier1 = db
      .prepare(
        `SELECT rowid FROM events_vec_local WHERE embedding MATCH vec_int8(?) AND k = 5 AND tier = 1`,
      )
      .all(locQuery) as Array<{ rowid: number }>;
    assert.ok(!locTier1.some((r) => r.rowid === sess.contentId));
    assert.equal(locTier1.length, 4);

    // events_content.embedding nulled for superseded/retracted beliefs, preserved for live & session
    for (const droppedId of [
      aOld.contentId,
      bFirst.contentId,
      cLive.contentId,
      cRetracted.contentId,
    ]) {
      const row = db
        .prepare(`SELECT embedding FROM events_content WHERE id = ?`)
        .get(droppedId) as { embedding: Buffer | null };
      assert.equal(row.embedding, null, `expected embedding NULL for stale content ${droppedId}`);
    }
    for (const keptId of [
      aLive.contentId,
      bSecond.contentId,
      doc.contentId,
      sec.contentId,
      sess.contentId,
    ]) {
      const row = db.prepare(`SELECT embedding FROM events_content WHERE id = ?`).get(keptId) as {
        embedding: Buffer | null;
      };
      assert.ok(row.embedding !== null, `expected embedding preserved for content ${keptId}`);
    }

    // 4. events_belief_topic partial index exists and backs topic history lookups
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM events
          WHERE kind = 'belief.update' AND json_extract(payload, '$.topic') = 'road-cassette'
          ORDER BY ts DESC, id DESC LIMIT 1`,
      )
      .all() as Array<{ detail: string }>;
    assert.match(plan.map((p) => p.detail).join(' | '), /events_belief_topic/);

    // 5. habit_embeddings_local exists with expected columns and ON DELETE CASCADE to habits(id)
    const habitCols = db.prepare(`PRAGMA table_info(habit_embeddings_local)`).all() as Array<{
      name: string;
    }>;
    assert.deepEqual(
      habitCols.map((c) => c.name),
      ['habit_id', 'text_sha', 'embedding', 'embedded_at'],
    );
    const hInfo = db
      .prepare(
        `INSERT INTO habits (statement, domain, pattern_kind, first_seen, last_seen, last_reinforced)
         VALUES ('Tends to bake brioche on Sunday mornings', 'baking', 'temporal', '2026-10-01', '2026-10-10', '2026-10-10')`,
      )
      .run();
    const habitId = Number(hInfo.lastInsertRowid);
    db.prepare(
      `INSERT INTO habit_embeddings_local (habit_id, text_sha, embedding, embedded_at)
       VALUES (?, 'sha1', ?, '2026-10-10T10:00:00.000Z')`,
    ).run(habitId, Buffer.from([1, 2, 3, 4]));
    db.prepare(`DELETE FROM habits WHERE id = ?`).run(habitId);
    const remaining = db
      .prepare(`SELECT COUNT(*) AS c FROM habit_embeddings_local WHERE habit_id = ?`)
      .get(habitId) as { c: number };
    assert.equal(remaining.c, 0);
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('047 triggers: newer belief.update updates belief_heads and curated_fts; older ts does not overwrite', () => {
  const { dir, db } = dbAt47();
  try {
    const first = insertEvent(db, {
      ts: '2026-11-05T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'frame-material', retracted: false },
      body: 'Rides a lugged steel touring frame',
    });
    assert.deepEqual(curatedFtsRowIds(db), [first.contentId]);
    assert.equal(curatedFtsMatch(db, 'lugged').length, 1);

    // Out-of-order older insert must NOT overwrite newer head or enter curated_fts
    const older = insertEvent(db, {
      ts: '2026-11-01T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'frame-material', retracted: false },
      body: 'Rode an aluminum commuter frame',
    });
    const headAfterOlder = db
      .prepare(`SELECT head_event_id, content_ref FROM belief_heads WHERE topic = 'frame-material'`)
      .get() as { head_event_id: number; content_ref: number };
    assert.equal(headAfterOlder.head_event_id, first.eventId);
    assert.equal(headAfterOlder.content_ref, first.contentId);
    assert.deepEqual(curatedFtsRowIds(db), [first.contentId]);
    assert.equal(curatedFtsMatch(db, 'aluminum').length, 0);
    assert.ok(older.contentId !== null);

    // Newer belief.update supersedes old content_ref in curated_fts
    const newer = insertEvent(db, {
      ts: '2026-11-08T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'frame-material', retracted: false },
      body: 'Rides a custom titanium gravel frame',
    });
    const headAfterNewer = db
      .prepare(
        `SELECT head_event_id, content_ref, retracted FROM belief_heads WHERE topic = 'frame-material'`,
      )
      .get() as { head_event_id: number; content_ref: number; retracted: number };
    assert.equal(headAfterNewer.head_event_id, newer.eventId);
    assert.equal(headAfterNewer.content_ref, newer.contentId);
    assert.equal(headAfterNewer.retracted, 0);
    assert.deepEqual(curatedFtsRowIds(db), [newer.contentId]);
    assert.equal(curatedFtsMatch(db, 'lugged').length, 0);
    assert.equal(curatedFtsMatch(db, 'titanium').length, 1);
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('047 triggers: retracted belief.update marks retracted = 1 and removes content from curated_fts', () => {
  const { dir, db } = dbAt47();
  try {
    const live = insertEvent(db, {
      ts: '2026-11-01T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'fermentation-temp', retracted: false },
      body: 'Proofs dough at 26 Celsius',
    });
    assert.deepEqual(curatedFtsRowIds(db), [live.contentId]);

    const retracted = insertEvent(db, {
      ts: '2026-11-02T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'fermentation-temp', retracted: true },
      body: 'Retracted temperature claim',
    });
    const head = db
      .prepare(
        `SELECT head_event_id, content_ref, retracted FROM belief_heads WHERE topic = 'fermentation-temp'`,
      )
      .get() as { head_event_id: number; content_ref: number; retracted: number };
    assert.equal(head.head_event_id, retracted.eventId);
    assert.equal(head.content_ref, retracted.contentId);
    assert.equal(head.retracted, 1);
    assert.deepEqual(curatedFtsRowIds(db), []);
    assert.equal(curatedFtsMatch(db, 'Celsius').length, 0);
    assert.equal(curatedFtsMatch(db, 'Retracted').length, 0);
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('047 triggers: UPDATE events topic rename recomputes BOTH old and new topic in belief_heads and curated_fts', () => {
  const { dir, db } = dbAt47();
  try {
    // Old topic has an earlier superseded belief + a newer head
    const oldFirst = insertEvent(db, {
      ts: '2026-11-01T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'old-bread-topic', retracted: false },
      body: 'Bakes boules in a cast iron Dutch oven',
    });
    const oldSecond = insertEvent(db, {
      ts: '2026-11-05T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'old-bread-topic', retracted: false },
      body: 'Bakes batards on a baking steel with steam',
    });

    // Existing head on target topic (older than oldSecond)
    const targetOld = insertEvent(db, {
      ts: '2026-11-03T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'renamed-topic', retracted: false },
      body: 'Previous note under target topic',
    });

    assert.deepEqual(curatedFtsRowIds(db), [oldSecond.contentId, targetOld.contentId]);

    // Rename oldSecond to 'renamed-topic'
    db.prepare(
      `UPDATE events SET payload = json_set(payload, '$.topic', 'renamed-topic') WHERE id = ?`,
    ).run(oldSecond.eventId);

    const oldHead = db
      .prepare(
        `SELECT head_event_id, content_ref FROM belief_heads WHERE topic = 'old-bread-topic'`,
      )
      .get() as { head_event_id: number; content_ref: number } | undefined;
    assert.deepEqual(oldHead, { head_event_id: oldFirst.eventId, content_ref: oldFirst.contentId });

    const newHead = db
      .prepare(`SELECT head_event_id, content_ref FROM belief_heads WHERE topic = 'renamed-topic'`)
      .get() as { head_event_id: number; content_ref: number } | undefined;
    assert.deepEqual(newHead, {
      head_event_id: oldSecond.eventId,
      content_ref: oldSecond.contentId,
    });

    assert.deepEqual(curatedFtsRowIds(db), [oldFirst.contentId, oldSecond.contentId]);
    assert.equal(curatedFtsMatch(db, 'Previous').length, 0);
    assert.equal(curatedFtsMatch(db, 'boules').length, 1);
    assert.equal(curatedFtsMatch(db, 'batards').length, 1);

    // Rename the sole remaining event on 'old-bread-topic' away -> 'old-bread-topic' disappears from belief_heads
    db.prepare(
      `UPDATE events SET payload = json_set(payload, '$.topic', 'another-topic') WHERE id = ?`,
    ).run(oldFirst.eventId);
    const oldAfterClear = db
      .prepare(`SELECT 1 FROM belief_heads WHERE topic = 'old-bread-topic'`)
      .get();
    assert.equal(oldAfterClear, undefined);
    const anotherHead = db
      .prepare(`SELECT head_event_id, content_ref FROM belief_heads WHERE topic = 'another-topic'`)
      .get() as { head_event_id: number; content_ref: number };
    assert.deepEqual(anotherHead, {
      head_event_id: oldFirst.eventId,
      content_ref: oldFirst.contentId,
    });
    assert.deepEqual(curatedFtsRowIds(db), [oldFirst.contentId, oldSecond.contentId]);
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('047 triggers: UPDATE events_content updates curated_fts for curated rows without inserting non-curated rows', () => {
  const { dir, db } = dbAt47();
  try {
    const doc = ingest(db, null, {
      kind: 'knowledge.doc',
      source: 'docs',
      content: 'initial rye flour notes',
      payload: { external_id: 'doc:content/knowledge/rye.md', path: 'content/knowledge/rye.md' },
    });
    const belief = insertEvent(db, {
      ts: '2026-11-05T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'yeast-type', retracted: false },
      body: 'uses wild levain starter',
    });
    const session = ingest(db, null, {
      kind: 'session.captured',
      source: 'capture',
      content: 'casual chat about cycling',
      payload: {},
    });

    db.prepare(`UPDATE events_content SET body = 'updated sourdough notes' WHERE id = ?`).run(
      doc.contentId,
    );
    db.prepare(
      `UPDATE events_content SET body = 'updated levain starter details' WHERE id = ?`,
    ).run(belief.contentId);
    db.prepare(`UPDATE events_content SET body = 'updated sourdough transcript' WHERE id = ?`).run(
      session.contentId,
    );

    const sourdoughMatches = curatedFtsMatch(db, 'sourdough');
    assert.deepEqual(sourdoughMatches, [
      { rowid: doc.contentId!, body: 'updated sourdough notes' },
    ]);
    assert.equal(curatedFtsMatch(db, 'initial').length, 0);
    assert.deepEqual(curatedFtsMatch(db, 'details'), [
      { rowid: belief.contentId!, body: 'updated levain starter details' },
    ]);
    assert.deepEqual(curatedFtsRowIds(db), [doc.contentId, belief.contentId]);
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('047 triggers: direct DELETE on events and events_content cleans curated_fts and recomputes belief_heads', () => {
  const { dir, db } = dbAt47();
  try {
    // 1. Direct delete matching ingest-docs.ts prune (DELETE events, then DELETE events_content)
    const doc = insertEvent(db, {
      ts: '2026-11-01T10:00:00.000Z',
      kind: 'knowledge.doc',
      payload: { path: 'content/knowledge/knit.md' },
      body: 'merino cable sweater pattern',
    });
    const sec = insertEvent(db, {
      ts: '2026-11-01T10:01:00.000Z',
      kind: 'knowledge.doc.section',
      payload: { path: 'content/knowledge/knit.md', section_index: 0 },
      body: 'brioche stitch collar gauge',
    });

    // 2. Belief topic with prior live claim + later retracted head
    const b1 = insertEvent(db, {
      ts: '2026-11-02T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'wool-weight', retracted: false },
      body: 'prefers worsted weight merino yarn',
    });
    const b2 = insertEvent(db, {
      ts: '2026-11-03T10:00:00.000Z',
      kind: 'belief.update',
      payload: { topic: 'wool-weight', retracted: true },
      body: 'retracted wool weight claim',
    });

    assert.deepEqual(curatedFtsRowIds(db), [doc.contentId, sec.contentId]);

    // Delete doc and section like pruneDocEvents
    db.prepare(`DELETE FROM events WHERE id = ?`).run(doc.eventId);
    db.prepare(`DELETE FROM events_content WHERE id = ?`).run(doc.contentId);
    db.prepare(`DELETE FROM events WHERE id = ?`).run(sec.eventId);
    db.prepare(`DELETE FROM events_content WHERE id = ?`).run(sec.contentId);
    assert.deepEqual(curatedFtsRowIds(db), []);
    assert.equal(curatedFtsMatch(db, 'merino').length, 0);
    assert.equal(curatedFtsMatch(db, 'brioche').length, 0);

    // Delete retracted belief head -> promotes b1 back into belief_heads + curated_fts
    db.prepare(`DELETE FROM events WHERE id = ?`).run(b2.eventId);
    db.prepare(`DELETE FROM events_content WHERE id = ?`).run(b2.contentId);
    const promoted = db
      .prepare(
        `SELECT head_event_id, content_ref, retracted FROM belief_heads WHERE topic = 'wool-weight'`,
      )
      .get() as { head_event_id: number; content_ref: number; retracted: number };
    assert.deepEqual(promoted, {
      head_event_id: b1.eventId,
      content_ref: b1.contentId,
      retracted: 0,
    });
    assert.deepEqual(curatedFtsRowIds(db), [b1.contentId]);
    assert.equal(curatedFtsMatch(db, 'worsted').length, 1);

    // Direct DELETE on events_content before deleting events removes from curated_fts
    db.prepare(`DELETE FROM events_content WHERE id = ?`).run(b1.contentId);
    assert.deepEqual(curatedFtsRowIds(db), []);

    // Delete remaining event -> topic removed from belief_heads
    db.prepare(`DELETE FROM events WHERE id = ?`).run(b1.eventId);
    const gone = db.prepare(`SELECT 1 FROM belief_heads WHERE topic = 'wool-weight'`).get();
    assert.equal(gone, undefined);
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('047 + transfer: scrubMacOnlyRows rebuilds events_content_curated_fts so deleted curated text does not survive', () => {
  const { dir, dbPath, db } = dbAt47();
  try {
    ingest(db, null, {
      kind: 'knowledge.doc',
      source: 'local_notes',
      content: 'secret maconly brioche recipe cardamompuff',
      payload: { path: 'content/knowledge/mac.md' },
    });
    ingest(db, null, {
      kind: 'knowledge.doc',
      source: 'docs',
      content: 'shared cycling cadence notes',
      payload: { path: 'content/knowledge/bike.md' },
    });
    closeDb(db);

    const snapPath = join(dir, 'snap.sqlite');
    snapshotDb(dir, snapPath);

    const res = scrubMacOnlyRows(snapPath, {
      liveDbPath: dbPath,
      sources: ['local_notes'],
      userDataDir: dir,
    });
    assert.equal(res.removed, 1);

    const snap = openDb(snapPath);
    try {
      assert.equal(curatedFtsMatch(snap, 'cardamompuff').length, 0);
      assert.equal(curatedFtsMatch(snap, 'cadence').length, 1);
    } finally {
      closeDb(snap);
    }
    const rawBytes = readFileSync(snapPath);
    assert.equal(rawBytes.includes('cardamompuff'), false);
    assert.equal(rawBytes.includes('cadence'), true);
  } finally {
    if (db.open) closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('047 triggers: ingest() in-place upserts and kind transitions keep belief_heads and curated_fts synced', () => {
  const { dir, db } = dbAt47();
  try {
    // 1. In-place upsert on knowledge.doc via external_id
    const firstDoc = ingest(db, null, {
      kind: 'knowledge.doc',
      source: 'docs',
      content: 'pistachio biscotti bake guide',
      payload: {
        external_id: 'doc:content/knowledge/biscotti.md',
        path: 'content/knowledge/biscotti.md',
      },
    });
    assert.equal(curatedFtsMatch(db, 'pistachio').length, 1);

    const updatedDoc = ingest(db, null, {
      kind: 'knowledge.doc',
      source: 'docs',
      content: 'almond cantucci twice-baked recipe',
      payload: {
        external_id: 'doc:content/knowledge/biscotti.md',
        path: 'content/knowledge/biscotti.md',
      },
    });
    assert.equal(updatedDoc.upserted, true);
    assert.equal(updatedDoc.contentId, firstDoc.contentId);
    assert.equal(curatedFtsMatch(db, 'pistachio').length, 0);
    assert.equal(curatedFtsMatch(db, 'cantucci').length, 1);

    // 2. In-place upsert on belief.update toggling retracted flag
    const b = ingest(db, null, {
      kind: 'belief.update',
      source: 'belief',
      content: 'knits winter hats with merino wool',
      payload: {
        topic: 'yarn-fiber',
        retracted: false,
        external_id: 'belief:2026-12-01:yarn-fiber',
      },
    });
    assert.equal(curatedFtsMatch(db, 'merino').length, 1);

    ingest(db, null, {
      kind: 'belief.update',
      source: 'belief',
      content: 'retracted yarn fiber preference',
      payload: {
        topic: 'yarn-fiber',
        retracted: true,
        external_id: 'belief:2026-12-01:yarn-fiber',
      },
    });
    assert.equal(curatedFtsMatch(db, 'merino').length, 0);
    assert.equal(curatedFtsMatch(db, 'retracted').length, 0);

    // 3. Kind change on existing event: session.captured -> knowledge.doc -> session.captured
    const s = ingest(db, null, {
      kind: 'session.captured',
      source: 'capture',
      content: 'campagnolo derailleur cable tension note',
      payload: {},
    });
    assert.equal(curatedFtsMatch(db, 'campagnolo').length, 0);

    db.prepare(`UPDATE events SET kind = 'knowledge.doc' WHERE id = ?`).run(s.eventId);
    assert.equal(curatedFtsMatch(db, 'campagnolo').length, 1);

    db.prepare(`UPDATE events SET kind = 'session.captured' WHERE id = ?`).run(s.eventId);
    assert.equal(curatedFtsMatch(db, 'campagnolo').length, 0);
    assert.ok(b.eventId > 0);
  } finally {
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});
