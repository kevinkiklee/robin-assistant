import { clockIso, clockNow } from '../../lib/clock.ts';
import type { LLMDispatcher } from '../llm/dispatcher.ts';
import type { RobinDb } from './db.ts';
import { buildFtsQuery, contentTerms } from './fts-query.ts';
import { ageDaysFrom, type ProvenanceClass } from './provenance.ts';
import type { EmbedSpace, QueryEmbedding } from './query-embed.ts';
import { type QueryEmbedCache, startCachedQueryEmbed } from './query-embed-cache.ts';
import {
  ARCHIVE_TIER,
  CURATED_TIER,
  hasTable,
  hasVecTierColumn,
  knnLocal,
  localVecScaleFor,
} from './vec-local.ts';
import {
  int8DistanceToFloat,
  quantizeToInt8,
  quantizeToInt8Json,
  VEC_SCALE,
} from './vec-quantize.ts';

/**
 * Curated, durable memory kinds — shared by auto-recall and the `--curated` /
 * `curated: true` filter on manual CLI/MCP recall.
 */
export const CURATED_RECALL_KINDS: ReadonlySet<string> = new Set([
  'belief.update',
  'knowledge.doc',
  'knowledge.doc.section',
]);

/** True iff `kinds` specifies the exact `CURATED_RECALL_KINDS` set (order/duplicates ignored). */
export function isExactCuratedKinds(kinds: readonly string[] | undefined): boolean {
  if (!kinds || kinds.length < CURATED_RECALL_KINDS.size) return false;
  const unique = new Set(kinds);
  if (unique.size !== CURATED_RECALL_KINDS.size) return false;
  for (const k of unique) {
    if (!CURATED_RECALL_KINDS.has(k)) return false;
  }
  return true;
}

/**
 * Partition key (`1n` curated, `2n` archive, or `undefined` for all tiers) matching
 * the requested `kinds` filter.
 */
export function tierForKinds(kinds: readonly string[] | undefined): 1n | 2n | undefined {
  if (!kinds || kinds.length === 0) return undefined;
  let hasCurated = false;
  let hasArchive = false;
  for (const k of kinds) {
    if (CURATED_RECALL_KINDS.has(k)) hasCurated = true;
    else hasArchive = true;
    if (hasCurated && hasArchive) return undefined;
  }
  return hasCurated ? CURATED_TIER : ARCHIVE_TIER;
}

interface SchemaCaps {
  version: number | null;
  curatedFts: boolean;
  beliefHeads: boolean;
  vecTier: boolean;
  localVecTier: boolean;
}

const schemaCapsCache = new WeakMap<RobinDb, SchemaCaps>();

function readSchemaVersion(db: RobinDb): number | null {
  try {
    if (typeof db.pragma !== 'function') return null;
    const v = db.pragma('schema_version', { simple: true });
    return typeof v === 'number' ? v : null;
  } catch {
    return null;
  }
}

/**
 * Detect migration-047 schema capabilities (`events_content_curated_fts`,
 * `belief_heads`, partitioned `vec0`), cached per `db` and invalidated whenever
 * `PRAGMA schema_version` changes so pre-047 DBs and live upgrades work seamlessly.
 */
function getSchemaCaps(db: RobinDb): SchemaCaps {
  const version = readSchemaVersion(db);
  const cached = schemaCapsCache.get(db);
  if (cached && version !== null && cached.version === version) {
    return cached;
  }
  const caps: SchemaCaps = {
    version,
    curatedFts: hasTable(db, 'events_content_curated_fts'),
    beliefHeads: hasTable(db, 'belief_heads'),
    vecTier: hasVecTierColumn(db, 'events_vec'),
    localVecTier: hasVecTierColumn(db, 'events_vec_local'),
  };
  if (version !== null) {
    schemaCapsCache.set(db, caps);
  }
  return caps;
}

/** Query is truncated to this many chars before embedding — bounds embed latency/cost on
 *  pathological prompts (a pasted file, a giant diff) without hurting recall quality.
 *  Exported so the auto-recall composer can replicate the EXACT embed input when it
 *  pre-embeds the turn query to share with the habit slice (keeps factual recall identical). */
export const MAX_EMBED_QUERY_CHARS = 2000;
/** Reciprocal Rank Fusion constant. 60 is the canonical value from the original RRF paper. */
const RRF_K = 60;
/**
 * With a `kinds` filter the vec0 KNN can't filter on the joined `events.kind`
 * (vec0 only filters its own metadata columns), so we over-fetch k and filter
 * after the join. 8× a 50-row pool = 400 sits at the recall-vs-latency knee.
 */
const VEC_KIND_OVERFETCH = 8;
const VEC_MAX_K = 1000;

export interface RecallOptions {
  limit?: number;
  mode?: 'lex' | 'vec' | 'hybrid';
  /**
   * Drop vector hits whose L2 distance exceeds this floor. `events_vec` is a vec0
   * default-L2 table, so a large distance means "not actually similar". Without a
   * floor, hybrid recall pads its result set with semantically-unrelated rows (the
   * old `1 - distance` score even went negative for distance > 1 yet still ranked
   * them). `undefined` = no floor, preserving prior behavior for existing callers;
   * the auto-recall composer passes an explicit, measured floor. Compared against the
   * distance in whichever space served the recall (Gemini or local) — the two models'
   * distances differ, so a caller that can get either space must pick the floor per space.
   */
  maxDistance?: number;
  /** Tags the `recall_log` row so auto-recall noise can later be separated from manual queries. */
  source?: 'auto' | 'manual';
  /** Correlates the recall to a session (auto-recall hot path); stored on the log row. */
  sessionId?: string;
  /**
   * Precomputed query embedding to reuse INSTEAD of re-embedding inside recall. The
   * auto-recall composer embeds the turn query once and shares the SAME vector with the
   * habit-injection slice (design §9) so the wire costs zero extra embed calls. Must be
   * the embedding of `query.slice(0, MAX_EMBED_QUERY_CHARS)` (the exact input recall would
   * have embedded) for the factual result to stay byte-identical. Absent (every existing
   * caller) → recall embeds internally exactly as before. Always a Gemini-space vector;
   * `query` (below) wins when both are given.
   */
  queryEmbedding?: number[];
  /**
   * Precomputed query embedding WITH its space, from `embedQueryForRecall`. A local
   * vector searches `events_vec_local`, a Gemini one `events_vec` — never the other.
   * `null` = the caller already tried and every embed failed: go lexical-only without
   * embedding again (one embed attempt per turn). `undefined` = embed here, once.
   */
  query?: QueryEmbedding | null;
  /**
   * Embed straight into the local space when recall embeds itself. Online callers pair
   * this with `offline: false` (400 ms local cap → Gemini fallback). Default false.
   */
  preferLocal?: boolean;
  /**
   * True offline/unreachable mode: embed locally with no 400 ms cap and never call
   * Gemini. Ignored when `query` or `queryEmbedding` is supplied.
   */
  offline?: boolean;
  /**
   * Strict space: use ONLY this embedding space — no Gemini→local fallback, and a
   * supplied query vector from the other space is treated as no vector (lexical-only).
   * For callers whose numbers mean something in one space only, e.g. the recall-replay
   * harness that calibrates the Gemini floors. Absent → no restriction.
   */
  space?: EmbedSpace;
  /**
   * Invoked (best-effort) with the inserted recall_log rowid after every successful
   * log write, so a caller can later UPDATE its own row — the auto-recall composer
   * uses it to record the true kept set in `kept_json`. Fires inside logRecall's
   * try, and the callback is wrapped in its own try: a caller bug can neither kill
   * the log write nor break recall()'s return.
   */
  onLogged?: (logRowId: number) => void;
  /**
   * When supplied, `recall()` skips the synchronous `INSERT INTO recall_log` and
   * passes the constructed `RecallLogEntry` to `deferLog(entry)` instead. Best-effort:
   * exceptions thrown by the callback are swallowed.
   */
  deferLog?: (entry: RecallLogEntry) => void;
  /**
   * Optional bounded LRU/TTL cache for query embeddings, used when `recall()` embeds
   * itself (`supplied === undefined`, `mode !== 'lex'`).
   */
  embedCache?: QueryEmbedCache;
  /**
   * Restrict BOTH branches to events of these kinds, applied inside retrieval (the
   * FTS join and an over-fetched KNN) rather than after it — so a corpus dominated
   * by transcripts/telemetry can't crowd curated rows out of a fixed-size pool.
   * Absent → no kind filter (prior behavior).
   */
  kinds?: readonly string[];
  /**
   * How lexical terms combine. 'all' (default) = every content term must match (the
   * historical implicit-AND); 'any' = OR, ranked by bm25 — right for conversational
   * prompts where an AND of 15 words matches nothing. 'any' needs a floor (below).
   */
  lexMatch?: 'all' | 'any';
  /**
   * Corroboration floor for lexical hits in hybrid mode: a lex hit on an EMBEDDED row
   * survives only when that row's vector distance to the query is ≤ this. bm25 alone
   * can't separate junk from signal (its magnitude scales with query length — a long
   * off-topic prompt scores −27 on junk while "lakeport lodge" scores −22 on the exact
   * belief), but a lexical match the embedding also finds close is real. Rows with no
   * embedding yet (embedder lag, NO_EMBED kinds) fall back to `lexMinTermScore`. Like
   * `maxDistance`, measured in whichever space served the recall; "embedded" likewise
   * means "has a vector in that space".
   */
  lexMaxDistance?: number;
  /**
   * bm25 floor, per query content term: a lex hit needs −rank ÷ termCount ≥ this. Used
   * where vector corroboration is unavailable (lex mode, embed failure, un-embedded
   * row). Undefined → no floor.
   */
  lexMinTermScore?: number;
}

export interface RecallLogEntry {
  ts: string;
  queryHash: string;
  resultCount: number;
  source: 'auto' | 'manual';
  outcome: string;
  topScore: number | null;
  sessionId: string | null;
  injectedContentIds: string;
  space: string;
  keptJson?: string | null;
}

export interface RecallHit {
  eventId: number;
  contentId: number;
  body: string;
  score: number;
  source: 'lex' | 'vec';
  /** Event kind tag (e.g. 'belief.update', 'session.captured'). */
  kind?: string;
  /** Days since the event was recorded. */
  ageDays?: number;
  /** Stored confidence — belief.update hits only. */
  confidence?: number | null;
  /** Provenance class — belief.update hits only. */
  provenance?: ProvenanceClass;
  /** Relative path under user-data — knowledge.doc / knowledge.doc.section hits only. */
  docPath?: string;
  /**
   * Float L2 distance between the query and this row's embedding, when known (every
   * vec hit; lex hits corroborated by the vector branch). The honest relevance signal —
   * the fused RRF score is rank-only, so the top hit always scores 1/60.
   */
  distance?: number;
}

/**
 * Enrich a hit set with kind, ageDays, and (for belief.update) confidence + provenance.
 * ONE query over the final result set only — never touches the hot FTS/vec scan.
 * Best-effort: any error returns the hits unmodified.
 */
function enrichHits(db: RobinDb, hits: RecallHit[], nowMs: number = clockNow()): RecallHit[] {
  if (hits.length === 0) return hits;
  try {
    const ids = hits.map((h) => h.eventId);
    const placeholders = ids.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT id, kind, ts, payload FROM events WHERE id IN (${placeholders})`)
      .all(...ids) as Array<{ id: number; kind: string; ts: string; payload: string | null }>;
    const byId = new Map(rows.map((r) => [r.id, r]));
    return hits.map((h) => {
      const row = byId.get(h.eventId);
      if (!row) return h;
      const enriched: RecallHit = { ...h, kind: row.kind, ageDays: ageDaysFrom(row.ts, nowMs) };
      if (row.kind === 'belief.update' && row.payload) {
        try {
          const p = JSON.parse(row.payload) as Record<string, unknown>;
          enriched.confidence = typeof p.confidence === 'number' ? p.confidence : null;
          enriched.provenance = (p.provenance as ProvenanceClass | undefined) ?? 'unknown';
          // Epistemic age tracks last-verified, not creation — keep this in step
          // with the primer/freshness surfaces (which use verified_at ?? ts).
          if (typeof p.verified_at === 'string') {
            enriched.ageDays = ageDaysFrom(p.verified_at, nowMs);
          }
        } catch {
          // malformed payload — leave confidence/provenance absent
        }
      } else if (
        (row.kind === 'knowledge.doc' || row.kind === 'knowledge.doc.section') &&
        row.payload
      ) {
        try {
          const p = JSON.parse(row.payload) as Record<string, unknown>;
          if (typeof p.path === 'string' && p.path) enriched.docPath = p.path;
        } catch {
          // malformed payload — leave docPath absent
        }
      }
      return enriched;
    });
  } catch {
    return hits;
  }
}

/**
 * Drop `belief.update` hits that are no longer the live truth. A belief event is
 * surfaced only when it is the current head for its topic (latest by ts,id) AND
 * that head is not retracted. Superseded and retracted belief events stay in the
 * events corpus — and stay FTS/vec-indexed — so without this filter recall happily
 * re-surfaces a claim the belief layer has already overturned (the primer, freshness,
 * and dream passes all filter retracted heads; recall was the one read path that did
 * not). Concretely: an old "Robin uses a SurrealDB backend" assertion that was
 * bulk-retracted but never deleted would keep getting auto-recalled. Non-belief hits
 * pass through untouched. Best-effort: any error returns the hits unfiltered.
 */
export function filterStaleBeliefHits(db: RobinDb, hits: RecallHit[]): RecallHit[] {
  if (hits.length === 0) return hits;
  try {
    const ids = hits.map((h) => h.eventId);
    const ph = ids.map(() => '?').join(',');
    const beliefRows = db
      .prepare(
        `SELECT id, json_extract(payload,'$.topic') AS topic
           FROM events WHERE kind = 'belief.update' AND id IN (${ph})`,
      )
      .all(...ids) as Array<{ id: number; topic: string | null }>;
    if (beliefRows.length === 0) return hits; // no belief hits → nothing to filter

    const topicBeliefIds = beliefRows.filter((r) => !!r.topic).map((r) => r.id);
    if (topicBeliefIds.length === 0) return hits; // only topic-less beliefs → keep all
    const topicBeliefSet = new Set(topicBeliefIds);

    if (getSchemaCaps(db).beliefHeads) {
      const bph = topicBeliefIds.map(() => '?').join(',');
      const liveRows = db
        .prepare(
          `SELECT head_event_id FROM belief_heads WHERE head_event_id IN (${bph}) AND retracted = 0`,
        )
        .all(...topicBeliefIds) as Array<{ head_event_id: number }>;
      const liveSet = new Set(liveRows.map((r) => r.head_event_id));
      return hits.filter((h) => !topicBeliefSet.has(h.eventId) || liveSet.has(h.eventId));
    }

    // Pre-047 fallback: window scan over `events` when `belief_heads` does not exist.
    const topicByEvent = new Map(beliefRows.map((r) => [r.id, r.topic]));
    const topics = [...new Set(beliefRows.map((r) => r.topic).filter((t): t is string => !!t))];
    const tph = topics.map(() => '?').join(',');
    // Current head (+ retracted flag) per topic: the belief.update with the latest (ts,id).
    const heads = db
      .prepare(
        `SELECT topic, headId, retracted FROM (
           SELECT json_extract(payload,'$.topic') AS topic, id AS headId,
                  json_extract(payload,'$.retracted') AS retracted,
                  ROW_NUMBER() OVER (
                    PARTITION BY json_extract(payload,'$.topic')
                    ORDER BY ts DESC, id DESC
                  ) AS rn
             FROM events
            WHERE kind = 'belief.update' AND json_extract(payload,'$.topic') IN (${tph})
         ) WHERE rn = 1`,
      )
      .all(...topics) as Array<{
      topic: string;
      headId: number;
      retracted: number | string | null;
    }>;
    const headByTopic = new Map(heads.map((h) => [h.topic, h]));

    return hits.filter((h) => {
      if (!topicByEvent.has(h.eventId)) return true; // not a belief hit — keep
      const topic = topicByEvent.get(h.eventId);
      const head = topic ? headByTopic.get(topic) : undefined;
      if (!head) return true; // head unknown — don't over-filter
      return h.eventId === head.headId && head.retracted !== 1 && head.retracted !== 'true';
    });
  } catch {
    return hits;
  }
}

/** Same idiom as capture.ts dedup hash — base64-truncated so repeat queries collide intentionally. */
function queryHash(query: string): string {
  return Buffer.from(query).toString('base64').slice(0, 64);
}

/**
 * Reciprocal Rank Fusion: merge ranked result lists by `Σ 1/(RRF_K + rank)`, where
 * `rank` is each hit's 0-based position within its own list. Position — not the
 * raw lex/vec score — is all that matters, which sidesteps the incompatible-scale
 * bug of the old additive merge (FTS `-rank` summed with vec `1 - distance`). An
 * item that ranks well in BOTH lists rises to the top. Merge key is `contentId`;
 * the first-seen hit's body/source are kept and its fused score accumulated.
 */
export function fuseRRF(lists: RecallHit[][], limit: number, k = RRF_K): RecallHit[] {
  const fused = new Map<number, RecallHit>();
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const contribution = 1 / (k + rank);
      const existing = fused.get(hit.contentId);
      if (existing) existing.score += contribution;
      else fused.set(hit.contentId, { ...hit, score: contribution });
    });
  }
  return Array.from(fused.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/**
 * The `top_score` written to recall_log. The fused RRF score is position-only (rank-1 is
 * always 1/60 ≈ 0.0167 — 464 of the last month's auto rows logged exactly that), so it
 * says nothing about relevance. When any hit carries a vector distance we log the best
 * vector similarity, `1 − min(distance)` (same scale the `maxDistance` floor uses: 0.18 ⇔
 * distance 0.82). Pure-lexical results fall back to the top hit's raw score (bm25, −rank).
 */
export function topScoreOf(hits: RecallHit[]): number | null {
  if (hits.length === 0) return null;
  let best: number | undefined;
  for (const h of hits) {
    if (h.distance !== undefined && (best === undefined || h.distance < best)) best = h.distance;
  }
  return best !== undefined ? 1 - best : hits[0].score;
}

/** Which index served a recall: a vector space, or lexical-only (`recall_log.space`). */
export type RecallSpace = EmbedSpace | 'lex';

/** Construct a `RecallLogEntry` from finalized recall hits. */
export function buildRecallLogEntry(
  query: string,
  hits: RecallHit[],
  source: 'auto' | 'manual',
  sessionId: string | undefined,
  space: RecallSpace,
): RecallLogEntry {
  return {
    ts: clockIso(),
    queryHash: queryHash(query),
    resultCount: hits.length,
    source,
    outcome: hits.length === 0 ? 'miss' : 'answered',
    topScore: topScoreOf(hits),
    sessionId: sessionId ?? null,
    injectedContentIds: JSON.stringify(hits.map((h) => h.contentId)),
    space,
  };
}

/** Insert a `RecallLogEntry` row synchronously (best-effort) and invoke optional `onLogged`. */
export function writeRecallLog(
  db: RobinDb,
  entry: RecallLogEntry,
  onLogged?: (logRowId: number) => void,
): void {
  try {
    const info = db
      .prepare(
        `INSERT INTO recall_log
         (ts, query_hash, result_count, source, outcome, top_score, session_id, injected_content_ids, space)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.ts,
        entry.queryHash,
        entry.resultCount,
        entry.source,
        entry.outcome,
        entry.topScore,
        entry.sessionId,
        entry.injectedContentIds,
        entry.space,
      );
    if (onLogged) {
      try {
        onLogged(Number(info.lastInsertRowid));
      } catch {
        // A caller bug in the callback must not kill logging or recall.
      }
    }
  } catch {
    // Logging is best-effort; never let it block the recall response.
  }
}

/**
 * Insert a recall_log row for every recall() call, with a deterministic outcome set
 * at log time: `miss` (zero hits) or `answered` (≥1 hit). This closes the loop that
 * previously left every row stuck at `outcome='pending'` (the deferred dream scorer
 * never shipped), making recall precision (`answered / total`) measurable. We also
 * persist `top_score` (the best hit's fused/raw score), the `session_id`, and the
 * surfaced `content_ids` — linkage a richer relevance scorer can use later. `source`
 * separates auto-recall hot-path queries from manual/MCP ones; `space` records which
 * index answered, so offline recall quality can be checked afterwards.
 */
function logRecall(
  db: RobinDb,
  query: string,
  hits: RecallHit[],
  source: 'auto' | 'manual',
  sessionId: string | undefined,
  onLogged: ((logRowId: number) => void) | undefined,
  deferLog: ((entry: RecallLogEntry) => void) | undefined,
  space: RecallSpace,
): void {
  try {
    const entry = buildRecallLogEntry(query, hits, source, sessionId, space);
    if (deferLog) {
      deferLog(entry);
      return;
    }
    writeRecallLog(db, entry, onLogged);
  } catch {
    // Logging is best-effort; never let it block the recall response.
  }
}

/**
 * Manual-recall cleanup for noisy raw transcripts: drop harness-echo captures
 * (`[USER] <local-command-caveat>…`) unless explicitly queried, and collapse
 * duplicate snapshots of the same captured session (same leading 140 normalized
 * chars) so one transcript can't crowd out curated hits. Non-session hits and
 * auto-recall pass through untouched.
 */
function dedupeManualSessionHits(hits: RecallHit[], query: string, limit: number): RecallHit[] {
  const wantCaveat = /local-command-caveat/i.test(query);
  const seenPrefix = new Set<string>();
  const out: RecallHit[] = [];
  for (const h of hits) {
    if (h.kind === 'session.captured') {
      const compact = h.body.replace(/\s+/g, ' ').trim();
      if (!wantCaveat && /^\[USER\]\s*<local-command-caveat>/i.test(compact)) continue;
      const prefix = compact.slice(0, 140).toLowerCase();
      if (seenPrefix.has(prefix)) continue;
      seenPrefix.add(prefix);
    }
    out.push(h);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Shared read tail for every recall return path: drop stale beliefs, enrich, dedupe.
 * Filtering before enrichment keeps a retracted/superseded belief out of both the
 * returned hits and the recall_log content-id set.
 */
function finalizeRead(
  db: RobinDb,
  query: string,
  hits: RecallHit[],
  source: 'auto' | 'manual',
  limit?: number,
  nowMs?: number,
): RecallHit[] {
  const live = filterStaleBeliefHits(db, hits);
  const enriched = enrichHits(db, live, nowMs);
  return source === 'manual' && limit !== undefined
    ? dedupeManualSessionHits(enriched, query, limit)
    : enriched;
}

/** Placeholders + params for an optional `kind IN (…)` clause on the given column. */
function kindClause(
  col: string,
  kinds: readonly string[] | undefined,
): { sql: string; params: string[] } {
  if (!kinds || kinds.length === 0) return { sql: '', params: [] };
  return { sql: ` AND ${col} IN (${kinds.map(() => '?').join(',')})`, params: [...kinds] };
}

/** Event-id lookup expression for live curated content rows (prefers `belief_heads`). */
function curatedEventIdExpr(contentIdExpr: string, hasBeliefHeads: boolean): string {
  return hasBeliefHeads
    ? `COALESCE(
         (SELECT bh.head_event_id FROM belief_heads bh WHERE bh.content_ref = ${contentIdExpr} AND bh.retracted = 0 LIMIT 1),
         (SELECT id FROM events WHERE content_ref = ${contentIdExpr} AND kind IN ('knowledge.doc', 'knowledge.doc.section') LIMIT 1)
       )`
    : `(SELECT id FROM events WHERE content_ref = ${contentIdExpr} AND kind IN ('belief.update', 'knowledge.doc', 'knowledge.doc.section') LIMIT 1)`;
}

interface LexRow {
  contentId: number;
  body: string;
  rank: number;
  eventId: number | null;
  embedded: number;
}

interface VecRow {
  contentId: number;
  body: string;
  /** Float L2 distance (the int8 scale already divided out). */
  distance: number;
  eventId: number | null;
}

/** KNN over the Gemini index (`events_vec`, int8 at VEC_SCALE). */
function geminiVecRows(
  db: RobinDb,
  vec: number[],
  limit: number,
  kinds: readonly string[] | undefined,
  caps: SchemaCaps,
): VecRow[] {
  // events_vec stores int8-quantized vectors — quantize the query the same way.
  const q8 = quantizeToInt8Json(vec);
  const exactCurated = isExactCuratedKinds(kinds);
  const tier = caps.vecTier ? tierForKinds(kinds) : undefined;
  let rows: VecRow[];
  if (exactCurated && tier !== undefined) {
    // Partitioned curated scan (`tier = 1`) requires zero 8× over-fetch.
    rows = db
      .prepare(`
        SELECT events_content.id AS contentId, events_content.body AS body, distance,
               ${curatedEventIdExpr('events_content.id', caps.beliefHeads)} AS eventId
          FROM events_vec
          JOIN events_content ON events_content.id = events_vec.rowid
         WHERE events_vec.embedding MATCH vec_int8(?) AND k = ? AND events_vec.tier = ?
         ORDER BY distance
      `)
      .all(q8, limit, tier) as VecRow[];
  } else if (kinds) {
    // Custom subset (or pre-047 curated fallback): over-fetch k and filter on the join,
    // restricting the vec0 scan to `tier` when all requested kinds share one partition.
    const k = Math.max(Math.min(limit * VEC_KIND_OVERFETCH, VEC_MAX_K), limit);
    const kc = kindClause('kind', kinds);
    const tierSql = tier !== undefined ? ' AND tier = ?' : '';
    const tierParams = tier !== undefined ? [tier] : [];
    rows = db
      .prepare(`
        SELECT * FROM (
          SELECT knn.contentId AS contentId, events_content.body AS body, knn.distance AS distance,
                 (SELECT id FROM events WHERE content_ref = knn.contentId${kc.sql} LIMIT 1) AS eventId
            FROM (SELECT rowid AS contentId, distance FROM events_vec
                   WHERE embedding MATCH vec_int8(?) AND k = ?${tierSql}) knn
            JOIN events_content ON events_content.id = knn.contentId
        ) WHERE eventId IS NOT NULL
         ORDER BY distance
         LIMIT ?
      `)
      .all(...kc.params, q8, k, ...tierParams, limit) as VecRow[];
  } else {
    rows = db
      .prepare(`
      SELECT events_content.id AS contentId, events_content.body AS body, distance,
             (SELECT id FROM events WHERE content_ref = events_content.id LIMIT 1) AS eventId
        FROM events_vec
        JOIN events_content ON events_content.id = events_vec.rowid
       WHERE events_vec.embedding MATCH vec_int8(?) AND k = ?
       ORDER BY distance
    `)
      .all(q8, limit) as VecRow[];
  }
  // int8 L2 distance = SCALE × float L2 distance; normalize back so the maxDistance
  // floor and `1 - distance` score keep their float-calibrated meaning (e.g.
  // AUTO_RECALL_MAX_DISTANCE = 0.82 stays valid unchanged).
  return rows.map((r) => ({ ...r, distance: int8DistanceToFloat(r.distance) }));
}

/**
 * KNN over the local index (`events_vec_local` via `knnLocal`, distances already
 * float). Uses `tier = 1` without over-fetch for exact curated recall, `tier` + 8×
 * over-fetch for single-tier custom subsets, and untiered global KNN otherwise.
 */
function localVecRows(
  db: RobinDb,
  vec: number[],
  limit: number,
  kinds: readonly string[] | undefined,
  caps: SchemaCaps,
  opts?: { scale?: number },
): VecRow[] {
  const exactCurated = isExactCuratedKinds(kinds);
  const tier = caps.localVecTier ? tierForKinds(kinds) : undefined;
  const k =
    !kinds || (exactCurated && tier !== undefined)
      ? limit
      : Math.max(Math.min(limit * VEC_KIND_OVERFETCH, VEC_MAX_K), limit);
  const scale = opts?.scale ?? localVecScaleFor();
  const knn = knnLocal(db, vec, k, tier !== undefined ? { tier, scale } : { scale });
  if (knn.length === 0) return [];
  const ph = knn.map(() => '?').join(',');
  let rows: Array<Omit<VecRow, 'distance'>>;
  if (exactCurated && tier !== undefined && caps.beliefHeads) {
    rows = db
      .prepare(`
        SELECT events_content.id AS contentId, events_content.body AS body,
               ${curatedEventIdExpr('events_content.id', true)} AS eventId
          FROM events_content
         WHERE events_content.id IN (${ph})
      `)
      .all(...knn.map((r) => r.contentId)) as Array<Omit<VecRow, 'distance'>>;
  } else {
    const kc = kindClause('kind', kinds);
    rows = db
      .prepare(`
        SELECT events_content.id AS contentId, events_content.body AS body,
               (SELECT id FROM events WHERE content_ref = events_content.id${kc.sql} LIMIT 1) AS eventId
          FROM events_content
         WHERE events_content.id IN (${ph})
      `)
      .all(...kc.params, ...knn.map((r) => r.contentId)) as Array<Omit<VecRow, 'distance'>>;
  }
  const byId = new Map(rows.map((r) => [r.contentId, r]));
  const out: VecRow[] = [];
  for (const n of knn) {
    const r = byId.get(n.contentId);
    if (!r) continue; // vector without a content row (JOIN semantics)
    if (kinds && r.eventId === null) continue;
    out.push({ ...r, distance: n.distance });
  }
  return kinds && !(exactCurated && tier !== undefined) ? out.slice(0, limit) : out;
}

/** Content ids (of `ids`) that have a vector in the local index. */
function locallyEmbedded(db: RobinDb, ids: number[]): Set<number> {
  const found = new Set<number>();
  if (ids.length === 0) return found;
  // Point lookups (`WHERE rowid = ?`) hit vec0's rowid index in O(1); `WHERE rowid IN (...)`
  // triggers a full virtual-table scan in sqlite-vec (~30x slower).
  const stmt = db.prepare(`SELECT 1 FROM events_vec_local WHERE rowid = ?`);
  for (const id of ids) {
    if (stmt.get(BigInt(id)) !== undefined) found.add(id);
  }
  return found;
}

/**
 * Direct float L2 distances for specific contentIds that matched FTS but fell
 * outside the top-K vector KNN window. Without this, `lexMaxDistance` silently
 * drops any embedded lexical hit ranked past K even when its true vector distance
 * sits comfortably under the corroboration floor.
 */
function directVecDistances(
  db: RobinDb,
  space: EmbedSpace,
  vec: number[],
  ids: number[],
  opts?: { scale?: number },
): Map<number, number> {
  const out = new Map<number, number>();
  if (ids.length === 0) return out;
  const table = space === 'local' ? 'events_vec_local' : 'events_vec';
  const scale = space === 'local' ? (opts?.scale ?? localVecScaleFor()) : VEC_SCALE;
  try {
    const q8 = quantizeToInt8(vec, scale);
    const qBuf = Buffer.from(q8.buffer, q8.byteOffset, q8.byteLength);
    // Single-rowid point lookups with a raw int8 Buffer avoid vec0's `IN (...)` full scan
    // and skip JSON stringify/parse (~30x faster on 50-row auto-recall corroboration).
    const stmt = db.prepare(
      `SELECT vec_distance_L2(embedding, vec_int8(?)) AS distance FROM ${table} WHERE rowid = ?`,
    );
    for (const id of ids) {
      const r = stmt.get(qBuf, BigInt(id)) as { distance: number } | undefined;
      if (r && typeof r.distance === 'number' && Number.isFinite(r.distance)) {
        out.set(id, int8DistanceToFloat(r.distance, scale));
      }
    }
  } catch {
    // Best-effort — missing vec table or sqlite-vec error leaves map empty.
  }
  return out;
}

export interface RecallReadParams {
  query: string;
  limit?: number;
  mode?: 'lex' | 'vec' | 'hybrid';
  maxDistance?: number;
  source?: 'auto' | 'manual';
  kinds?: readonly string[];
  lexMatch?: 'all' | 'any';
  lexMaxDistance?: number;
  lexMinTermScore?: number;
  /** Pre-resolved query embedding (or null for lexical-only). */
  queryEmbedding?: QueryEmbedding | null;
  /** Strict space constraint, matching `RecallOptions.space`. */
  space?: EmbedSpace;
  /** Pin reference epoch ms for deterministic `ageDays` across worker/main threads. */
  nowMs?: number;
}

export interface RecallReadResult {
  hits: RecallHit[];
  space: RecallSpace;
}

interface LexStage {
  lexRows: LexRow[];
  lexHits: RecallHit[];
  embeddedById: Map<number, boolean>;
  passesTermFloor: (h: RecallHit) => boolean;
}

function resolveFetchLimit(
  limit: number,
  source: 'auto' | 'manual',
  kinds: readonly string[] | undefined,
): number {
  // Over-fetch on manual recall when session.captured is eligible so deduping noisy
  // duplicate session snapshots still returns up to `limit` distinct hits (never shrink >100).
  const mayHaveSessions = !kinds || kinds.includes('session.captured');
  return source === 'manual' && mayHaveSessions ? Math.max(limit, Math.min(limit * 3, 100)) : limit;
}

function prepareLexStage(
  db: RobinDb,
  query: string,
  kinds: readonly string[] | undefined,
  lexMatch: 'all' | 'any' | undefined,
  lexMinTermScore: number | undefined,
  fetchLimit: number,
  caps: SchemaCaps,
): LexStage {
  const exactCurated = isExactCuratedKinds(kinds);

  // FTS5 reads punctuation, hyphens, colons, quotes and bare AND/OR/NOT/NEAR as syntax, so
  // a raw conversational prompt raised SQLITE_ERROR (72% of real prompts did, 2026-10-03).
  // buildFtsQuery reduces the text to quoted content terms that can never parse as syntax.
  const terms = contentTerms(query);
  const ftsQuery = buildFtsQuery(query, lexMatch ?? 'all');
  const termCount = Math.max(1, terms.length);
  const runLex = (matchExpr: string): LexRow[] => {
    if (exactCurated && caps.curatedFts) {
      return db
        .prepare(`
        SELECT m.contentId AS contentId,
               ec.body AS body,
               m.rank AS rank,
               ec.embedding IS NOT NULL AS embedded,
               ${curatedEventIdExpr('m.contentId', caps.beliefHeads)} AS eventId
          FROM (
            SELECT rowid AS contentId, rank
              FROM events_content_curated_fts
             WHERE events_content_curated_fts MATCH ?
             ORDER BY rank
             LIMIT ?
          ) m
          JOIN events_content ec ON ec.id = m.contentId
         ORDER BY m.rank
      `)
        .all(matchExpr, fetchLimit) as LexRow[];
    }
    // Single-lookup uncurated/custom FTS: filter on `(rowid, rank)` via EXISTS before
    // joining `events_content` so large non-matching bodies are never touched.
    const kc = kindClause('kind', kinds);
    return db
      .prepare(`
      SELECT m.contentId AS contentId,
             ec.body AS body,
             m.rank AS rank,
             ec.embedding IS NOT NULL AS embedded,
             (SELECT id FROM events WHERE content_ref = m.contentId${kc.sql} LIMIT 1) AS eventId
        FROM (
          SELECT rowid AS contentId, rank
            FROM events_content_fts
           WHERE events_content_fts MATCH ?
             AND EXISTS (SELECT 1 FROM events WHERE content_ref = events_content_fts.rowid${kc.sql})
           ORDER BY rank
           LIMIT ?
        ) m
        JOIN events_content ec ON ec.id = m.contentId
       ORDER BY m.rank
    `)
      .all(...kc.params, matchExpr, ...kc.params, fetchLimit) as LexRow[];
  };

  let lexRows: LexRow[] = [];
  if (ftsQuery) {
    try {
      lexRows = runLex(ftsQuery);
      // Manual recall defaults to strict AND (`lexMatch === undefined`). When an
      // extra query term prevents any doc from matching ALL words (e.g. a multi-word
      // question against a terse note), fall back to OR ranked by BM25.
      if (lexRows.length === 0 && lexMatch === undefined && terms.length >= 2) {
        const orQuery = buildFtsQuery(query, 'any');
        if (orQuery && orQuery !== ftsQuery) {
          lexRows = runLex(orQuery);
        }
      }
    } catch {
      // Defensive: buildFtsQuery output always parses, but a corrupt FTS index must not
      // take recall down — treat as zero lex hits and let vec carry the load.
      lexRows = [];
    }
  }
  const lexHits: RecallHit[] = [];
  for (const r of lexRows) {
    if (r.eventId === null) continue;
    lexHits.push({
      eventId: r.eventId,
      contentId: r.contentId,
      body: r.body,
      score: -r.rank,
      source: 'lex',
    });
  }
  // bm25 floor for lex hits that can't be corroborated by the vector branch.
  const passesTermFloor = (h: RecallHit): boolean =>
    lexMinTermScore === undefined || h.score / termCount >= lexMinTermScore;
  const embeddedById = new Map(lexRows.map((r) => [r.contentId, r.embedded === 1]));
  return { lexRows, lexHits, embeddedById, passesTermFloor };
}

function finishRecallRead(
  db: RobinDb,
  params: RecallReadParams,
  lex: LexStage,
  caps: SchemaCaps,
  limit: number,
  fetchLimit: number,
  mode: 'lex' | 'vec' | 'hybrid',
  source: 'auto' | 'manual',
  kinds: readonly string[] | undefined,
  q: QueryEmbedding | null,
): RecallReadResult {
  const lexOnly = (): RecallReadResult => ({
    hits: finalizeRead(
      db,
      params.query,
      lex.lexHits.filter(lex.passesTermFloor),
      source,
      limit,
      params.nowMs,
    ),
    space: 'lex',
  });

  if (mode === 'lex' || !q) {
    return lexOnly();
  }

  const vecHits: RecallHit[] = [];
  /** Float distance of every KNN candidate (pre-floor) — the lexical corroboration lookup. */
  const knnDistance = new Map<number, number>();
  /** Whether a lex row has a vector in the space being searched (else: bm25 fallback). */
  let isEmbedded = (contentId: number): boolean => lex.embeddedById.get(contentId) === true;
  try {
    // A vector is only ever scored against its own space's table.
    const vecRows =
      q.space === 'local'
        ? localVecRows(db, q.vec, fetchLimit, kinds, caps, { scale: localVecScaleFor(q.model) })
        : geminiVecRows(db, q.vec, fetchLimit, kinds, caps);
    if (q.space === 'local') {
      // `events_content.embedding` marks the Gemini vector; the local index has its own rows.
      const local = locallyEmbedded(
        db,
        lex.lexRows.map((r) => r.contentId),
      );
      isEmbedded = (contentId) => local.has(contentId);
    }
    for (const r of vecRows) {
      const dist = r.distance;
      knnDistance.set(r.contentId, dist);
      // L2 distance floor: drop hits the embedding model considers far. Skipped when
      // maxDistance is undefined so existing callers see no behavior change.
      if (params.maxDistance !== undefined && dist > params.maxDistance) continue;
      if (r.eventId !== null) {
        vecHits.push({
          eventId: r.eventId,
          contentId: r.contentId,
          body: r.body,
          score: 1 - dist,
          source: 'vec',
          distance: dist,
        });
      }
    }
  } catch {
    return lexOnly();
  }

  if (mode === 'vec') {
    return {
      hits: finalizeRead(db, params.query, vecHits, source, limit, params.nowMs),
      space: q.space,
    };
  }

  // Lexical corroboration (lexMaxDistance): an embedded lex hit must also sit close in
  // vector space; an un-embedded one (embedder lag) falls back to the bm25 term floor.
  // Compute direct L2 distance for embedded FTS hits that weren't in the top-K KNN window
  // so strong lexical matches aren't dropped simply for ranking #K+1 in vector search.
  let lexKept = lex.lexHits;
  if (params.lexMaxDistance !== undefined) {
    const missingIds = lex.lexHits
      .filter((h) => !knnDistance.has(h.contentId) && isEmbedded(h.contentId))
      .map((h) => h.contentId);
    if (missingIds.length > 0) {
      for (const [id, dist] of directVecDistances(
        db,
        q.space,
        q.vec,
        missingIds,
        q.space === 'local' ? { scale: localVecScaleFor(q.model) } : undefined,
      )) {
        knnDistance.set(id, dist);
      }
    }
    const maxD = params.lexMaxDistance;
    lexKept = [];
    for (const h of lex.lexHits) {
      const d = knnDistance.get(h.contentId);
      if (d !== undefined && d <= maxD) lexKept.push({ ...h, distance: d });
      else if (!isEmbedded(h.contentId) && lex.passesTermFloor(h)) lexKept.push(h);
    }
  } else if (params.lexMinTermScore !== undefined) {
    lexKept = lex.lexHits.filter(lex.passesTermFloor);
  }

  // Carry the vector distance onto the fused hit whichever list it came from first, so
  // downstream floors (sensitive docs) and top_score see it.
  const fused = fuseRRF([lexKept, vecHits], fetchLimit).map((h) => {
    const d = knnDistance.get(h.contentId);
    return h.distance === undefined && d !== undefined ? { ...h, distance: d } : h;
  });
  return {
    hits: finalizeRead(db, params.query, fused, source, limit, params.nowMs),
    space: q.space,
  };
}

/**
 * Pure DB-side read path for `recall()`, runnable inside the read-only `worker_threads`
 * worker or directly on main-thread `db`. Performs zero LLM calls and zero `recall_log` writes.
 */
export function executeRecallRead(db: RobinDb, params: RecallReadParams): RecallReadResult {
  const limit = params.limit ?? 10;
  const mode = params.mode ?? 'hybrid';
  const source = params.source ?? 'manual';
  const kinds = params.kinds && params.kinds.length > 0 ? params.kinds : undefined;
  const fetchLimit = resolveFetchLimit(limit, source, kinds);
  const caps = getSchemaCaps(db);
  const lex = prepareLexStage(
    db,
    params.query,
    kinds,
    params.lexMatch,
    params.lexMinTermScore,
    fetchLimit,
    caps,
  );
  const q: QueryEmbedding | null =
    mode === 'lex' || !params.queryEmbedding
      ? null
      : params.space && params.queryEmbedding.space !== params.space
        ? null
        : params.queryEmbedding;
  return finishRecallRead(db, params, lex, caps, limit, fetchLimit, mode, source, kinds, q);
}

export async function recall(
  db: RobinDb,
  llm: LLMDispatcher | null,
  query: string,
  opts: RecallOptions = {},
): Promise<RecallHit[]> {
  const limit = opts.limit ?? 10;
  const mode = opts.mode ?? (llm ? 'hybrid' : 'lex');
  const source = opts.source ?? 'manual';
  const sessionId = opts.sessionId;
  const kinds = opts.kinds && opts.kinds.length > 0 ? opts.kinds : undefined;
  const fetchLimit = resolveFetchLimit(limit, source, kinds);

  // At most one embed per recall, and none when the caller already embedded (or already
  // failed to: `query: null`). Launch BEFORE synchronous FTS5 so embed network/Ollama I/O
  // overlaps with lexical search. `startCachedQueryEmbed` attaches `.catch(() => null)` so
  // synchronous errors before `await` never produce an unhandledRejection.
  const supplied: QueryEmbedding | null | undefined =
    opts.query !== undefined
      ? opts.query
      : opts.queryEmbedding !== undefined
        ? { vec: opts.queryEmbedding, space: 'gemini' }
        : undefined;
  const embedHandle =
    mode !== 'lex' && llm && supplied === undefined
      ? startCachedQueryEmbed(
          llm,
          query.slice(0, MAX_EMBED_QUERY_CHARS),
          {
            preferLocal: opts.preferLocal ?? false,
            ...(opts.offline !== undefined ? { offline: opts.offline } : {}),
            ...(opts.space ? { only: opts.space } : {}),
          },
          opts.embedCache,
        )
      : undefined;

  const caps = getSchemaCaps(db);
  const lex = prepareLexStage(
    db,
    query,
    kinds,
    opts.lexMatch,
    opts.lexMinTermScore,
    fetchLimit,
    caps,
  );

  const q: QueryEmbedding | null =
    mode === 'lex' || !llm
      ? null
      : supplied !== undefined
        ? supplied && (!opts.space || supplied.space === opts.space)
          ? supplied
          : null
        : (embedHandle?.hit ?? (embedHandle?.promise ? await embedHandle.promise : null));

  const readResult = finishRecallRead(
    db,
    {
      query,
      limit,
      mode,
      maxDistance: opts.maxDistance,
      source,
      kinds,
      lexMatch: opts.lexMatch,
      lexMaxDistance: opts.lexMaxDistance,
      lexMinTermScore: opts.lexMinTermScore,
      space: opts.space,
    },
    lex,
    caps,
    limit,
    fetchLimit,
    mode,
    source,
    kinds,
    q,
  );
  logRecall(
    db,
    query,
    readResult.hits,
    source,
    sessionId,
    opts.onLogged,
    opts.deferLog,
    readResult.space,
  );
  return readResult.hits;
}
