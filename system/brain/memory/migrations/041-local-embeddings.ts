import type { Migration } from './types.ts';

/**
 * Offline mode's second embedding index. A local Ollama model (1024-d) is kept
 * BESIDE the Gemini 3072-d index, never mixed with it: vectors from different
 * models are not comparable, so each space gets its own table.
 *
 * - `events_vec_local`: int8[1024] vec0, rowid = events_content.id (as events_vec).
 * - `correction_embeddings_local`: same columns as `correction_embeddings` (040).
 * - `local_embed_meta`: key/value (`model`, `dims`) so a model change is detected
 *   and the local index rebuilt rather than silently compared across models.
 * - `recall_log.space`: which index served the recall ('gemini' | 'local' | 'lex').
 *
 * vec0 has no ALTER; the recall_log column is a plain ADD COLUMN (nullable).
 */
export const migration041: Migration = {
  version: 41,
  name: 'local-embeddings',
  up: (db) => {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS events_vec_local USING vec0(embedding int8[1024])`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS correction_embeddings_local (
        correction_id INTEGER PRIMARY KEY REFERENCES corrections(id) ON DELETE CASCADE,
        text_sha      TEXT NOT NULL,
        embedding     BLOB NOT NULL,
        embedded_at   TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_embed_meta (
        key   TEXT PRIMARY KEY,
        value TEXT
      );
    `);
    const cols = db.prepare(`PRAGMA table_info(recall_log)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'space')) {
      db.exec(`ALTER TABLE recall_log ADD COLUMN space TEXT`);
    }
  },
};
