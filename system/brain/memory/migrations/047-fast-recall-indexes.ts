import type { RobinDb } from '../db.ts';
import type { Migration } from './types.ts';

const CURATED_TIER = 1n;
const ARCHIVE_TIER = 2n;

const RETRACTED_SQL = `CASE WHEN json_extract(payload, '$.retracted') IN (1, 'true') THEN 1 ELSE 0 END`;

const curatedPredicateSql = (contentIdExpr: string): string => `(
  EXISTS (SELECT 1 FROM belief_heads bh WHERE bh.content_ref = ${contentIdExpr} AND bh.retracted = 0)
  OR EXISTS (
    SELECT 1 FROM events e
     WHERE e.content_ref = ${contentIdExpr}
       AND e.kind IN ('knowledge.doc', 'knowledge.doc.section')
  )
)`;

/**
 * Rebuild a single content_ref in `events_content_curated_fts` using explicit
 * DELETE + conditional INSERT (FTS5 does not support INSERT OR REPLACE).
 */
function syncCuratedFtsSql(contentRefExpr: string, extraWhere?: string): string {
  const deleteWhere = extraWhere
    ? `rowid = ${contentRefExpr} AND ${extraWhere}`
    : `rowid = ${contentRefExpr}`;
  const insertExtra = extraWhere ? ` AND ${extraWhere}` : '';
  return `
  DELETE FROM events_content_curated_fts WHERE ${deleteWhere};
  INSERT INTO events_content_curated_fts(rowid, body)
  SELECT ec.id, ec.body
    FROM events_content ec
   WHERE ec.id = ${contentRefExpr}${insertExtra}
     AND ${curatedPredicateSql('ec.id')};`;
}

/**
 * Recompute `belief_heads` for a single topic from `events`. When
 * `deleteIfEmpty` is true, removes the topic row if no `belief.update` rows
 * remain for that topic.
 */
function recomputeTopicHeadSql(topicExpr: string, deleteIfEmpty: boolean): string {
  const clearEmpty = deleteIfEmpty
    ? `
  DELETE FROM belief_heads
   WHERE topic = ${topicExpr}
     AND NOT EXISTS (
       SELECT 1 FROM events
        WHERE kind = 'belief.update'
          AND json_extract(payload, '$.topic') = ${topicExpr}
     );`
    : '';
  return `${clearEmpty}
  INSERT INTO belief_heads (topic, head_event_id, content_ref, retracted, ts)
  SELECT json_extract(payload, '$.topic'),
         id,
         content_ref,
         ${RETRACTED_SQL},
         ts
    FROM events
   WHERE kind = 'belief.update'
     AND json_extract(payload, '$.topic') = ${topicExpr}
   ORDER BY ts DESC, id DESC
   LIMIT 1
  ON CONFLICT(topic) DO UPDATE SET
    head_event_id = excluded.head_event_id,
    content_ref   = excluded.content_ref,
    retracted     = excluded.retracted,
    ts            = excluded.ts
  WHERE belief_heads.head_event_id IS NOT excluded.head_event_id
     OR belief_heads.content_ref IS NOT excluded.content_ref
     OR belief_heads.retracted IS NOT excluded.retracted
     OR belief_heads.ts IS NOT excluded.ts;`;
}

function tableExists(db: RobinDb, name: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !==
    undefined
  );
}

/**
 * Rebuild an existing int8 vec0 table with `tier integer partition key`,
 * dropping vectors for superseded/retracted beliefs and assigning `tier = 1n`
 * to live curated rows and `tier = 2n` to all other surviving rows.
 */
function rebuildPartitionedVecTable(
  db: RobinDb,
  table: 'events_vec' | 'events_vec_local',
  dims: number,
  curatedIds: ReadonlySet<number>,
  staleBeliefIds: ReadonlySet<number>,
): void {
  if (!tableExists(db, table)) {
    db.exec(
      `CREATE VIRTUAL TABLE ${table} USING vec0(tier integer partition key, embedding int8[${dims}])`,
    );
    return;
  }
  const staged: Array<{ rowid: bigint; tier: bigint; embedding: Buffer }> = [];
  for (const row of db.prepare(`SELECT rowid, embedding FROM ${table}`).iterate() as Iterable<{
    rowid: number;
    embedding: Buffer;
  }>) {
    if (staleBeliefIds.has(row.rowid)) continue;
    const tier = curatedIds.has(row.rowid) ? CURATED_TIER : ARCHIVE_TIER;
    staged.push({
      rowid: BigInt(row.rowid),
      tier,
      embedding: Buffer.from(row.embedding),
    });
  }

  db.exec(`DROP TABLE ${table}`);
  db.exec(
    `CREATE VIRTUAL TABLE ${table} USING vec0(tier integer partition key, embedding int8[${dims}])`,
  );
  const ins = db.prepare(`INSERT INTO ${table}(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`);
  for (const row of staged) {
    ins.run(row.rowid, row.tier, row.embedding);
  }
}

/**
 * Fast-recall SQLite schema redesign:
 * - Materialized `belief_heads` table + partial `events_belief_topic` index
 * - Standalone `events_content_curated_fts` FTS5 index synced via triggers
 * - Partitioned `events_vec` & `events_vec_local` with `tier integer partition key`
 *   (pruning superseded/retracted belief vectors and nulling their embeddings)
 * - `habit_embeddings_local` cache table with `ON DELETE CASCADE` to `habits(id)`
 */
export const migration047: Migration = {
  version: 47,
  name: 'fast-recall-indexes',
  up: (db) => {
    // 1. Materialized belief heads + topic lookup index
    db.exec(`
      CREATE TABLE IF NOT EXISTS belief_heads (
        topic         TEXT PRIMARY KEY,
        head_event_id INTEGER NOT NULL,
        content_ref   INTEGER,
        retracted     INTEGER NOT NULL DEFAULT 0,
        ts            TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS belief_heads_event ON belief_heads(head_event_id);
      CREATE INDEX IF NOT EXISTS belief_heads_content ON belief_heads(content_ref) WHERE content_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS events_belief_topic
        ON events(json_extract(payload, '$.topic'), ts DESC, id DESC)
        WHERE kind = 'belief.update' AND json_extract(payload, '$.topic') IS NOT NULL;

      DELETE FROM belief_heads;
      INSERT INTO belief_heads (topic, head_event_id, content_ref, retracted, ts)
      SELECT topic, id, content_ref, retracted, ts
        FROM (
          SELECT json_extract(payload, '$.topic') AS topic,
                 id,
                 content_ref,
                 ${RETRACTED_SQL} AS retracted,
                 ts,
                 ROW_NUMBER() OVER (
                   PARTITION BY json_extract(payload, '$.topic')
                   ORDER BY ts DESC, id DESC
                 ) AS rn
            FROM events
           WHERE kind = 'belief.update'
             AND json_extract(payload, '$.topic') IS NOT NULL
        )
       WHERE rn = 1;
    `);

    // 2. Partition live curated ids vs stale/retracted belief ids
    const curatedRows = db
      .prepare(
        `SELECT content_ref AS id FROM belief_heads WHERE retracted = 0 AND content_ref IS NOT NULL
         UNION
         SELECT content_ref AS id FROM events
          WHERE kind IN ('knowledge.doc', 'knowledge.doc.section') AND content_ref IS NOT NULL`,
      )
      .all() as Array<{ id: number }>;
    const curatedIds = new Set(curatedRows.map((r) => r.id));

    const staleRows = db
      .prepare(
        `SELECT DISTINCT e.content_ref AS id
           FROM events e
          WHERE e.kind = 'belief.update'
            AND e.content_ref IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM belief_heads bh
               WHERE bh.content_ref = e.content_ref AND bh.retracted = 0
            )
            AND NOT EXISTS (
              SELECT 1 FROM events e2
               WHERE e2.content_ref = e.content_ref AND e2.kind != 'belief.update'
            )`,
      )
      .all() as Array<{ id: number }>;
    const staleBeliefIds = new Set(staleRows.map((r) => r.id));

    // Null events_content.embedding for stale/retracted beliefs so vec.index_synced stays exact
    db.exec(`
      UPDATE events_content
         SET embedding = NULL
       WHERE embedding IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM events e
            WHERE e.content_ref = events_content.id AND e.kind = 'belief.update'
         )
         AND NOT EXISTS (
           SELECT 1 FROM belief_heads bh
            WHERE bh.content_ref = events_content.id AND bh.retracted = 0
         )
         AND NOT EXISTS (
           SELECT 1 FROM events e2
            WHERE e2.content_ref = events_content.id AND e2.kind != 'belief.update'
         );
    `);

    // 3. Rebuild both vec0 tables with tier integer partition key
    rebuildPartitionedVecTable(db, 'events_vec', 3072, curatedIds, staleBeliefIds);
    rebuildPartitionedVecTable(db, 'events_vec_local', 1024, curatedIds, staleBeliefIds);

    // 4. Standalone live-curated FTS5 table + backfill
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS events_content_curated_fts
        USING fts5(body, tokenize='unicode61');
      DELETE FROM events_content_curated_fts;
      INSERT INTO events_content_curated_fts(rowid, body)
      SELECT ec.id, ec.body
        FROM events_content ec
       WHERE ${curatedPredicateSql('ec.id')};
    `);

    // 5. Local habit embeddings table
    db.exec(`
      CREATE TABLE IF NOT EXISTS habit_embeddings_local (
        habit_id    INTEGER PRIMARY KEY REFERENCES habits(id) ON DELETE CASCADE,
        text_sha    TEXT NOT NULL,
        embedding   BLOB NOT NULL,
        embedded_at TEXT NOT NULL
      );
    `);

    // 6. Atomic sync triggers across events, belief_heads, and events_content
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS events_belief_ai
      AFTER INSERT ON events
      WHEN NEW.kind = 'belief.update' AND json_extract(NEW.payload, '$.topic') IS NOT NULL
      BEGIN
        INSERT INTO belief_heads (topic, head_event_id, content_ref, retracted, ts)
        VALUES (
          json_extract(NEW.payload, '$.topic'),
          NEW.id,
          NEW.content_ref,
          CASE WHEN json_extract(NEW.payload, '$.retracted') IN (1, 'true') THEN 1 ELSE 0 END,
          NEW.ts
        )
        ON CONFLICT(topic) DO UPDATE SET
          head_event_id = excluded.head_event_id,
          content_ref   = excluded.content_ref,
          retracted     = excluded.retracted,
          ts            = excluded.ts
        WHERE excluded.ts > belief_heads.ts
           OR (excluded.ts = belief_heads.ts AND excluded.head_event_id >= belief_heads.head_event_id);
      END;

      CREATE TRIGGER IF NOT EXISTS events_belief_ad
      AFTER DELETE ON events
      WHEN OLD.kind = 'belief.update' AND json_extract(OLD.payload, '$.topic') IS NOT NULL
      BEGIN
        ${recomputeTopicHeadSql("json_extract(OLD.payload, '$.topic')", true)}
      END;

      CREATE TRIGGER IF NOT EXISTS events_belief_au_old
      AFTER UPDATE ON events
      WHEN OLD.kind = 'belief.update'
       AND json_extract(OLD.payload, '$.topic') IS NOT NULL
       AND (
         NEW.kind != 'belief.update'
         OR json_extract(NEW.payload, '$.topic') IS NOT json_extract(OLD.payload, '$.topic')
       )
      BEGIN
        ${recomputeTopicHeadSql("json_extract(OLD.payload, '$.topic')", true)}
      END;

      CREATE TRIGGER IF NOT EXISTS events_belief_au_new
      AFTER UPDATE ON events
      WHEN NEW.kind = 'belief.update'
       AND json_extract(NEW.payload, '$.topic') IS NOT NULL
       AND (
         OLD.kind IS NOT NEW.kind
         OR OLD.id IS NOT NEW.id
         OR OLD.ts IS NOT NEW.ts
         OR OLD.content_ref IS NOT NEW.content_ref
         OR json_extract(OLD.payload, '$.topic') IS NOT json_extract(NEW.payload, '$.topic')
         OR (CASE WHEN json_extract(OLD.payload, '$.retracted') IN (1, 'true') THEN 1 ELSE 0 END)
            != (CASE WHEN json_extract(NEW.payload, '$.retracted') IN (1, 'true') THEN 1 ELSE 0 END)
       )
      BEGIN
        ${recomputeTopicHeadSql("json_extract(NEW.payload, '$.topic')", false)}
      END;

      CREATE TRIGGER IF NOT EXISTS belief_heads_ai
      AFTER INSERT ON belief_heads
      WHEN NEW.retracted = 0 AND NEW.content_ref IS NOT NULL
      BEGIN
        DELETE FROM events_content_curated_fts WHERE rowid = NEW.content_ref;
        INSERT INTO events_content_curated_fts(rowid, body)
        SELECT ec.id, ec.body FROM events_content ec WHERE ec.id = NEW.content_ref;
      END;

      CREATE TRIGGER IF NOT EXISTS belief_heads_ad
      AFTER DELETE ON belief_heads
      WHEN OLD.content_ref IS NOT NULL
      BEGIN
        ${syncCuratedFtsSql('OLD.content_ref')}
      END;

      CREATE TRIGGER IF NOT EXISTS belief_heads_au
      AFTER UPDATE ON belief_heads
      WHEN OLD.content_ref IS NOT NEW.content_ref OR OLD.retracted != NEW.retracted
      BEGIN
        ${syncCuratedFtsSql('OLD.content_ref', 'OLD.content_ref IS NOT NULL')}
        ${syncCuratedFtsSql('NEW.content_ref', 'NEW.content_ref IS NOT NULL AND NEW.content_ref IS NOT OLD.content_ref')}
      END;

      CREATE TRIGGER IF NOT EXISTS events_doc_ai
      AFTER INSERT ON events
      WHEN NEW.kind IN ('knowledge.doc', 'knowledge.doc.section') AND NEW.content_ref IS NOT NULL
      BEGIN
        DELETE FROM events_content_curated_fts WHERE rowid = NEW.content_ref;
        INSERT INTO events_content_curated_fts(rowid, body)
        SELECT ec.id, ec.body FROM events_content ec WHERE ec.id = NEW.content_ref;
      END;

      CREATE TRIGGER IF NOT EXISTS events_doc_ad
      AFTER DELETE ON events
      WHEN OLD.kind IN ('knowledge.doc', 'knowledge.doc.section') AND OLD.content_ref IS NOT NULL
      BEGIN
        ${syncCuratedFtsSql('OLD.content_ref')}
      END;

      CREATE TRIGGER IF NOT EXISTS events_doc_au
      AFTER UPDATE OF kind, content_ref ON events
      WHEN (OLD.kind IN ('knowledge.doc', 'knowledge.doc.section') OR NEW.kind IN ('knowledge.doc', 'knowledge.doc.section'))
       AND (OLD.kind IS NOT NEW.kind OR OLD.content_ref IS NOT NEW.content_ref)
      BEGIN
        ${syncCuratedFtsSql('OLD.content_ref', 'OLD.content_ref IS NOT NULL')}
        ${syncCuratedFtsSql('NEW.content_ref', 'NEW.content_ref IS NOT NULL AND NEW.content_ref IS NOT OLD.content_ref')}
      END;

      CREATE TRIGGER IF NOT EXISTS events_content_curated_ai
      AFTER INSERT ON events_content
      WHEN ${curatedPredicateSql('NEW.id')}
      BEGIN
        DELETE FROM events_content_curated_fts WHERE rowid = NEW.id;
        INSERT INTO events_content_curated_fts(rowid, body) VALUES (NEW.id, NEW.body);
      END;

      CREATE TRIGGER IF NOT EXISTS events_content_curated_au
      AFTER UPDATE OF body ON events_content
      BEGIN
        DELETE FROM events_content_curated_fts WHERE rowid = OLD.id;
        DELETE FROM events_content_curated_fts WHERE rowid = NEW.id AND NEW.id != OLD.id;
        INSERT INTO events_content_curated_fts(rowid, body)
        SELECT NEW.id, NEW.body
         WHERE ${curatedPredicateSql('NEW.id')};
      END;

      CREATE TRIGGER IF NOT EXISTS events_content_curated_ad
      AFTER DELETE ON events_content
      BEGIN
        DELETE FROM events_content_curated_fts WHERE rowid = OLD.id;
        UPDATE belief_heads SET content_ref = NULL WHERE content_ref = OLD.id;
      END;
    `);
  },
};
