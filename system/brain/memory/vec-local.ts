import type { RobinDb } from './db.ts';
import { int8DistanceToFloat, quantizeToInt8Json } from './vec-quantize.ts';

/** Dimensions of the local embedding index (events_vec_local, migration 041). */
export const LOCAL_VEC_DIMS = 1024;

/** Partition keys for vec0 tables (`events_vec`, `events_vec_local`, migration 047). */
export const CURATED_TIER = 1n;
export const ARCHIVE_TIER = 2n;

/**
 * int8 scale for the local index. Measured on 500 random embedded rows with
 * qwen3-embedding:0.6b at 1024-d, L2-normalized: p99 0.0841, p99.9 0.1106,
 * p99.99 0.1345, max 0.1919. 600 maps the max to +/-115 and clips only beyond
 * 127/600 = 0.2117, mirroring how VEC_SCALE 400 was sized for headroom over
 * Gemini's max. int8 L2 distance = scale x float L2 distance.
 */
export const LOCAL_VEC_SCALE = 600;

/**
 * Per-model int8 quantization scales for `events_vec_local`.
 *
 * `qwen3-embedding:4b` measured on 500 random embedded rows at 1024-d,
 * `num_ctx: 4096`, L2-normalized: p99 0.0860, p99.9 0.1221, p99.99 0.1631,
 * max 0.1982. 580 maps the max to +/-115 and clips only beyond 127/580 = 0.2190.
 */
export const LOCAL_VEC_SCALES: Record<string, number> = {
  'qwen3-embedding:0.6b': LOCAL_VEC_SCALE,
  'qwen3-embedding:4b': 580,
};

/** Return the configured int8 quantization scale for a local embedding model. */
export function localVecScaleFor(model?: string): number {
  if (model && Object.hasOwn(LOCAL_VEC_SCALES, model)) {
    return LOCAL_VEC_SCALES[model];
  }
  return LOCAL_VEC_SCALE;
}

export function isNoSuchTable(err: unknown): boolean {
  return err instanceof Error && err.message.includes('no such table');
}

export function isNoSuchColumn(err: unknown, col?: string): boolean {
  if (!(err instanceof Error)) return false;
  return col
    ? err.message.includes(`no such column: ${col}`)
    : err.message.includes('no such column');
}

/** Check whether a table or virtual table exists in `sqlite_master`. */
export function hasTable(db: RobinDb, name: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !==
    undefined
  );
}

/** Check whether a vec0 table was created with a `partition key` (`tier`) column. */
export function hasVecTierColumn(db: RobinDb, table: string): boolean {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { sql: string } | undefined;
  return row ? /\bpartition\s+key\b/i.test(row.sql) : false;
}

/**
 * SQL predicate matching content rows owned exclusively by superseded or retracted
 * `belief.update` events (absent from live `belief_heads` and not shared with any
 * non-belief event). Requires `belief_heads` (migration 047).
 */
export function staleBeliefPredicateSql(contentIdExpr: string): string {
  return `(EXISTS (SELECT 1 FROM events e WHERE e.content_ref = ${contentIdExpr} AND e.kind = 'belief.update' AND json_extract(e.payload, '$.topic') IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM belief_heads bh WHERE bh.content_ref = ${contentIdExpr} AND bh.retracted = 0) AND NOT EXISTS (SELECT 1 FROM events e2 WHERE e2.content_ref = ${contentIdExpr} AND e2.kind != 'belief.update'))`;
}

/**
 * SQL predicate excluding stale/retracted belief-only rows from embedding/sync
 * checks when `belief_heads` exists; degrades to `'1=1'` on pre-047 schemas.
 */
export function liveBeliefEligibilitySql(db: RobinDb, contentIdExpr: string): string {
  return hasTable(db, 'belief_heads') ? `NOT ${staleBeliefPredicateSql(contentIdExpr)}` : '1=1';
}

/**
 * SQL predicate matching curated (`tier = 1`) content rows: live non-retracted
 * `belief_heads.content_ref` OR owned by `knowledge.doc` / `knowledge.doc.section`.
 * Mirrors `contentTier()` and degrades on pre-047 schemas lacking `belief_heads`.
 */
export function curatedContentSql(db: RobinDb, contentIdExpr: string): string {
  const docSql = `EXISTS (SELECT 1 FROM events ek WHERE ek.content_ref = ${contentIdExpr} AND ek.kind IN ('knowledge.doc', 'knowledge.doc.section'))`;
  if (!hasTable(db, 'belief_heads')) return docSql;
  return `(EXISTS (SELECT 1 FROM belief_heads bh WHERE bh.content_ref = ${contentIdExpr} AND bh.retracted = 0) OR ${docSql})`;
}

/**
 * Partition tier for a content row: `1n` if it is a live non-retracted
 * `belief_heads.content_ref` OR owned by `knowledge.doc` / `knowledge.doc.section`,
 * else `2n` (session transcripts, other events, stale beliefs, orphans).
 */
export function contentTier(db: RobinDb, contentId: number): 1n | 2n {
  try {
    const hit = db
      .prepare(
        `SELECT 1 FROM belief_heads WHERE content_ref = ? AND retracted = 0
         UNION ALL
         SELECT 1 FROM events WHERE content_ref = ? AND kind IN ('knowledge.doc', 'knowledge.doc.section')
         LIMIT 1`,
      )
      .get(contentId, contentId);
    return hit ? CURATED_TIER : ARCHIVE_TIER;
  } catch (err) {
    if (!isNoSuchTable(err)) throw err;
    const docHit = db
      .prepare(
        `SELECT 1 FROM events WHERE content_ref = ? AND kind IN ('knowledge.doc', 'knowledge.doc.section') LIMIT 1`,
      )
      .get(contentId);
    return docHit ? CURATED_TIER : ARCHIVE_TIER;
  }
}

export interface WriteLocalVecOptions {
  tier?: 1n | 2n;
  scale?: number;
}

/** Insert or replace the local vector for a content row (vec0 rowid and tier must be BigInt). */
export function writeLocalVec(
  db: RobinDb,
  contentId: number,
  vec: number[],
  opts: WriteLocalVecOptions = {},
): void {
  const id = BigInt(contentId);
  const tier = opts.tier ?? contentTier(db, contentId);
  const scale = opts.scale ?? LOCAL_VEC_SCALE;
  const quantized = quantizeToInt8Json(vec, scale);
  db.prepare(`DELETE FROM events_vec_local WHERE rowid = ?`).run(id);
  if (hasVecTierColumn(db, 'events_vec_local')) {
    db.prepare(
      `INSERT INTO events_vec_local(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`,
    ).run(id, tier, quantized);
  } else {
    db.prepare(`INSERT INTO events_vec_local(rowid, embedding) VALUES (?, vec_int8(?))`).run(
      id,
      quantized,
    );
  }
}

export interface KnnLocalOptions {
  tier?: 1n | 2n;
  scale?: number;
}

/** KNN over the local index; distances are float-equivalent (scale divided out). */
export function knnLocal(
  db: RobinDb,
  vec: number[],
  k: number,
  opts?: KnnLocalOptions,
): { contentId: number; distance: number }[] {
  const scale = opts?.scale ?? LOCAL_VEC_SCALE;
  const q8 = quantizeToInt8Json(vec, scale);
  const runQuery = (tier?: 1n | 2n) =>
    (tier !== undefined
      ? db
          .prepare(
            `SELECT rowid AS contentId, distance FROM events_vec_local
              WHERE embedding MATCH vec_int8(?) AND k = ? AND tier = ? ORDER BY distance`,
          )
          .all(q8, k, tier)
      : db
          .prepare(
            `SELECT rowid AS contentId, distance FROM events_vec_local
              WHERE embedding MATCH vec_int8(?) AND k = ? ORDER BY distance`,
          )
          .all(q8, k)) as Array<{ contentId: number; distance: number }>;

  let rows: Array<{ contentId: number; distance: number }>;
  if (opts?.tier !== undefined) {
    try {
      rows = runQuery(opts.tier);
    } catch (err) {
      if (!isNoSuchColumn(err, 'tier')) throw err;
      rows = runQuery(undefined);
    }
  } else {
    rows = runQuery(undefined);
  }
  return rows.map((r) => ({
    contentId: Number(r.contentId),
    distance: int8DistanceToFloat(r.distance, scale),
  }));
}

export interface DropVectorsOptions {
  /** Also set events_content.embedding = NULL (default true). */
  nullEmbedding?: boolean;
}

/**
 * The local pass only looks at ids above its tier cursors between hourly wraps, so
 * a row that lost its vector below a cursor would wait for the next wrap. Pull
 * existing tier cursors (and legacy `local_cursor`) back to just before it.
 */
function rewindLocalCursor(db: RobinDb, contentId: number): void {
  const target = contentId - 1;
  try {
    db.prepare(
      `UPDATE local_embed_meta SET value = ?
        WHERE key IN ('local_cursor', 'local_cursor_curated', 'local_cursor_archive')
          AND CAST(value AS INTEGER) > ?`,
    ).run(String(target), target);
  } catch (err) {
    if (!isNoSuchTable(err)) throw err;
  }
}

/**
 * The one place a content row's vectors are invalidated: deletes it from BOTH
 * events_vec (Gemini) and events_vec_local, and nulls events_content.embedding.
 * Tolerates a missing vec table only ("no such table": tests without migrations).
 * Also lowers the local pass's cursor to below this row.
 * Returns the number of events_vec rows removed.
 */
export function dropVectors(db: RobinDb, contentId: number, opts: DropVectorsOptions = {}): number {
  // vec0 rowid bindings reject JS Number — use BigInt.
  const id = BigInt(contentId);
  let removed = 0;
  for (const table of ['events_vec', 'events_vec_local']) {
    try {
      const info = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(id);
      if (table === 'events_vec') removed = info.changes;
    } catch (err) {
      if (!isNoSuchTable(err)) throw err;
    }
  }
  rewindLocalCursor(db, contentId);
  if (opts.nullEmbedding ?? true) {
    db.prepare(`UPDATE events_content SET embedding = NULL WHERE id = ?`).run(contentId);
  }
  return removed;
}

/**
 * Drop vectors for a belief content row only when no live (non-retracted)
 * `belief_heads` row and no non-belief event still reference it.
 */
export function dropStaleBeliefVectors(db: RobinDb, contentId: number | null | undefined): number {
  if (contentId == null) return 0;
  try {
    const stillLive = db
      .prepare(`SELECT 1 FROM belief_heads WHERE content_ref = ? AND retracted = 0 LIMIT 1`)
      .get(contentId);
    if (stillLive) return 0;
  } catch (err) {
    if (!isNoSuchTable(err)) throw err;
  }
  const sharedNonBelief = db
    .prepare(`SELECT 1 FROM events WHERE content_ref = ? AND kind != 'belief.update' LIMIT 1`)
    .get(contentId);
  if (sharedNonBelief) return 0;
  return dropVectors(db, contentId);
}

/**
 * Drop stale vectors for a superseded belief event's `content_ref` and (when
 * provided) a newly ingested retracted tombstone row's `contentId`.
 */
export function dropBeliefVectorsOnSupersede(
  db: RobinDb,
  supersededEventId: number | null | undefined,
  retractedContentId?: number | null,
): number {
  let dropped = 0;
  let oldRef: number | null = null;
  if (supersededEventId != null) {
    const oldRow = db
      .prepare(`SELECT content_ref FROM events WHERE id = ?`)
      .get(supersededEventId) as { content_ref: number | null } | undefined;
    if (oldRow?.content_ref != null) {
      oldRef = oldRow.content_ref;
      dropped += dropStaleBeliefVectors(db, oldRef);
    }
  }
  if (retractedContentId != null && retractedContentId !== oldRef) {
    dropped += dropStaleBeliefVectors(db, retractedContentId);
  }
  return dropped;
}

/**
 * Bulk equivalent for the local index (reindex --force, model change). Recreates
 * `events_vec_local` with its live schema spec so sqlite-vec does not retain empty
 * `*_vector_chunks00` pages after a full wipe, and resets the local pass's cursors
 * and wrap state so the refill starts cleanly from the first row.
 */
export function dropAllLocalVectors(db: RobinDb): void {
  const master = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'events_vec_local'`)
    .get() as { sql: string } | undefined;
  if (master?.sql) {
    db.transaction(() => {
      db.exec(`DROP TABLE events_vec_local`);
      db.exec(master.sql);
    })();
  }
  try {
    db.exec(
      `DELETE FROM local_embed_meta WHERE key IN ('local_cursor', 'local_cursor_curated', 'local_cursor_archive', 'local_battery_cursor', 'local_last_wrap_at')`,
    );
  } catch (err) {
    if (!isNoSuchTable(err)) throw err;
  }
}

/**
 * Record the local embedding model, dims, and scale on first use; afterwards report
 * whether the configured model, dims, and scale still match the built index.
 */
export function assertLocalModel(
  db: RobinDb,
  model: string,
  scale: number = localVecScaleFor(model),
): 'ok' | 'mismatch' {
  const readMeta = (key: string): string | undefined =>
    (
      db.prepare(`SELECT value FROM local_embed_meta WHERE key = ?`).get(key) as
        | { value: string }
        | undefined
    )?.value;
  const storedModel = readMeta('model');
  if (storedModel === undefined) {
    const ins = db.prepare(`INSERT OR REPLACE INTO local_embed_meta(key, value) VALUES (?, ?)`);
    ins.run('model', model);
    ins.run('dims', String(LOCAL_VEC_DIMS));
    ins.run('scale', String(scale));
    return 'ok';
  }
  if (storedModel !== model) return 'mismatch';
  const storedDims = readMeta('dims');
  if (storedDims !== undefined && storedDims !== String(LOCAL_VEC_DIMS)) return 'mismatch';
  const storedScale = readMeta('scale');
  const effectiveStoredScale = storedScale !== undefined ? Number(storedScale) : LOCAL_VEC_SCALE;
  if (effectiveStoredScale !== scale) return 'mismatch';
  if (storedScale === undefined) {
    db.prepare(`INSERT OR REPLACE INTO local_embed_meta(key, value) VALUES ('scale', ?)`).run(
      String(scale),
    );
  }
  return 'ok';
}
