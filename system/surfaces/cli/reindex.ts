import { buildDispatcherFromConfig } from '../../brain/llm/build-dispatcher.ts';
import type { LLMDispatcher } from '../../brain/llm/dispatcher.ts';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import { embedBodies, embedBody, prepareForEmbed } from '../../brain/memory/embed-content.ts';
import { deniedKindSql } from '../../brain/memory/embed-policy.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import {
  assertLocalModel,
  contentTier,
  dropAllLocalVectors,
  hasVecTierColumn,
  LOCAL_VEC_DIMS,
  liveBeliefEligibilitySql,
  localVecScaleFor,
  writeLocalVec,
} from '../../brain/memory/vec-local.ts';
import { quantizeToInt8Json } from '../../brain/memory/vec-quantize.ts';
import { loadModels } from '../../kernel/config/load.ts';
import { dbFilePath, resolveUserDataDir } from '../../lib/paths.ts';
import { loadEnvFile } from '../../lib/secrets/load-env.ts';
import { withTimeout } from '../../lib/with-timeout.ts';

/**
 * Marker written to `events_content.embedding` once a row is embedded. The real
 * 3072-d vector (int8-quantized since migration 023) lives only in `events_vec` (the
 * search index recall queries); `events_content.embedding` is never read as a vector —
 * it is only NULL-checked (embedder eligibility + the `vec.index_synced` invariant).
 * Storing the full float32 vector here too once doubled vector storage. A 1-byte sentinel keeps the NULL/NOT-NULL semantics while reclaiming that
 * space. Must stay a single byte; migration 021 sentinel-izes existing rows with the
 * literal x'01'.
 */
export const EMBEDDED_SENTINEL = Buffer.from([1]);

/** Max rows committed per SQLite write transaction before yielding the event loop. */
export const REINDEX_WRITE_CHUNK_SIZE = 25;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Commit a slice of `<= REINDEX_WRITE_CHUNK_SIZE` writes in a single SQLite
 * transaction so background `embedder.run` ticks never monopolize the main thread,
 * falling back to per-row transactions only if the chunk transaction throws.
 */
function commitChunk<T>(
  db: RobinDb,
  items: readonly T[],
  writeOne: (item: T) => void,
  report: ReindexReport,
  getId: (item: T) => number,
  onAfterTx?: () => void,
): void {
  if (items.length === 0) {
    onAfterTx?.();
    return;
  }
  try {
    db.transaction(() => {
      for (const item of items) {
        writeOne(item);
      }
      onAfterTx?.();
    })();
    report.embedded += items.length;
  } catch {
    for (const item of items) {
      try {
        db.transaction(() => {
          writeOne(item);
        })();
        report.embedded++;
      } catch (err) {
        report.failed++;
        const msg = err instanceof Error ? err.message : String(err);
        // Bound the errors array; one row's failure mode often reflects all rows'.
        if (report.errors.length < 5) report.errors.push(`content_id=${getId(item)}: ${msg}`);
      }
    }
    onAfterTx?.();
  }
}

export interface ReindexOptions {
  limit?: number;
  /** When true, re-embeds rows that already have an embedding. */
  force?: boolean;
  /** Restrict the reindex to a specific set of events_content.id values. Overrides the
   *  default NULL-embedding filter. Combines with `force` to control whether rows that
   *  already have an embedding are re-embedded; without `force`, the id-set is intersected
   *  with the NULL-embedding rows. */
  ids?: number[];
  /** Batch size for progress reporting; embed calls remain per-row to bound retry blast radius. */
  batchSize?: number;
  /**
   * Which index to fill. Default 'gemini' (events_content.embedding + events_vec).
   * 'local' fills only events_vec_local through the `embed-local` role, selecting rows
   * that lack a local vector (resumable; never touches Gemini state).
   */
  space?: 'gemini' | 'local';
  /** Local pass only: start from content id 0 instead of the persisted cursor. */
  rescan?: boolean;
  onProgress?: (info: { processed: number; embedded: number; failed: number }) => void;
}

export interface ReindexReport {
  ts: string;
  total_eligible: number;
  embedded: number;
  failed: number;
  errors: string[];
  duration_ms: number;
}

/**
 * The line `robin reindex` prints before a Gemini `--force` (no `--ids`): that
 * repair also wipes the local index, whose refill takes hours. Null otherwise.
 */
export function reindexForceWarning(opts: ReindexOptions): string | null {
  if (!opts.force || opts.space === 'local' || (opts.ids && opts.ids.length > 0)) return null;
  return 'Warning: --force also wipes the local (offline) index; the embedder refills it in the background, which takes hours. Run `robin reindex --local` afterwards to refill it now.';
}

/**
 * Top-level entry: builds the dispatcher from on-disk config, opens the DB, runs
 * the reindex loop. Used by the `robin reindex` CLI verb.
 *
 * For in-process callers that already have a dispatcher and db (e.g. the embedder
 * cognition job), use `runReindexCore` directly to skip the YAML reload + provider rebuild
 * on every invocation.
 */
export async function runReindex(opts: ReindexOptions = {}): Promise<ReindexReport> {
  const t0 = Date.now();
  const report: ReindexReport = {
    ts: new Date().toISOString(),
    total_eligible: 0,
    embedded: 0,
    failed: 0,
    errors: [],
    duration_ms: 0,
  };

  const userData = resolveUserDataDir();
  loadEnvFile(userData); // the embed provider reads GEMINI_API_KEY from secrets/.env
  const models = loadModels(userData);
  let dispatcher: LLMDispatcher;
  try {
    dispatcher = buildDispatcherFromConfig(models, { userData });
  } catch (err) {
    report.errors.push(`build dispatcher: ${err instanceof Error ? err.message : String(err)}`);
    report.duration_ms = Date.now() - t0;
    return report;
  }

  const db = openDb(dbFilePath(userData));
  try {
    // Like `robin recall`: a DB from before the latest migrations (e.g. no
    // events_vec_local yet, before the daemon restarted) still reindexes.
    applyMigrations(db, allMigrations);
    if (opts.space === 'local' && !opts.limit) {
      // Backfill loop: keep taking batches of missing rows until none remain (or a
      // pass makes no progress, e.g. Ollama down or model mismatch). Resumable —
      // each pass selects only rows still lacking a local vector.
      let first = true;
      let zeroPasses = 0;
      for (;;) {
        // --force wipes the local index once, on the first pass only.
        // The first pass starts from id 0, so a manual run also retries rows the
        // embedder's cursor walked past (outage, poison rows) without waiting for its wrap.
        const pass = await runReindexCore(db, dispatcher, {
          ...opts,
          force: first && opts.force,
          rescan: first,
          limit: LOCAL_BACKFILL_BATCH,
        });
        first = false;
        report.total_eligible += pass.total_eligible;
        report.embedded += pass.embedded;
        report.failed += pass.failed;
        for (const e of pass.errors)
          if (report.errors.length < 5 && !report.errors.includes(e)) report.errors.push(e);
        // The cursor walks past failing rows, so one all-fail batch is not the end;
        // two in a row means an outage or a long poison run: stop, the job retries.
        zeroPasses = pass.embedded === 0 ? zeroPasses + 1 : 0;
        if (pass.total_eligible === 0 || zeroPasses >= 2) break;
      }
      report.duration_ms = Date.now() - t0;
      return report;
    }
    return await runReindexCore(db, dispatcher, opts, t0, report);
  } finally {
    closeDb(db);
  }
}

/**
 * Reindex loop against an already-open db and dispatcher. Caller owns DB lifecycle.
 * Returns the same `ReindexReport` shape regardless of failure mode (errors are
 * accumulated into `report.errors`, never thrown).
 */
export async function runReindexCore(
  db: RobinDb,
  dispatcher: LLMDispatcher,
  opts: ReindexOptions = {},
  t0: number = Date.now(),
  report: ReindexReport = {
    ts: new Date().toISOString(),
    total_eligible: 0,
    embedded: 0,
    failed: 0,
    errors: [],
    duration_ms: 0,
  },
): Promise<ReindexReport> {
  if (opts.space === 'local') return runLocalReindex(db, dispatcher, opts, t0, report);
  let provider: ReturnType<LLMDispatcher['getProvider']>;
  try {
    provider = dispatcher.getProvider('embed');
  } catch {
    report.errors.push('no embed role configured in models.yaml — add `roles.embed`');
    report.duration_ms = Date.now() - t0;
    return report;
  }
  if (!provider.embed) {
    report.errors.push(`provider '${provider.name}' does not support embeddings`);
    report.duration_ms = Date.now() - t0;
    return report;
  }

  {
    // Eligible = rows in events_content whose embedding is NULL (or any row if --force or --ids).
    // We don't filter on events_vec here because the canonical "is embedded" signal is the
    // events_content.embedding BLOB; events_vec is a derived shadow that follows it.
    //
    // `body` is declared TEXT but SQLite stores dynamically — historical ingest writes that
    // bound a Buffer left some rows with BLOB affinity, so better-sqlite3 hands those back as
    // a Node `Buffer`, not a string. The type reflects that; `embedBody`/`prepareForEmbed`
    // normalize the value (UTF-8 decode) before it reaches the embed call.
    type ContentRow = { id: number; body: string | Buffer };
    let rows: ContentRow[];
    if (opts.ids && opts.ids.length > 0) {
      // Parameterized IN-clause; safe since ids are numbers we coerce explicitly.
      const placeholders = opts.ids.map(() => '?').join(',');
      const whereEmbed = opts.force ? '' : ' AND embedding IS NULL';
      rows = db
        .prepare(
          `SELECT id, body FROM events_content WHERE id IN (${placeholders})${whereEmbed} ORDER BY id`,
        )
        .all(...opts.ids.map((n) => Number(n))) as ContentRow[];
    } else {
      // Exclude content whose owning event is a denied (noise) kind — operational acks,
      // integration ticks, finance line-items, etc. never get a vector (see embed-policy).
      // Orphan content (no event row) stays eligible, preserving prior behavior. `--force`
      // drops only the NULL-embedding guard, never the kind policy.
      const denied = deniedKindSql('e.kind');
      const notNoise = `NOT EXISTS (SELECT 1 FROM events e WHERE e.content_ref = events_content.id AND ${denied.sql})`;
      const notStaleBelief = liveBeliefEligibilitySql(db, 'events_content.id');
      const where = opts.force
        ? `${notNoise} AND ${notStaleBelief}`
        : `embedding IS NULL AND ${notNoise} AND ${notStaleBelief}`;
      // LIMIT in SQL, not a JS slice: the embedder runs this every minute, and
      // fetching every eligible body to keep 200 blocked the event loop.
      const limitSql = opts.limit ? ` LIMIT ${Math.max(1, Math.floor(opts.limit))}` : '';
      const eligibleQ = db.prepare(
        `SELECT id, body FROM events_content WHERE ${where} ORDER BY id${limitSql}`,
      );
      rows = eligibleQ.all(...denied.params) as ContentRow[];
    }
    report.total_eligible = rows.length;

    const updateContent = db.prepare(`UPDATE events_content SET embedding = ? WHERE id = ?`);
    // recall.ts JOINs `events_content.id = events_vec.rowid`, so the vec rowid MUST equal
    // the content id. Bare INSERT into vec0 auto-assigns rowids — that only happens to
    // align when ingest writes content + vec lockstep starting from rowid 1. Reindex
    // can't make that assumption, so we set the rowid explicitly (as BigInt; vec0 rejects
    // JS Number for rowid bindings — see ingest.ts for the same workaround).
    // events_vec stores int8-quantized vectors (see vec-quantize.ts) — 4× smaller than
    // float32. vec_int8() parses the JSON int8 array form. Post-047 also binds `tier` as BigInt.
    const vecHasTier = hasVecTierColumn(db, 'events_vec');
    const insertVec = db.prepare(
      vecHasTier
        ? `INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`
        : `INSERT INTO events_vec(rowid, embedding) VALUES (?, vec_int8(?))`,
    );
    const deleteVec = db.prepare(`DELETE FROM events_vec WHERE rowid = ?`);
    // `--force` wipes existing vec rows so they re-emerge with a known-current vector.
    // When `--ids` is also set, only the targeted ids get wiped (full DELETE would erase
    // unrelated rows). The per-row `deleteVec` below handles cleanup either way.
    if (opts.force && !opts.ids) {
      db.exec('DELETE FROM events_vec');
      dropAllLocalVectors(db);
    }

    // Embed in windows of EMBED_BATCH via one batched API call (Gemini
    // batchEmbedContents), then commit writes in <=25-row transactions with
    // setImmediate yields between chunks so in-process runs never stall the daemon
    // event loop. If the batch call fails wholesale (or returns a short/empty result
    // for a row), that row falls back to a single embed.
    const EMBED_BATCH = 64;
    const writeGeminiRow = (item: { id: number; int8Json: string }) => {
      const rowidBig = BigInt(item.id);
      // Sentinel (not the vector) in events_content — the real (int8) vector goes to
      // events_vec below. See EMBEDDED_SENTINEL for why.
      updateContent.run(EMBEDDED_SENTINEL, item.id);
      // Idempotent: an existing vec row at this rowid (partial prior run, or a
      // row that had an embedding but got --force'd through) is replaced.
      deleteVec.run(rowidBig);
      if (vecHasTier) {
        insertVec.run(rowidBig, contentTier(db, item.id), item.int8Json);
      } else {
        insertVec.run(rowidBig, item.int8Json);
      }
    };
    const emitBatchProgress = (prevProcessed: number) => {
      if (!opts.batchSize) return;
      const processed = report.embedded + report.failed;
      if (
        processed > prevProcessed &&
        Math.floor(processed / opts.batchSize) > Math.floor(prevProcessed / opts.batchSize)
      ) {
        opts.onProgress?.({
          processed,
          embedded: report.embedded,
          failed: report.failed,
        });
      }
    };
    for (let i = 0; i < rows.length; i += EMBED_BATCH) {
      const window = rows.slice(i, i + EMBED_BATCH);
      let vecs: number[][] = [];
      try {
        vecs = await embedBodies(
          dispatcher,
          window.map((r) => r.body),
        );
      } catch {
        vecs = []; // whole-batch failure → per-row fallback below
      }

      for (let c = 0; c < window.length; c += REINDEX_WRITE_CHUNK_SIZE) {
        const prevProcessed = report.embedded + report.failed;
        const slice = window.slice(c, c + REINDEX_WRITE_CHUNK_SIZE);
        const prepared: Array<{ id: number; int8Json: string }> = [];
        for (let k = 0; k < slice.length; k++) {
          const row = slice[k];
          try {
            let vec = vecs[c + k];
            if (!vec || vec.length === 0) vec = await embedBody(dispatcher, row.body);
            prepared.push({ id: row.id, int8Json: quantizeToInt8Json(vec) });
          } catch (err) {
            report.failed++;
            const msg = err instanceof Error ? err.message : String(err);
            if (report.errors.length < 5) report.errors.push(`content_id=${row.id}: ${msg}`);
          }
        }
        commitChunk(db, prepared, writeGeminiRow, report, (item) => item.id);
        emitBatchProgress(prevProcessed);
        if (c + REINDEX_WRITE_CHUNK_SIZE < window.length || i + EMBED_BATCH < rows.length) {
          await yieldToEventLoop();
        }
      }
    }
  }

  report.duration_ms = Date.now() - t0;
  return report;
}

/**
 * The `embed-local` role as the local pass sees it: null when no role is configured,
 * otherwise the model tag (undefined when the provider exposes none: a model change
 * could not be detected, so the pass refuses to run).
 */
export function localEmbedRole(dispatcher: LLMDispatcher): { model: string | undefined } | null {
  try {
    const p = dispatcher.getProvider('embed-local') as { embedModelId?: string };
    return { model: p.embedModelId };
  } catch {
    return null;
  }
}

export const LOCAL_MODEL_CHANGED_MSG =
  'local embedding model changed since the local index was built; run `robin reindex --local --force` to rebuild (not mixing vector spaces)';

/** How often an idle local pass may rescan from id 0 to retry rows behind the cursor. */
export const LOCAL_WRAP_INTERVAL_MS = 60 * 60_000;
const LOCAL_EMBED_WINDOW = 64;
const LOCAL_BACKFILL_BATCH = 500;
const LOCAL_EMBED_TIMEOUT_MS = 120_000;

/**
 * Local-index pass: embed content rows lacking an events_vec_local row via the
 * `embed-local` role. Selection is "missing a local vector", so it is resumable and
 * independent of Gemini state. A model change stops the pass (no mixing) unless
 * `force` rebuilds the index from scratch.
 */
async function runLocalReindex(
  db: RobinDb,
  dispatcher: LLMDispatcher,
  opts: ReindexOptions,
  t0: number,
  report: ReindexReport,
): Promise<ReindexReport> {
  const role = localEmbedRole(dispatcher);
  if (role === null) {
    report.errors.push('no embed-local role configured in models.yaml — add `roles.embed-local`');
    report.duration_ms = Date.now() - t0;
    return report;
  }
  const model = role.model;
  if (!model) {
    report.errors.push(
      'embed-local provider exposes no model id; refusing to fill the local index (a model change would go undetected)',
    );
    report.duration_ms = Date.now() - t0;
    return report;
  }
  if (opts.force) {
    dropAllLocalVectors(db);
    db.exec(`DELETE FROM local_embed_meta; DELETE FROM correction_embeddings_local;`);
  }
  const scale = localVecScaleFor(model);
  if (assertLocalModel(db, model, scale) === 'mismatch') {
    report.errors.push(LOCAL_MODEL_CHANGED_MSG);
    report.duration_ms = Date.now() - t0;
    return report;
  }
  const denied = deniedKindSql('e.kind');
  const notStaleBelief = liveBeliefEligibilitySql(db, 'c.id');
  const limit = opts.limit ? Math.max(1, Math.floor(opts.limit)) : undefined;
  const limitSql = limit ? ` LIMIT ${limit}` : '';
  // Cursor: last attempted content id. Rows that fail every time must not be reselected
  // first forever (they would starve the index), so each pass moves past what it tried.
  // A pass that reached the end of the table moves it to the highest id seen, so idle
  // ticks scan nothing but new rows.
  const readMeta = (key: string): string | undefined =>
    (
      db.prepare(`SELECT value FROM local_embed_meta WHERE key = ?`).get(key) as
        | { value: string }
        | undefined
    )?.value;
  const writeMeta = (key: string, value: string) =>
    db.prepare(`INSERT OR REPLACE INTO local_embed_meta(key, value) VALUES (?, ?)`).run(key, value);
  const readCursor = (): number => Number(readMeta('local_cursor')) || 0;
  const writeCursor = (id: number) => writeMeta('local_cursor', String(id));
  const selectMissing = (after: number) =>
    db
      .prepare(
        `SELECT c.id, c.body FROM events_content c
          WHERE c.id > ?
            AND NOT EXISTS (SELECT 1 FROM events_vec_local v WHERE v.rowid = c.id)
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.content_ref = c.id AND ${denied.sql})
            AND ${notStaleBelief}
          ORDER BY c.id${limitSql}`,
      )
      .all(after, ...denied.params) as Array<{ id: number; body: string | Buffer }>;
  // Wrap to id 0 (a full scan of events_content: hundreds of ms on a big DB,
  // synchronous) at most once per LOCAL_WRAP_INTERVAL_MS, not on every idle tick;
  // that wrap is when rows that failed behind the cursor are retried. `rescan`
  // (the CLI backfill's first pass) starts from 0 outright.
  const cursor = opts.rescan ? 0 : readCursor();
  // Taken before the selection: a row ingested after it (another process) has a higher id.
  const top = (
    db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM events_content`).get() as { m: number }
  ).m;
  let rows = selectMissing(cursor);
  if (rows.length === 0 && cursor > 0) {
    const lastWrap = Number(readMeta('local_last_wrap_at')) || 0;
    const nowMs = Date.now();
    if (nowMs - lastWrap >= LOCAL_WRAP_INTERVAL_MS) {
      writeMeta('local_last_wrap_at', String(nowMs));
      rows = selectMissing(0);
    }
  }
  report.total_eligible = rows.length;
  const reachedEnd = limit === undefined || rows.length < limit;
  for (let i = 0; i < rows.length; i += LOCAL_EMBED_WINDOW) {
    const window = rows.slice(i, i + LOCAL_EMBED_WINDOW);
    let vecs: number[][] = [];
    try {
      vecs = await withTimeout(
        dispatcher.embed(
          'embed-local',
          window.map((r) => prepareForEmbed(r.body)),
          {
            kind: 'document',
          },
        ),
        LOCAL_EMBED_TIMEOUT_MS,
        `embed-local-batch(${window.length})`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (report.errors.length < 5)
        report.errors.push(`batch at content_id=${window[0].id}: ${msg}`);
    }
    for (let c = 0; c < window.length; c += REINDEX_WRITE_CHUNK_SIZE) {
      const slice = window.slice(c, c + REINDEX_WRITE_CHUNK_SIZE);
      const valid: Array<{ id: number; vec: number[] }> = [];
      for (let k = 0; k < slice.length; k++) {
        const row = slice[k];
        const vec = vecs[c + k];
        if (!vec || vec.length !== LOCAL_VEC_DIMS) {
          report.failed++;
          if (report.errors.length < 5)
            report.errors.push(
              `content_id=${row.id}: ${vec ? `expected ${LOCAL_VEC_DIMS}-d vector, got ${vec.length}` : 'no vector returned'}`,
            );
          continue;
        }
        valid.push({ id: row.id, vec });
      }
      const lastId = slice[slice.length - 1].id;
      commitChunk(
        db,
        valid,
        (item) => {
          writeLocalVec(db, item.id, item.vec, { tier: contentTier(db, item.id), scale });
        },
        report,
        (item) => item.id,
        () => writeCursor(lastId),
      );
      if (c + REINDEX_WRITE_CHUNK_SIZE < window.length || i + LOCAL_EMBED_WINDOW < rows.length) {
        await yieldToEventLoop();
      }
    }
    opts.onProgress?.({
      processed: report.embedded + report.failed,
      embedded: report.embedded,
      failed: report.failed,
    });
  }
  if (reachedEnd && top > readCursor()) writeCursor(top);
  report.duration_ms = Date.now() - t0;
  return report;
}

export function printReindexHuman(report: ReindexReport): void {
  console.log(
    `Reindex: ${report.embedded}/${report.total_eligible} embedded, ${report.failed} failed in ${(report.duration_ms / 1000).toFixed(1)}s`,
  );
  if (report.errors.length > 0) {
    for (const e of report.errors) console.log(`  ! ${e}`);
  }
}
