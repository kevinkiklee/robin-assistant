import { createHash } from 'node:crypto';
import { clockDate } from '../../lib/clock.ts';
import type { LLMDispatcher } from '../llm/dispatcher.ts';
import type { RobinDb } from './db.ts';
import { embedBodies } from './embed-content.ts';
import { type EmbedSpace, localRecallFloorsFor, type QueryEmbedding } from './query-embed.ts';

/**
 * Prompt-relevant corrections for auto-recall.
 *
 * The primer can only fit the ~5 newest of 300+ corrections under its sub-cap, and
 * 180 have no topic so apply-corrections never turns them into beliefs — so most
 * corrections (including "never pitch X again" rules) never reached a session.
 * This module embeds each correction into `correction_embeddings` (migration 040; a
 * derived cache, `corrections` stays the source of truth) and ranks them against the
 * turn-query embedding auto-recall already computed, so the 1–3 that matter for THIS
 * prompt are injected.
 */

/**
 * Cosine floor for injecting a correction. Calibrated 2026-10-03 on 60 real prompts ×
 * 316 corrections (Gemini 3072-d, the same `embed` role as recall): clearly-relevant
 * matches scored 0.70–0.82 (the best relevant pairs at
 * 0.774 and 0.817), while the best match for an unrelated prompt sat at 0.58–0.69
 * (0.583 and 0.670 at the extremes). 0.70 is the knee: it drops a few relevant 0.66–0.69
 * pairs to keep unrelated rules out. 0.70 cosine ≈ 0.775 L2 for unit vectors — stricter
 * than the 0.82 snippet floor, on purpose: a correction is injected as authoritative.
 */
export const CORRECTION_MIN_SIM = 0.7;
/**
 * The local-space twin of CORRECTION_MIN_SIM (qwen3-embedding cosines are not
 * Gemini's). Unlabeled, deliberately conservative: no relevance labels exist for
 * corrections, so the Gemini value is kept (a correction injects as authoritative;
 * strict beats noisy). Local best-match cosine per question: median 0.527, max 0.746,
 * so 0.70 passes ~8% of questions.
 */
export const LOCAL_CORRECTION_MIN_SIM =
  localRecallFloorsFor('qwen3-embedding:0.6b').correctionMinSim;
/** Keep a 2nd/3rd correction only when it is this close to the best one. */
export const CORRECTION_SIM_WINDOW = 0.05;
export const CORRECTION_INJECT_CAP = 3;
/** Per-run embed batch — one batched embed call per embedder tick. */
const EMBED_BATCH = 64;

export interface CorrectionRow {
  id: number;
  what: string;
  correction: string;
  /** null (legacy), 'local', 'agent' or 'remote'. */
  origin: string | null;
}

/** A correction the operator made themselves: legacy rows (null) and local sessions. */
export function isOperatorOrigin(origin: string | null | undefined): boolean {
  return origin == null || origin === 'local';
}

/** The text a correction is embedded as — what Robin got wrong plus the fix. */
export function correctionEmbedText(row: { what: string; correction: string }): string {
  return `${row.what.trim()}\nCorrection: ${row.correction.trim()}`;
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

function vecNorm(v: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  return Math.sqrt(sum);
}

function cosineWithNorms(
  a: ArrayLike<number>,
  normA: number,
  b: ArrayLike<number>,
  normB: number,
): number {
  if (normA === 0 || normB === 0) return 0;
  const n = Math.min(a.length, b.length);
  if (n === a.length && n === b.length) {
    let dot = 0;
    for (let i = 0; i < n; i++) dot += a[i] * b[i];
    return dot / (normA * normB);
  }
  // Length mismatch fallback: compute norms over the shared prefix only.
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

/**
 * A correction that states a standing BEHAVIOR rule ("never re-pitch X", "always
 * label every jar", "the operator does not want meetings before 10am") rather than a one-off factual
 * fix ("the meeting is on the 9th"). Behavioral rules are the ones that change every
 * future session, so the primer prefers them when its sub-cap can't fit everything.
 */
export function isBehavioralCorrection(text: string): boolean {
  return /\b(never|always|don'?t|do not|does not want|doesn'?t want|not want|stop|avoid|must not|must|re-?pitch|declined?|no longer|prefer|instead of)\b/i.test(
    text,
  );
}

export interface EmbedCorrectionsResult {
  embedded: number;
  failed: number;
  /** Corrections still missing a current embedding after this run. */
  pending: number;
}

/**
 * Embed corrections whose cached embedding is missing or stale (text changed). Bounded
 * to one batch per call; the embedder job calls it every tick, so a backlog drains
 * over a few minutes. Best-effort: an embed failure leaves rows pending for next tick.
 */
export async function embedPendingCorrections(
  db: RobinDb,
  llm: LLMDispatcher,
  opts: { limit?: number; now?: Date; space?: 'gemini' | 'local' } = {},
): Promise<EmbedCorrectionsResult> {
  const limit = opts.limit ?? EMBED_BATCH;
  const local = opts.space === 'local';
  const table = local ? 'correction_embeddings_local' : 'correction_embeddings';
  const rows = db
    .prepare(
      `SELECT c.id, c.what, c.correction, c.origin, ce.text_sha AS sha
         FROM corrections c
         LEFT JOIN ${table} ce ON ce.correction_id = c.id
        ORDER BY c.id DESC`,
    )
    .all() as Array<CorrectionRow & { sha: string | null }>;
  const stale = rows
    .map((r) => ({ ...r, text: correctionEmbedText(r) }))
    .map((r) => ({ ...r, want: sha(r.text) }))
    .filter((r) => r.sha !== r.want);
  if (stale.length === 0) return { embedded: 0, failed: 0, pending: 0 };

  const batch = stale.slice(0, limit);
  let vecs: number[][];
  try {
    vecs = await embedBodies(
      llm,
      batch.map((r) => r.text),
      local ? { role: 'embed-local' } : undefined,
    );
  } catch {
    return { embedded: 0, failed: batch.length, pending: stale.length };
  }
  const upsert = db.prepare(
    `INSERT INTO ${table} (correction_id, text_sha, embedding, embedded_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(correction_id) DO UPDATE SET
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

interface CachedCorrection extends CorrectionRow {
  vec: Float32Array;
  norm: number;
}

/**
 * In-process cache of the decoded embeddings (~300 × 12 KB). Re-read only when the
 * table's signature changes, so the per-prompt hot path is a cosine sweep, not a
 * 4 MB BLOB read.
 */
const caches: Record<EmbedSpace, WeakMap<RobinDb, { sig: string; items: CachedCorrection[] }>> = {
  gemini: new WeakMap(),
  local: new WeakMap(),
};

/** Each space's vectors live in their own table; a vector is only scored against its own. */
const CORRECTION_TABLE: Record<EmbedSpace, string> = {
  gemini: 'correction_embeddings',
  local: 'correction_embeddings_local',
};

function loadEmbedded(db: RobinDb, space: EmbedSpace = 'gemini'): CachedCorrection[] {
  const table = CORRECTION_TABLE[space];
  const s = db
    .prepare(
      `SELECT COUNT(*) AS n, MAX(embedded_at) AS at, MAX(correction_id) AS maxId,
              (SELECT COUNT(*) FROM corrections) AS total
         FROM ${table}`,
    )
    .get() as { n: number; at: string | null; maxId: number | null; total: number };
  const sig = `${s.n}|${s.at}|${s.maxId}|${s.total}`;
  const cached = caches[space].get(db);
  if (cached && cached.sig === sig) return cached.items;
  const rows = db
    .prepare(
      `SELECT c.id, c.what, c.correction, c.origin, ce.embedding
         FROM ${table} ce
         JOIN corrections c ON c.id = ce.correction_id`,
    )
    .all() as Array<CorrectionRow & { embedding: Buffer }>;
  const items = rows.map((r) => {
    const vec = blobToVec(r.embedding);
    return {
      id: r.id,
      what: r.what,
      correction: r.correction,
      origin: r.origin ?? null,
      vec,
      norm: vecNorm(vec),
    };
  });
  caches[space].set(db, { sig, items });
  return items;
}

export interface RelevantCorrection {
  id: number;
  correction: string;
  origin: string | null;
  similarity: number;
}

function isQueryEmbedding(q: ArrayLike<number> | QueryEmbedding): q is QueryEmbedding {
  return typeof q === 'object' && q !== null && 'space' in q && 'vec' in q;
}

/**
 * The corrections most relevant to the query embedding: cosine ≥ `minSim`, at most `cap`,
 * and (after the first) within `window` of the best row of the same origin group
 * (operator / non-operator) — so one strong match doesn't drag two marginal ones in
 * behind it. A `QueryEmbedding` reads its own space's table
 * (`correction_embeddings_local` for a local vector); a bare vector means Gemini.
 * Best-effort: any error → [].
 */
export function selectRelevantCorrections(
  db: RobinDb,
  q: ArrayLike<number> | QueryEmbedding,
  opts: { cap?: number; minSim?: number; window?: number } = {},
): RelevantCorrection[] {
  const isQe = isQueryEmbedding(q);
  const space: EmbedSpace = isQe ? q.space : 'gemini';
  const model: string | undefined = isQe ? q.model : undefined;
  const queryEmbedding = isQe ? q.vec : q;
  const cap = opts.cap ?? CORRECTION_INJECT_CAP;
  const minSim =
    opts.minSim ??
    (space === 'local' ? localRecallFloorsFor(model).correctionMinSim : CORRECTION_MIN_SIM);
  const window = opts.window ?? CORRECTION_SIM_WINDOW;
  try {
    const qNorm = vecNorm(queryEmbedding);
    const scored = loadEmbedded(db, space)
      .map((c) => ({
        id: c.id,
        correction: c.correction,
        origin: c.origin,
        similarity: cosineWithNorms(queryEmbedding, qNorm, c.vec, c.norm),
      }))
      .filter((c) => c.similarity >= minSim)
      .sort((a, b) => b.similarity - a.similarity);
    if (scored.length === 0) return [];
    const out: RelevantCorrection[] = [];
    const seenText = new Set<string>();
    // Each origin group gets its own window, anchored on that group's best row, so a
    // closer agent/remote row can't push an operator row out. Operator rows then take
    // the slots first (similarity order within each group), so agent/remote corrections
    // can't crowd the operator's own directives out of the cap either.
    const inWindow = (group: typeof scored) =>
      group.length === 0
        ? group
        : group.filter((c) => group[0].similarity - c.similarity <= window);
    const prioritized = [
      ...inWindow(scored.filter((c) => isOperatorOrigin(c.origin))),
      ...inWindow(scored.filter((c) => !isOperatorOrigin(c.origin))),
    ];
    for (const c of prioritized) {
      if (out.length >= cap) break;
      // Near-duplicate corrections (the same rule recorded twice) inject once.
      const key = c.correction.trim().toLowerCase().slice(0, 120);
      if (seenText.has(key)) continue;
      seenText.add(key);
      out.push(c);
    }
    return out;
  } catch {
    return [];
  }
}
