import type { RobinDb } from './db.ts';
import { deniedKindSql } from './embed-policy.ts';
import { contentTier, dropVectors, hasTable, staleBeliefPredicateSql } from './vec-local.ts';

export interface PruneResult {
  /** events_vec rows removed. */
  deletedVectors: number;
  /** events_content rows whose embedding was nulled. */
  nulledContent: number;
}

/**
 * Dry-run view of {@link pruneNoiseVectors}: embedded content rows owned by a denied
 * kind, per kind. Read-only.
 */
export function countNoiseVectors(db: RobinDb): Array<{ kind: string; n: number }> {
  const denied = deniedKindSql('e.kind');
  return db
    .prepare(
      `SELECT e.kind AS kind, COUNT(DISTINCT ec.id) AS n
         FROM events_content ec
         JOIN events e ON e.content_ref = ec.id
        WHERE ${denied.sql} AND ec.embedding IS NOT NULL
        GROUP BY e.kind ORDER BY n DESC`,
    )
    .all(...denied.params) as Array<{ kind: string; n: number }>;
}

/**
 * One-time cleanup of vectors that the embed-policy now forbids. For every content
 * row owned by a denied (noise) event kind, delete its events_vec row and null its
 * events_content.embedding. This shrinks the brute-force KNN scan set and the vector
 * store, and keeps the two in lockstep so the `vec.index_synced` invariant
 * (count(embedding NOT NULL) === count(events_vec)) stays satisfied.
 *
 * Idempotent: rows already pruned (embedding IS NULL) are not selected again.
 * The actual disk reclamation needs a `VACUUM` after this runs (callers/migrations
 * handle that outside the enclosing transaction — VACUUM can't run inside one).
 */
export function pruneNoiseVectors(db: RobinDb): PruneResult {
  const denied = deniedKindSql('e.kind');
  const ids = db
    .prepare(
      `SELECT DISTINCT ec.id AS id
         FROM events_content ec
         JOIN events e ON e.content_ref = ec.id
        WHERE ${denied.sql} AND ec.embedding IS NOT NULL`,
    )
    .all(...denied.params) as Array<{ id: number }>;

  if (ids.length === 0) return { deletedVectors: 0, nulledContent: 0 };

  let deletedVectors = 0;

  const tx = db.transaction(() => {
    for (const { id } of ids) {
      deletedVectors += dropVectors(db, id);
    }
  });
  tx();

  return { deletedVectors, nulledContent: ids.length };
}

/**
 * Safety sweep for stale/retracted `belief.update` vectors: drops `events_vec`
 * and `events_vec_local` rows and nulls `events_content.embedding` for any
 * content row owned solely by superseded or retracted beliefs (for instance
 * rows written directly via SQL or `ingest()` bypassing `believe()`).
 * Idempotent: returns zeros when no stale belief vectors remain.
 */
export function pruneStaleBeliefVectors(db: RobinDb): PruneResult {
  if (!hasTable(db, 'belief_heads')) return { deletedVectors: 0, nulledContent: 0 };
  const hasGem = hasTable(db, 'events_vec');
  const hasLocal = hasTable(db, 'events_vec_local');
  const vecExists = [
    `ec.embedding IS NOT NULL`,
    ...(hasGem ? [`EXISTS (SELECT 1 FROM events_vec v WHERE v.rowid = ec.id)`] : []),
    ...(hasLocal ? [`EXISTS (SELECT 1 FROM events_vec_local vl WHERE vl.rowid = ec.id)`] : []),
  ].join(' OR ');

  const rows = db
    .prepare(
      `SELECT ec.id AS id, (ec.embedding IS NOT NULL) AS hadEmbedding
         FROM events_content ec
        WHERE ${staleBeliefPredicateSql('ec.id')}
          AND (${vecExists})`,
    )
    .all() as Array<{ id: number; hadEmbedding: number }>;

  if (rows.length === 0) return { deletedVectors: 0, nulledContent: 0 };

  let deletedVectors = 0;
  let nulledContent = 0;
  db.transaction(() => {
    for (const row of rows) {
      deletedVectors += dropVectors(db, row.id);
      if (row.hadEmbedding === 1) nulledContent++;
    }
  })();

  return { deletedVectors, nulledContent };
}

/**
 * Rebuild events_vec from its live rows to reclaim disk. sqlite-vec's vec0 never
 * releases its `*_vector_chunks00` storage on DELETE — even after VACUUM — so a table
 * with many deleted rows keeps the deleted vectors' bytes on disk. Recreating the
 * table from scratch packs only the surviving rows (observed: 564 MB → 264 MB after a
 * one-third prune). vec0 has no RENAME, so we stage into a tmp table, recreate
 * events_vec fresh, and copy back. The recall JOIN depends on `events_vec.rowid ===
 * events_content.id`, so rowids are preserved exactly. Returns the row count carried
 * over. Run a VACUUM afterwards to release the pages freed by the dropped table.
 */
export function rebuildVecIndex(db: RobinDb, table = 'events_vec'): number {
  // Derive the vec0 column spec from the LIVE table so the rebuild always
  // matches the current migration era (float[3072] pre-023, int8[3072] after,
  // partitioned tier column post-047). A hardcoded spec silently recreates the
  // wrong table the next time a migration changes the storage type.
  const master = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { sql: string } | undefined;
  const specMatch = master?.sql.match(/vec0\(\s*(.+?)\s*\)/i);
  if (!specMatch) throw new Error(`${table} spec not found in sqlite_master: ${master?.sql}`);
  const spec = specMatch[1];

  // A bare BLOB binding is interpreted as float32 by vec0 — int8 columns
  // reject it ("expected int8, but a float32 vector was provided"), so the
  // re-insert must tag the value with vec_int8() in the int8 era.
  const valueExpr = /int8\[/i.test(spec) ? 'vec_int8(?)' : '?';
  const hasTier = /\bpartition\s+key\b/i.test(spec);
  const copy = (from: string, to: string): number => {
    if (hasTier) {
      const ins = db.prepare(
        `INSERT INTO ${to}(rowid, tier, embedding) VALUES (?, ?, ${valueExpr})`,
      );
      const rows = db.prepare(`SELECT rowid, tier, embedding FROM ${from}`).all() as Array<{
        rowid: number;
        tier: number | null;
        embedding: Buffer;
      }>;
      for (const r of rows) {
        const tier = r.tier != null ? BigInt(r.tier) : contentTier(db, r.rowid);
        ins.run(BigInt(r.rowid), tier, r.embedding);
      }
      return rows.length;
    }
    const ins = db.prepare(`INSERT INTO ${to}(rowid, embedding) VALUES (?, ${valueExpr})`);
    const rows = db.prepare(`SELECT rowid, embedding FROM ${from}`).all() as Array<{
      rowid: number;
      embedding: Buffer;
    }>;
    for (const r of rows) ins.run(BigInt(r.rowid), r.embedding);
    return rows.length;
  };

  return db.transaction(() => {
    const tmp = `${table}_tmp`;
    db.exec(`CREATE VIRTUAL TABLE ${tmp} USING vec0(${spec})`);
    copy(table, tmp);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`CREATE VIRTUAL TABLE ${table} USING vec0(${spec})`);
    const moved = copy(tmp, table);
    db.exec(`DROP TABLE ${tmp}`);
    return moved;
  })();
}

/**
 * {@link rebuildVecIndex} for the local (offline) index. Same vec0 chunk-retention
 * problem: deleted local vectors' bytes survive in `events_vec_local` storage until
 * the table is recreated. No-op (0) when the table doesn't exist (pre-041 schema).
 */
export function rebuildLocalVecIndex(db: RobinDb): number {
  return hasTable(db, 'events_vec_local') ? rebuildVecIndex(db, 'events_vec_local') : 0;
}
