import type { RobinDb } from './db.ts';
import { int8DistanceToFloat, quantizeToInt8Json } from './vec-quantize.ts';

/** Dimensions of the local embedding index (events_vec_local, migration 041). */
export const LOCAL_VEC_DIMS = 1024;

/**
 * int8 scale for the local index. Measured on 500 random embedded rows with
 * qwen3-embedding:0.6b at 1024-d, L2-normalized: p99 0.0841, p99.9 0.1106,
 * p99.99 0.1345, max 0.1919. 600 maps the max to +/-115 and clips only beyond
 * 127/600 = 0.2117, mirroring how VEC_SCALE 400 was sized for headroom over
 * Gemini's max. int8 L2 distance = scale x float L2 distance.
 */
export const LOCAL_VEC_SCALE = 600;

function isNoSuchTable(err: unknown): boolean {
  return err instanceof Error && err.message.includes('no such table');
}

/** Insert or replace the local vector for a content row (vec0 rowid must be BigInt). */
export function writeLocalVec(db: RobinDb, contentId: number, vec: number[]): void {
  const id = BigInt(contentId);
  db.prepare(`DELETE FROM events_vec_local WHERE rowid = ?`).run(id);
  db.prepare(`INSERT INTO events_vec_local(rowid, embedding) VALUES (?, vec_int8(?))`).run(
    id,
    quantizeToInt8Json(vec, LOCAL_VEC_SCALE),
  );
}

/** KNN over the local index; distances are float-equivalent (scale divided out). */
export function knnLocal(
  db: RobinDb,
  vec: number[],
  k: number,
): { contentId: number; distance: number }[] {
  const rows = db
    .prepare(
      `SELECT rowid AS contentId, distance FROM events_vec_local
        WHERE embedding MATCH vec_int8(?) AND k = ? ORDER BY distance`,
    )
    .all(quantizeToInt8Json(vec, LOCAL_VEC_SCALE), k) as Array<{
    contentId: number;
    distance: number;
  }>;
  return rows.map((r) => ({
    contentId: Number(r.contentId),
    distance: int8DistanceToFloat(r.distance, LOCAL_VEC_SCALE),
  }));
}

export interface DropVectorsOptions {
  /** Also set events_content.embedding = NULL (default true). */
  nullEmbedding?: boolean;
}

/**
 * The local pass only looks at ids above its cursor between hourly wraps, so a
 * row that lost its vector below the cursor would wait for the next wrap. Pull
 * the cursor back to just before it (only when a cursor row exists).
 */
function rewindLocalCursor(db: RobinDb, contentId: number): void {
  try {
    db.prepare(
      `UPDATE local_embed_meta SET value = ?
        WHERE key = 'local_cursor' AND CAST(value AS INTEGER) > ?`,
    ).run(String(contentId - 1), contentId - 1);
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
 * Bulk equivalent for the local index (reindex --force, model change). Also resets
 * the local pass's cursor, so the refill starts from the first row instead of
 * waiting for its hourly wrap.
 */
export function dropAllLocalVectors(db: RobinDb): void {
  for (const sql of [
    `DELETE FROM events_vec_local`,
    `DELETE FROM local_embed_meta WHERE key IN ('local_cursor', 'local_last_wrap_at')`,
  ]) {
    try {
      db.exec(sql);
    } catch (err) {
      if (!isNoSuchTable(err)) throw err;
    }
  }
}

/**
 * Record the local embedding model on first use; afterwards report whether the
 * configured model still matches the one that built the index.
 */
export function assertLocalModel(db: RobinDb, model: string): 'ok' | 'mismatch' {
  const row = db.prepare(`SELECT value FROM local_embed_meta WHERE key = 'model'`).get() as
    | { value: string }
    | undefined;
  if (!row) {
    const ins = db.prepare(`INSERT INTO local_embed_meta(key, value) VALUES (?, ?)`);
    ins.run('model', model);
    ins.run('dims', String(LOCAL_VEC_DIMS));
    return 'ok';
  }
  return row.value === model ? 'ok' : 'mismatch';
}
