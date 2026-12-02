import { createHash } from 'node:crypto';
import { clockDate } from '../../../lib/clock.ts';
import type { LLMDispatcher } from '../../llm/dispatcher.ts';
import type { RobinDb } from '../../memory/db.ts';
import { embedBodies } from '../../memory/embed-content.ts';
import type { EmbedSpace, QueryEmbedding } from '../../memory/query-embed.ts';
import { isNoSuchTable } from '../../memory/vec-local.ts';
import { listHabits } from './habits-store.ts';
import type { Habit } from './types.ts';

/**
 * Behavioral Habit Inference (Phase 2) — the personalization wire (design §9, Goal A)
 * and the optional brief surface (design §10, Goal B).
 *
 * A habit is useless if Robin can't see it while it reasons. This module turns stored
 * habits into:
 *  1. `selectHabitInjections` — a SMALL, topically-ranked slice for the per-turn
 *     auto-recall hook, labeled even softer than memory ("inferred tendency — hint, not
 *     fact"). It ranks habit embeddings against the SAME turn-query embedding the factual
 *     recall path already computed (passed in — never re-embedded here) and returns at
 *     most `cap` hits above a relevance threshold. Its own budget; it NEVER touches the
 *     factual block's slots (design §9, the augment-not-degrade guards).
 *  2. `selectBriefHabitLine` — one optional "Behavioral note:" line from a graduated /
 *     strongly-reinforced habit for the daily brief (design §10).
 *
 * Both paths exclude SENSITIVE_DOMAINS from unprompted/loose surfacing: a sensitive
 * habit needs a much stricter topical match to inject as a hint, and is never surfaced
 * in the brief at all (design §11 guardrails).
 */

/**
 * Sensitive domains (design §11): health, finance, relationships. Mirrors the
 * PERSONAL_DOMAINS string-set idiom (domains.ts) but is a LOCAL subset — these stay
 * `soft` permanently and are gated harder than the rest:
 *  - injected as a hint only on a strongly on-topic turn (SENSITIVE_INJECT_MIN_SIM),
 *  - never surfaced unprompted in the brief.
 */
export const SENSITIVE_DOMAINS: ReadonlySet<string> = new Set([
  'health',
  'finance',
  'relationships',
]);

/**
 * Cosine relevance floors for the per-turn hint slice. Habit embeddings come from the
 * SAME `embed` role as the recall query (embed-content.embedBody → dispatcher.embed),
 * so cosine between the two is meaningful. The factual recall floor is an L2 distance of
 * 0.82 (auto-recall.AUTO_RECALL_MAX_DISTANCE); for ~unit-norm Gemini vectors that maps to
 * cosine ≈ 0.66. We sit the NORMAL hint floor just under that (0.60) — a hint is softer
 * than a fact, but still only fires when the turn is genuinely on-topic, never as ambient
 * noise. SENSITIVE is far stricter (0.78) so a health/finance/relationships tendency can
 * only leak in when the turn is unmistakably about that domain.
 */
const NORMAL_INJECT_MIN_SIM = 0.6;
const SENSITIVE_INJECT_MIN_SIM = 0.78;
/**
 * Local-space twins of NORMAL_INJECT_MIN_SIM / SENSITIVE_INJECT_MIN_SIM. Conservative
 * defaults matching Gemini until per-model calibration (strict beats noisy).
 */
const LOCAL_NORMAL_INJECT_MIN_SIM = 0.6;
const LOCAL_SENSITIVE_INJECT_MIN_SIM = 0.78;

/** Default cap on injected hints (design §9: "top 1–2"). Its own budget, never the factual one. */
const DEFAULT_INJECT_CAP = 2;
/** Per-run embed batch — one batched embed-local call per embedder tick. */
const EMBED_BATCH = 64;

/** The text a habit is embedded as in local space (mirrors Tier B's statement embed). */
export function habitEmbedText(row: { statement: string }): string {
  return row.statement.trim();
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function vecToBlob(vec: number[] | Float32Array): Buffer {
  const f = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

function blobToVec(buf: Buffer): Float32Array {
  // Copy: a Buffer slice can share an unaligned pool offset Float32Array rejects.
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

/** Cosine similarity over two equal-length vectors; 0 when either is a zero vector. */
function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export interface EmbedHabitsResult {
  embedded: number;
  failed: number;
  /** Active (`soft`/`graduated`) habits still missing a current local embedding after this run. */
  pending: number;
}

/**
 * Embed `soft` and `graduated` habits whose cached local embedding in
 * `habit_embeddings_local` is missing or stale (statement changed). Skips `retired`
 * habits. Best-effort: an embed failure leaves rows pending for next tick; missing
 * table on a pre-047 DB returns zero counts.
 */
export async function embedPendingHabitsLocal(
  db: RobinDb,
  llm: LLMDispatcher,
  opts: { limit?: number; now?: Date } = {},
): Promise<EmbedHabitsResult> {
  const limit = Math.max(0, opts.limit ?? EMBED_BATCH);
  let rows: Array<{ id: number; statement: string; sha: string | null }>;
  try {
    rows = db
      .prepare(
        `SELECT h.id, h.statement, hel.text_sha AS sha
           FROM habits h
           LEFT JOIN habit_embeddings_local hel ON hel.habit_id = h.id
          WHERE h.status IN ('soft', 'graduated')
          ORDER BY h.id DESC`,
      )
      .all() as Array<{ id: number; statement: string; sha: string | null }>;
  } catch (err) {
    if (isNoSuchTable(err)) return { embedded: 0, failed: 0, pending: 0 };
    throw err;
  }
  const stale = rows
    .map((r) => ({ ...r, text: habitEmbedText(r) }))
    .map((r) => ({ ...r, want: sha(r.text) }))
    .filter((r) => r.sha !== r.want);
  if (stale.length === 0 || limit === 0) {
    return { embedded: 0, failed: 0, pending: stale.length };
  }

  const batch = stale.slice(0, limit);
  let vecs: number[][];
  try {
    vecs = await embedBodies(
      llm,
      batch.map((r) => r.text),
      { role: 'embed-local' },
    );
  } catch {
    return { embedded: 0, failed: batch.length, pending: stale.length };
  }

  const upsert = db.prepare(
    `INSERT INTO habit_embeddings_local (habit_id, text_sha, embedding, embedded_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(habit_id) DO UPDATE SET
       text_sha = excluded.text_sha, embedding = excluded.embedding, embedded_at = excluded.embedded_at`,
  );
  const at = (opts.now ?? clockDate()).toISOString();
  let embedded = 0;
  let failed = 0;
  db.transaction(() => {
    batch.forEach((r, i) => {
      const v = vecs[i];
      if (!v || v.length === 0) {
        failed++;
        return;
      }
      upsert.run(r.id, r.want, vecToBlob(v), at);
      embedded++;
    });
  })();
  return { embedded, failed, pending: stale.length - embedded };
}

interface CachedLocalHabit {
  id: number;
  statement: string;
  domain: string;
  vec: Float32Array;
}

/**
 * In-process cache of decoded local habit vectors keyed by DB handle and invalidated
 * when the `habit_embeddings_local` or `habits` active-set signature changes.
 */
const localCache = new WeakMap<RobinDb, { sig: string; items: CachedLocalHabit[] }>();

function loadLocalHabits(db: RobinDb): CachedLocalHabit[] {
  try {
    const s = db
      .prepare(
        `SELECT COUNT(*) AS n,
                MAX(embedded_at) AS at,
                MAX(habit_id) AS maxId,
                (SELECT COUNT(*) FROM habits WHERE status IN ('soft', 'graduated')) AS active,
                (SELECT COALESCE(SUM(id), 0) FROM habits WHERE status IN ('soft', 'graduated')) AS activeIds,
                (SELECT MAX(updated_at) FROM habits) AS hAt,
                (SELECT COUNT(*) FROM habits) AS total
           FROM habit_embeddings_local`,
      )
      .get() as {
      n: number;
      at: string | null;
      maxId: number | null;
      active: number;
      activeIds: number;
      hAt: string | null;
      total: number;
    };
    const sig = `${s.n}|${s.at}|${s.maxId}|${s.active}|${s.activeIds}|${s.hAt}|${s.total}`;
    const cached = localCache.get(db);
    if (cached && cached.sig === sig) return cached.items;
    const rows = db
      .prepare(
        `SELECT h.id, h.statement, h.domain, hel.embedding
           FROM habit_embeddings_local hel
           JOIN habits h ON h.id = hel.habit_id
          WHERE h.status IN ('soft', 'graduated')`,
      )
      .all() as Array<{ id: number; statement: string; domain: string; embedding: Buffer }>;
    const items = rows.map((r) => ({
      id: r.id,
      statement: r.statement,
      domain: r.domain,
      vec: blobToVec(r.embedding),
    }));
    localCache.set(db, { sig, items });
    return items;
  } catch (err) {
    if (isNoSuchTable(err)) return [];
    throw err;
  }
}

export interface HabitInjection {
  habitId: number;
  statement: string;
  domain: string;
  similarity: number;
  /** The hedged, hint-grade line to inject — clearly NOT a fact. */
  line: string;
}

export interface SelectHabitInjectionsOpts {
  /** Max hints returned (design §9 "top 1–2"). Defaults to 2. */
  cap?: number;
  /** Normal-domain cosine floor. Defaults to NORMAL_INJECT_MIN_SIM (or local twin). */
  minSimilarity?: number;
  /** Sensitive-domain cosine floor (stricter). Defaults to SENSITIVE_INJECT_MIN_SIM (or local twin). */
  sensitiveMinSimilarity?: number;
}

function isQueryEmbedding(q: ArrayLike<number> | QueryEmbedding): q is QueryEmbedding {
  return typeof q === 'object' && q !== null && 'space' in q && 'vec' in q;
}

/**
 * Build the SOFTER-labeled hint line for one habit. The prefix is deliberately
 * un-factual so the model treats it as a tendency, never a stated truth (design §9).
 */
export function habitHintLine(statement: string): string {
  return `inferred tendency (hint, not fact): ${statement.trim()}`;
}

/**
 * Rank `soft`/`graduated` habits with a non-null embedding against the (already-computed)
 * turn-query embedding by cosine, and return the top `cap` that clear their relevance
 * floor — sensitive domains held to a much stricter floor. Returns [] when there are no
 * embedded habits or none clear the bar (so the caller injects nothing and the factual
 * block stays byte-identical).
 *
 * A `QueryEmbedding` scores against its own space (`habit_embeddings_local` for `'local'`,
 * `habits.embedding` for `'gemini'`); a bare vector means Gemini. Reuses the already-computed
 * query vector — never recomputed (the whole point of the wire is zero extra embed cost).
 */
export function selectHabitInjections(
  db: RobinDb,
  q: ArrayLike<number> | QueryEmbedding,
  opts: SelectHabitInjectionsOpts = {},
): HabitInjection[] {
  if (!q) return [];
  const space: EmbedSpace = isQueryEmbedding(q) ? q.space : 'gemini';
  const queryEmbedding = isQueryEmbedding(q) ? q.vec : q;
  if (!queryEmbedding || queryEmbedding.length === 0) return [];
  const cap = opts.cap ?? DEFAULT_INJECT_CAP;
  if (cap <= 0) return [];
  const normalFloor =
    opts.minSimilarity ?? (space === 'local' ? LOCAL_NORMAL_INJECT_MIN_SIM : NORMAL_INJECT_MIN_SIM);
  const sensitiveFloor =
    opts.sensitiveMinSimilarity ??
    (space === 'local' ? LOCAL_SENSITIVE_INJECT_MIN_SIM : SENSITIVE_INJECT_MIN_SIM);

  // Candidates: soft + graduated only (retired habits must never resurface), strictly
  // scoped to the query's own embedding space.
  const candidates: Array<{ id: number; statement: string; domain: string; vec: Float32Array }> =
    space === 'local'
      ? loadLocalHabits(db).filter((h) => h.vec.length > 0)
      : [...listHabits(db, 'soft'), ...listHabits(db, 'graduated')]
          .filter(
            (h): h is Habit & { embedding: Float32Array } =>
              h.embedding != null && h.embedding.length > 0,
          )
          .map((h) => ({ id: h.id, statement: h.statement, domain: h.domain, vec: h.embedding }));
  if (candidates.length === 0) return [];

  const scored: HabitInjection[] = [];
  for (const h of candidates) {
    const sim = cosine(queryEmbedding, h.vec);
    const floor = SENSITIVE_DOMAINS.has(h.domain) ? sensitiveFloor : normalFloor;
    if (sim < floor) continue;
    scored.push({
      habitId: h.id,
      statement: h.statement,
      domain: h.domain,
      similarity: sim,
      line: habitHintLine(h.statement),
    });
  }

  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, cap);
}

/**
 * Pick at most ONE habit for the daily brief's optional "Behavioral note:" line
 * (design §10, Goal B). Drawn from `graduated` habits (strongly-reinforced, gate-cleared),
 * with SENSITIVE_DOMAINS excluded from this unprompted surface. Highest-confidence first;
 * `listHabits` already orders newest-reinforced first, so confidence is the tiebreak that
 * picks the most-established pattern. Returns null when nothing qualifies (the brief then
 * renders no line at all — no empty section).
 */
export function selectBriefHabitLine(db: RobinDb): string | null {
  const graduated = listHabits(db, 'graduated').filter((h) => !SENSITIVE_DOMAINS.has(h.domain));
  if (graduated.length === 0) return null;
  // Most-established first: highest confidence, then most-recently reinforced (list order).
  let best = graduated[0];
  for (const h of graduated) {
    if (h.confidence > best.confidence) best = h;
  }
  return `Behavioral note: ${best.statement.trim()}`;
}
