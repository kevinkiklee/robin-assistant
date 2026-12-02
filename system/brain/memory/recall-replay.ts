import { createHash } from 'node:crypto';
import { clockNow } from '../../lib/clock.ts';
import { selectHabitInjections } from '../cognition/behavior/habit-recall.ts';
import type { LLMDispatcher } from '../llm/dispatcher.ts';
import { isHarnessPrompt, isSensitiveDoc } from './auto-recall.ts';
import {
  CORRECTION_MIN_SIM,
  correctionEmbedText,
  type RelevantCorrection,
  selectRelevantCorrections,
} from './correction-recall.ts';
import type { RobinDb } from './db.ts';
import { contentTerms } from './fts-query.ts';
import {
  embedQueryForRecall,
  type LocalRecallFloors,
  localRecallFloorsFor,
  type QueryEmbedding,
} from './query-embed.ts';
import { CURATED_RECALL_KINDS, MAX_EMBED_QUERY_CHARS, type RecallHit, recall } from './recall.ts';

/**
 * Offline recall-replay harness (value-loops plan 2, T3): replay real captured
 * prompts through vec recall with a WIDE distance floor, judge each candidate
 * hit ONCE with the classify role, then sweep candidate thresholds as free math
 * over the judged pairs. Feeds the Wave C decision on AUTO_RECALL_MAX_DISTANCE
 * with evidence instead of the 2026-05-31 hand calibration.
 */

export interface ReplayPromptSample {
  eventId: number;
  ts: string;
  prompt: string;
}

/** Minimum prompt length worth replaying — shorter turns are acks/noise. */
const MIN_PROMPT_CHARS = 40;

/** Wide candidate floor for the replay recall pass; thresholds are swept below it. */
const REPLAY_CANDIDATE_MAX_DISTANCE = 0.95;
/** Candidate pool size per prompt for the replay recall pass. */
const REPLAY_CANDIDATE_LIMIT = 50;

/** Candidate thresholds swept by runReplay: 0.72, 0.74, … 0.94. */
export const REPLAY_THRESHOLDS: number[] = Array.from({ length: 12 }, (_, i) =>
  Number((0.72 + i * 0.02).toFixed(2)),
);

/** Same idiom as recall's queryHash — base64-truncated so repeat prompts collide intentionally. */
function promptHash(prompt: string): string {
  return Buffer.from(prompt).toString('base64').slice(0, 64);
}

/**
 * Split a `session.captured` body (capture.ts renders `[USER]\n…` / `[ASSISTANT]\n…`
 * blocks joined by blank lines) into its user-side turn texts. Returns null when the
 * body has no `[USER]` marker at all — i.e. turns are not separable (v2-imported
 * `conversation.claude-code` bodies are raw text).
 */
function extractUserTurns(body: string): string[] | null {
  if (!/^\[USER\]$/m.test(body)) return null;
  const turns: string[] = [];
  let current: string[] | null = null;
  for (const line of body.split('\n')) {
    if (/^\[(?:USER|ASSISTANT|TOOL)\]$/.test(line)) {
      if (current) turns.push(current.join('\n').trim());
      current = line === '[USER]' ? [] : null;
      continue;
    }
    if (current) current.push(line);
  }
  if (current) turns.push(current.join('\n').trim());
  return turns.filter((t) => t.length > 0);
}

/**
 * Recent user-side prompt texts from captured Claude Code conversations
 * (`session.captured` from capture.ts, plus v2-imported `conversation.claude-code`).
 * User turns are extracted from the rendered `[USER]` blocks; when turns are not
 * separable the leading 2000 chars of the body stand in — recall truncates its embed
 * input identically. Newest first, ≥40 chars, deduped by query hash.
 */
export function samplePrompts(
  db: RobinDb,
  opts: { limit?: number; sinceDays?: number; filter?: (prompt: string) => boolean } = {},
): ReplayPromptSample[] {
  const limit = opts.limit ?? 25;
  const sinceDays = opts.sinceDays ?? 30;
  if (limit <= 0) return [];
  const cutoff = new Date(clockNow() - sinceDays * 86_400_000).toISOString();
  const rows = db
    .prepare(
      `SELECT events.id AS eventId, events.ts AS ts, events_content.body AS body
         FROM events
         JOIN events_content ON events_content.id = events.content_ref
        WHERE events.kind IN ('session.captured', 'conversation.claude-code')
          AND events.ts >= ?
        ORDER BY events.ts DESC, events.id DESC`,
    )
    .all(cutoff) as Array<{ eventId: number; ts: string; body: string }>;

  const samples: ReplayPromptSample[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const candidates = extractUserTurns(row.body) ?? [row.body.slice(0, MAX_EMBED_QUERY_CHARS)];
    for (const candidate of candidates) {
      const prompt = candidate.slice(0, MAX_EMBED_QUERY_CHARS).trim();
      if (prompt.length < MIN_PROMPT_CHARS) continue;
      if (opts.filter && !opts.filter(prompt)) continue;
      const hash = promptHash(prompt);
      if (seen.has(hash)) continue;
      seen.add(hash);
      samples.push({ eventId: row.eventId, ts: row.ts, prompt });
      if (samples.length >= limit) return samples;
    }
  }
  return samples;
}

/** True for non-command, non-harness prompts carrying at least 3 content terms. */
export function isEligibleReplayPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  return !trimmed.startsWith('/') && !isHarnessPrompt(trimmed) && contentTerms(trimmed).length >= 3;
}

export interface JudgedHit {
  contentId: number;
  distance: number;
  kind?: string;
  relevant: boolean;
}

const JUDGE_SYSTEM = `You judge memory retrieval quality for a personal assistant. Given a user's prompt and numbered memory excerpts that were retrieved for it, decide which excerpts are actually relevant — i.e. would materially help answer or contextualize THIS prompt. Topical adjacency alone is not relevance. Respond with strict JSON only: {"relevant":[<numbers>]} — an empty array when none apply. No prose.`;

/** Chars of each hit body shown to the judge. */
const JUDGE_EXCERPT_CHARS = 500;

/** Defensive parse of the judge's output → set of relevant excerpt numbers. Malformed → empty. */
function parseRelevantNumbers(text: string): Set<number> {
  try {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return new Set();
    const parsed = JSON.parse(match[0]) as { relevant?: unknown };
    if (!Array.isArray(parsed.relevant)) return new Set();
    return new Set(
      parsed.relevant.filter((n): n is number => typeof n === 'number' && Number.isInteger(n)),
    );
  } catch {
    return new Set();
  }
}

/**
 * ONE classify call per prompt: numbered hit excerpts in, per-number booleans out
 * (strict JSON `{"relevant":[1,3]}`). Never throws — a malformed judgement or a
 * dispatcher failure degrades to all-false for that prompt.
 */
export async function judgeHits(
  llm: LLMDispatcher,
  prompt: string,
  hits: Array<{ contentId: number; distance: number; kind?: string; body: string }>,
  opts: { onError?: (err: unknown) => void } = {},
): Promise<JudgedHit[]> {
  if (hits.length === 0) return [];
  const numbered = hits
    .map(
      (h, i) => `${i + 1}. ${h.kind ? `[${h.kind}] ` : ''}${h.body.slice(0, JUDGE_EXCERPT_CHARS)}`,
    )
    .join('\n\n');
  let relevant = new Set<number>();
  try {
    const res = await llm.invoke('classify', {
      systemPrompt: JUDGE_SYSTEM,
      messages: [
        {
          role: 'user',
          content: `User prompt:\n${prompt}\n\nRetrieved excerpts:\n${numbered}\n\nReturn strict JSON: {"relevant":[<numbers of relevant excerpts>]}`,
        },
      ],
      temperature: 0,
      maxTokens: 400,
    });
    relevant = parseRelevantNumbers(res.text);
  } catch (err) {
    // Degrade to all-false for THIS prompt, but surface the failure to the caller —
    // a wholesale-failing judge (e.g. an unassigned dispatcher role, 2026-08-10)
    // otherwise produces a plausible-looking all-zero sweep with no LLM call ever made.
    if (opts.onError) {
      try {
        opts.onError(err);
      } catch {
        // observer bugs never affect judging
      }
    }
    relevant = new Set();
  }
  return hits.map((h, i) => ({
    contentId: h.contentId,
    distance: h.distance,
    kind: h.kind,
    relevant: relevant.has(i + 1),
  }));
}

export interface ThresholdRow {
  maxDistance: number;
  kept: number;
  keptRelevant: number;
  precision: number;
  recallOfRelevant: number;
}

/**
 * PURE: sweep candidate distance floors over already-judged (prompt, hit) pairs.
 * The relevant-set denominator is ALL judged-relevant pairs (what the wide candidate
 * pass surfaced), so recallOfRelevant reads "of the relevant material available,
 * how much survives this floor". Zero-keep / zero-relevant denominators yield 0.
 */
export function sweepThresholds(
  judged: Array<{ prompt: string; hits: JudgedHit[] }>,
  thresholds: number[],
): ThresholdRow[] {
  const all = judged.flatMap((j) => j.hits);
  const totalRelevant = all.filter((h) => h.relevant).length;
  return thresholds.map((maxDistance) => {
    const kept = all.filter((h) => h.distance <= maxDistance);
    const keptRelevant = kept.filter((h) => h.relevant).length;
    return {
      maxDistance,
      kept: kept.length,
      keptRelevant,
      precision: kept.length > 0 ? keptRelevant / kept.length : 0,
      recallOfRelevant: totalRelevant > 0 ? keptRelevant / totalRelevant : 0,
    };
  });
}

export interface ReplayReport {
  samples: number;
  judgedPairs: number;
  /** Prompts whose judge call threw (degraded to all-false). samples-many = the sweep is garbage. */
  judgeFailures: number;
  sweep: ThresholdRow[];
}

/**
 * Full replay: sample prompts → wide vec recall per prompt (distance recovered as
 * `1 - score`, since vec hits score `1 - distance`) → judge each prompt's candidate
 * set ONCE → sweep REPLAY_THRESHOLDS as free math. Note: recall() logs each replay
 * query to recall_log tagged source='manual' — accepted noise, documented in the plan.
 */
export async function runReplay(
  db: RobinDb,
  llm: LLMDispatcher,
  opts: { promptLimit?: number } = {},
): Promise<ReplayReport> {
  const samples = samplePrompts(db, { limit: opts.promptLimit ?? 25 });
  const judged: Array<{ prompt: string; hits: JudgedHit[] }> = [];
  let judgeFailures = 0;
  for (const sample of samples) {
    const hits = await recall(db, llm, sample.prompt, {
      mode: 'vec',
      limit: REPLAY_CANDIDATE_LIMIT,
      maxDistance: REPLAY_CANDIDATE_MAX_DISTANCE,
      source: 'manual',
      // The sweep calibrates the GEMINI floors: a Gemini failure must not quietly feed
      // local-space distances into it (no Gemini→local fallback).
      space: 'gemini',
    });
    const candidates = hits.map((h) => ({
      contentId: h.contentId,
      distance: 1 - h.score,
      kind: h.kind,
      body: h.body,
    }));
    const judgedHits = await judgeHits(llm, sample.prompt, candidates, {
      onError: () => {
        judgeFailures += 1;
      },
    });
    judged.push({ prompt: sample.prompt, hits: judgedHits });
  }
  return {
    samples: samples.length,
    judgedPairs: judged.reduce((n, j) => n + j.hits.length, 0),
    judgeFailures,
    sweep: sweepThresholds(judged, REPLAY_THRESHOLDS),
  };
}

// ─── Two-Pool Head-to-Head Parity Gate ────────────────────────────────────────

const DEFAULT_GENERAL_LIMIT = 30;
const DEFAULT_CORRECTION_LIMIT = 20;
const DEFAULT_GENERAL_SINCE_DAYS = 30;
const DEFAULT_CORRECTION_SCAN_SINCE_DAYS = 90;

// Mirrors auto-recall.ts production constants (kept local so auto-recall stays untouched).
const AUTO_SNIPPET_RECALL_LIMIT = 50;
const AUTO_SNIPPET_KEEP = 4;
const GEMINI_AUTO_MAX_DISTANCE = 0.82;
const GEMINI_AUTO_LEX_MAX_DISTANCE = 0.86;
const AUTO_LEX_MIN_TERM_SCORE = 4.5;
const GEMINI_SENSITIVE_MAX_DISTANCE = 0.8;
const MANUAL_RECALL_LIMIT = 10;
const HABIT_INJECT_CAP = 2;

const LOCAL_WIDE_CURATED_LIMIT = 15;
const LOCAL_WIDE_CURATED_MAX_DISTANCE = 1.25;
const LOCAL_AUTO_DISTANCE_THRESHOLDS = [
  0.8, 0.84, 0.88, 0.92, 0.96, 1.0, 1.01, 1.04, 1.08, 1.12, 1.16, 1.2,
];

/** Candidate local correction cosine thresholds swept by runHeadToHeadReplay (0.46..0.80). */
export const CORRECTION_SWEEP_THRESHOLDS: number[] = Array.from({ length: 18 }, (_, i) =>
  Number((0.46 + i * 0.02).toFixed(2)),
);

const MAX_AUTO_HIT4_DROP = 0.02;
const MAX_AUTO_MRR_DROP = 0.03;
const MAX_MANUAL_HIT10_DROP = 0.02;
const MIN_CORRECTION_RECALL = 0.9;
const MIN_LOCAL_CALIBRATION_RELEVANT = 5;
const EPSILON = 1e-9;

export interface SpaceAutoMetrics {
  hitAt4: number;
  mrr: number;
  evaluatedPrompts: number;
  avgHits: number;
}

export interface SpaceManualMetrics {
  hitAt10: number;
  mrr: number;
  evaluatedPrompts: number;
  avgHits: number;
}

export interface CorrectionPromptStats {
  floor: number;
  firePrompts: number;
  fireRate: number;
  fpPrompts: number;
  fpPromptRate: number;
}

export interface CorrectionSweepRow {
  minSim: number;
  recall: number;
  promptRecall: number;
  matchedItems: number;
  totalGeminiItems: number;
  matchedPrompts: number;
  generalFireRate: number;
  generalFpPromptRate: number;
  generalFpPrompts: number;
}

export interface HabitMatchSummary {
  prompt: string;
  gemini: Array<{ habitId: number; statement: string; domain: string; similarity: number }>;
  local: Array<{ habitId: number; statement: string; domain: string; similarity: number }>;
}

export interface HeadToHeadReport {
  gatePassed: boolean;
  autoPassed: boolean;
  manualPassed: boolean;
  correctionsPassed: boolean;
  recommendedFloors: LocalRecallFloors;
  localModel: string | null;
  general: {
    samples: number;
    judgedPairs: number;
    auto: {
      gemini: SpaceAutoMetrics;
      local: SpaceAutoMetrics;
      hitAt4Delta: number;
      mrrDelta: number;
    };
    manual: {
      gemini: SpaceManualMetrics;
      local: SpaceManualMetrics;
      hitAt10Delta: number;
    };
    corrections: {
      gemini: CorrectionPromptStats;
      localAtBaseline: CorrectionPromptStats;
      localAtRecommended: CorrectionPromptStats;
    };
    /** Informational only — never gates `gatePassed`. */
    habits: {
      geminiMatchedPrompts: number;
      localMatchedPrompts: number;
      overlapPrompts: number;
      matches: HabitMatchSummary[];
    };
  };
  correctionPool: {
    samples: number;
    totalGeminiItems: number;
    baselineFloor: number;
    recommendedFloor: number;
    recallAtRecommended: number;
    sweep: CorrectionSweepRow[];
  };
  localAutoDistanceSweep: ThresholdRow[];
  attemptedJudges: number;
  judgeFailures: number;
  attemptedCorrectionJudges: number;
  correctionJudgeFailures: number;
}

export interface HeadToHeadReplayOptions {
  generalLimit?: number;
  correctionLimit?: number;
  sinceDays?: number;
  localFloors?: Partial<LocalRecallFloors>;
  correctionThresholds?: number[];
}

function seedFromText(text: string): number {
  const digest = createHash('sha256').update(text).digest();
  return digest.readUInt32LE(0) || 1;
}

function nextRand(state: { s: number }): number {
  state.s = (state.s + 0x6d2b79f5) | 0;
  let t = Math.imul(state.s ^ (state.s >>> 15), 1 | state.s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/**
 * Deterministic Fisher-Yates shuffle seeded by `seedText` so candidate order is
 * reproducible yet blind to whichever space surfaced an item.
 */
export function shuffleDeterministic<T>(items: readonly T[], seedText: string): T[] {
  const out = [...items];
  const state = { s: seedFromText(seedText) };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand(state) * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

function safeEmbedModel(llm: LLMDispatcher, role: 'embed' | 'embed-local'): string | undefined {
  try {
    return typeof llm.getProvider === 'function' ? llm.getProvider(role).embedModelId : undefined;
  } catch {
    return undefined;
  }
}

/** Mirror auto-recall.ts post-filtering (curated allowlist, sensitive distance floor, docPath/contentId dedupe). */
function selectAutoHits(hits: RecallHit[], sensitiveMaxDistance: number): RecallHit[] {
  const kept: RecallHit[] = [];
  const keptDocPaths = new Set<string>();
  const seenIds = new Set<number>();
  for (const hit of hits) {
    if (kept.length >= AUTO_SNIPPET_KEEP) break;
    if (!hit.kind || !CURATED_RECALL_KINDS.has(hit.kind)) continue;
    const isDocKind = hit.kind === 'knowledge.doc' || hit.kind === 'knowledge.doc.section';
    if (
      isDocKind &&
      isSensitiveDoc(hit.body) &&
      !(hit.distance !== undefined && hit.distance <= sensitiveMaxDistance)
    ) {
      continue;
    }
    if (isDocKind && hit.docPath && keptDocPaths.has(hit.docPath)) continue;
    if (seenIds.has(hit.contentId)) continue;
    seenIds.add(hit.contentId);
    if (isDocKind && hit.docPath) keptDocPaths.add(hit.docPath);
    kept.push(hit);
  }
  return kept;
}

function hasGeminiCorrectionEmbeddings(db: RobinDb): boolean {
  try {
    return db.prepare(`SELECT 1 FROM correction_embeddings LIMIT 1`).get() !== undefined;
  } catch {
    return false;
  }
}

function loadCorrectionBodies(db: RobinDb, ids: readonly number[]): Map<number, string> {
  const out = new Map<number, string>();
  if (ids.length === 0) return out;
  try {
    const ph = ids.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT id, what, correction FROM corrections WHERE id IN (${ph})`)
      .all(...ids) as Array<{ id: number; what: string; correction: string }>;
    for (const r of rows) {
      out.set(r.id, r.what.trim() ? correctionEmbedText(r) : r.correction.trim());
    }
  } catch {
    // Best-effort — falls back to correction text on RelevantCorrection.
  }
  return out;
}

function scoreRankMetrics(
  geminiRuns: RecallHit[][],
  localRuns: RecallHit[][],
  relevantMaps: Array<Map<number, boolean>>,
  k: number,
): {
  gemini: { hitAtK: number; mrr: number; evaluatedPrompts: number; avgHits: number };
  local: { hitAtK: number; mrr: number; evaluatedPrompts: number; avgHits: number };
} {
  const totalPrompts = relevantMaps.length;
  let evaluatedPrompts = 0;
  let gemHitSum = 0;
  let gemMrrSum = 0;
  let locHitSum = 0;
  let locMrrSum = 0;
  let gemTotalHits = 0;
  let locTotalHits = 0;

  for (let i = 0; i < totalPrompts; i++) {
    const gem = geminiRuns[i].slice(0, k);
    const loc = localRuns[i].slice(0, k);
    gemTotalHits += gem.length;
    locTotalHits += loc.length;
    const relMap = relevantMaps[i];
    const hasRelevant =
      gem.some((h) => relMap.get(h.contentId) === true) ||
      loc.some((h) => relMap.get(h.contentId) === true);
    if (!hasRelevant) continue;
    evaluatedPrompts += 1;

    const gemIdx = gem.findIndex((h) => relMap.get(h.contentId) === true);
    if (gemIdx >= 0) {
      gemHitSum += 1;
      gemMrrSum += 1 / (gemIdx + 1);
    }
    const locIdx = loc.findIndex((h) => relMap.get(h.contentId) === true);
    if (locIdx >= 0) {
      locHitSum += 1;
      locMrrSum += 1 / (locIdx + 1);
    }
  }

  return {
    gemini: {
      hitAtK: evaluatedPrompts > 0 ? gemHitSum / evaluatedPrompts : 0,
      mrr: evaluatedPrompts > 0 ? gemMrrSum / evaluatedPrompts : 0,
      evaluatedPrompts,
      avgHits: totalPrompts > 0 ? gemTotalHits / totalPrompts : 0,
    },
    local: {
      hitAtK: evaluatedPrompts > 0 ? locHitSum / evaluatedPrompts : 0,
      mrr: evaluatedPrompts > 0 ? locMrrSum / evaluatedPrompts : 0,
      evaluatedPrompts,
      avgHits: totalPrompts > 0 ? locTotalHits / totalPrompts : 0,
    },
  };
}

function summarizeCorrectionStats(
  floor: number,
  perPromptFired: RelevantCorrection[][],
  relevantMaps: Array<Map<number, boolean>>,
): CorrectionPromptStats {
  const n = perPromptFired.length;
  let firePrompts = 0;
  let fpPrompts = 0;
  for (let i = 0; i < n; i++) {
    const fired = perPromptFired[i];
    if (fired.length === 0) continue;
    firePrompts += 1;
    if (fired.some((c) => relevantMaps[i].get(c.id) !== true)) {
      fpPrompts += 1;
    }
  }
  return {
    floor,
    firePrompts,
    fireRate: n > 0 ? firePrompts / n : 0,
    fpPrompts,
    fpPromptRate: n > 0 ? fpPrompts / n : 0,
  };
}

function selectRecommendedAutoFloors(
  sweep: ThresholdRow[],
  totalWideRelevant: number,
  baseFloors: LocalRecallFloors,
): Pick<LocalRecallFloors, 'maxDistance' | 'lexMaxDistance' | 'sensitiveMaxDistance'> {
  if (totalWideRelevant < MIN_LOCAL_CALIBRATION_RELEVANT) {
    return {
      maxDistance: baseFloors.maxDistance,
      lexMaxDistance: baseFloors.lexMaxDistance,
      sensitiveMaxDistance: baseFloors.sensitiveMaxDistance,
    };
  }
  const passing = sweep.filter((r) => r.recallOfRelevant >= MIN_CORRECTION_RECALL - EPSILON);
  const chosen =
    passing[0] ??
    [...sweep].sort(
      (a, b) => b.recallOfRelevant - a.recallOfRelevant || b.precision - a.precision,
    )[0];
  if (!chosen) {
    return {
      maxDistance: baseFloors.maxDistance,
      lexMaxDistance: baseFloors.lexMaxDistance,
      sensitiveMaxDistance: baseFloors.sensitiveMaxDistance,
    };
  }
  const maxDistance = chosen.maxDistance;
  return {
    maxDistance,
    lexMaxDistance: Number((maxDistance + 0.03).toFixed(2)),
    sensitiveMaxDistance: Number(
      (maxDistance * (GEMINI_SENSITIVE_MAX_DISTANCE / GEMINI_AUTO_MAX_DISTANCE)).toFixed(2),
    ),
  };
}

function buildCorrectionThresholdGrid(
  baselineFloor: number,
  customThresholds?: number[],
): number[] {
  const raw = customThresholds ?? CORRECTION_SWEEP_THRESHOLDS;
  const set = new Set<number>(raw.map((t) => Number(t.toFixed(4))));
  set.add(Number(baselineFloor.toFixed(4)));
  return [...set].sort((a, b) => a - b);
}

interface EmbeddedGeneralSample {
  sample: ReplayPromptSample;
  geminiQuery: QueryEmbedding | null;
  localQuery: QueryEmbedding | null;
  geminiCorrs: RelevantCorrection[];
}

interface CorrectionPoolSample {
  sample: ReplayPromptSample;
  geminiQuery: QueryEmbedding;
  localQuery: QueryEmbedding | null;
  geminiCorrs: RelevantCorrection[];
}

async function collectComparisonPools(
  db: RobinDb,
  llm: LLMDispatcher,
  opts: {
    generalLimit: number;
    correctionLimit: number;
    generalSinceDays: number;
    correctionSinceDays: number;
  },
): Promise<{
  generalEmbedded: EmbeddedGeneralSample[];
  correctionPool: CorrectionPoolSample[];
  detectedLocalModel: string | null;
}> {
  const generalSamples = samplePrompts(db, {
    limit: opts.generalLimit,
    sinceDays: opts.generalSinceDays,
    filter: isEligibleReplayPrompt,
  });

  // Pre-embed general pool prompts once per space so auto, manual, wide-vec, corrections,
  // and habits share the exact turn vector with zero duplicate embed calls.
  let detectedLocalModel = safeEmbedModel(llm, 'embed-local') ?? null;
  const generalEmbedded: EmbeddedGeneralSample[] = [];
  for (const sample of generalSamples) {
    const embedText = sample.prompt.slice(0, MAX_EMBED_QUERY_CHARS);
    const [geminiQuery, localQuery] = await Promise.all([
      embedQueryForRecall(llm, embedText, { preferLocal: false, only: 'gemini' }),
      embedQueryForRecall(llm, embedText, { preferLocal: true, only: 'local' }),
    ]);
    if (!detectedLocalModel && localQuery?.model) detectedLocalModel = localQuery.model;
    const geminiCorrs = geminiQuery ? selectRelevantCorrections(db, geminiQuery) : [];
    generalEmbedded.push({ sample, geminiQuery, localQuery, geminiCorrs });
  }

  const correctionPool: CorrectionPoolSample[] = [];
  const seenHashes = new Set<string>();
  for (const item of generalEmbedded) {
    seenHashes.add(promptHash(item.sample.prompt));
    if (
      item.geminiQuery &&
      item.geminiCorrs.length > 0 &&
      correctionPool.length < opts.correctionLimit
    ) {
      correctionPool.push({
        sample: item.sample,
        geminiQuery: item.geminiQuery,
        localQuery: item.localQuery,
        geminiCorrs: item.geminiCorrs,
      });
    }
  }

  if (correctionPool.length < opts.correctionLimit && hasGeminiCorrectionEmbeddings(db)) {
    const scanLimit = Math.max(opts.generalLimit + opts.correctionLimit * 20, 400);
    const extraCandidates = samplePrompts(db, {
      limit: scanLimit,
      sinceDays: opts.correctionSinceDays,
      filter: isEligibleReplayPrompt,
    });
    for (const candidate of extraCandidates) {
      if (correctionPool.length >= opts.correctionLimit) break;
      const hash = promptHash(candidate.prompt);
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);

      const embedText = candidate.prompt.slice(0, MAX_EMBED_QUERY_CHARS);
      const geminiQuery = await embedQueryForRecall(llm, embedText, {
        preferLocal: false,
        only: 'gemini',
      });
      if (!geminiQuery) continue;
      const geminiCorrs = selectRelevantCorrections(db, geminiQuery);
      if (geminiCorrs.length === 0) continue;

      const localQuery = await embedQueryForRecall(llm, embedText, {
        preferLocal: true,
        only: 'local',
      });
      if (!detectedLocalModel && localQuery?.model) detectedLocalModel = localQuery.model;
      correctionPool.push({ sample: candidate, geminiQuery, localQuery, geminiCorrs });
    }
  }

  return { generalEmbedded, correctionPool, detectedLocalModel };
}

async function evaluateGeneralPrompt(
  db: RobinDb,
  llm: LLMDispatcher,
  item: EmbeddedGeneralSample,
  baseFloors: LocalRecallFloors,
  correctionGrid: number[],
): Promise<{
  gemAuto: RecallHit[];
  locAuto: RecallHit[];
  gemManual: RecallHit[];
  locManual: RecallHit[];
  relMap: Map<number, boolean>;
  judgedPairs: number;
  judgeAttempted: boolean;
  judgeFailed: boolean;
  wideHits: JudgedHit[];
  localCorrsByFloor: Map<number, RelevantCorrection[]>;
  corrRelMap: Map<number, boolean>;
  correctionJudgeAttempted: boolean;
  correctionJudgeFailed: boolean;
  gemHabitCount: number;
  locHabitCount: number;
  habitOverlap: boolean;
  habitSummary: HabitMatchSummary | null;
}> {
  const prompt = item.sample.prompt;
  const [gemAutoRaw, locAutoRaw, gemManual, locManual, locWideCurated] = await Promise.all([
    recall(db, llm, prompt, {
      limit: AUTO_SNIPPET_RECALL_LIMIT,
      mode: 'hybrid',
      maxDistance: GEMINI_AUTO_MAX_DISTANCE,
      kinds: [...CURATED_RECALL_KINDS],
      lexMatch: 'any',
      lexMaxDistance: GEMINI_AUTO_LEX_MAX_DISTANCE,
      lexMinTermScore: AUTO_LEX_MIN_TERM_SCORE,
      source: 'auto',
      space: 'gemini',
      query: item.geminiQuery,
      deferLog: () => {},
    }),
    recall(db, llm, prompt, {
      limit: AUTO_SNIPPET_RECALL_LIMIT,
      mode: 'hybrid',
      maxDistance: baseFloors.maxDistance,
      kinds: [...CURATED_RECALL_KINDS],
      lexMatch: 'any',
      lexMaxDistance: baseFloors.lexMaxDistance,
      lexMinTermScore: AUTO_LEX_MIN_TERM_SCORE,
      source: 'auto',
      space: 'local',
      query: item.localQuery,
      deferLog: () => {},
    }),
    recall(db, llm, prompt, {
      limit: MANUAL_RECALL_LIMIT,
      mode: 'hybrid',
      source: 'manual',
      space: 'gemini',
      query: item.geminiQuery,
      deferLog: () => {},
    }),
    recall(db, llm, prompt, {
      limit: MANUAL_RECALL_LIMIT,
      mode: 'hybrid',
      source: 'manual',
      space: 'local',
      query: item.localQuery,
      deferLog: () => {},
    }),
    item.localQuery
      ? recall(db, llm, prompt, {
          limit: LOCAL_WIDE_CURATED_LIMIT,
          mode: 'vec',
          maxDistance: LOCAL_WIDE_CURATED_MAX_DISTANCE,
          kinds: [...CURATED_RECALL_KINDS],
          source: 'auto',
          space: 'local',
          query: item.localQuery,
          deferLog: () => {},
        })
      : Promise.resolve([] as RecallHit[]),
  ]);

  const gemAuto = selectAutoHits(gemAutoRaw, GEMINI_SENSITIVE_MAX_DISTANCE);
  const locAuto = selectAutoHits(locAutoRaw, baseFloors.sensitiveMaxDistance);

  // Union all hits by contentId, sort ascending, then shuffle deterministically (blind to space).
  const byId = new Map<
    number,
    { contentId: number; distance: number; kind?: string; body: string }
  >();
  for (const list of [gemAuto, locAuto, gemManual, locManual, locWideCurated]) {
    for (const h of list) {
      if (!byId.has(h.contentId)) {
        byId.set(h.contentId, {
          contentId: h.contentId,
          distance: h.distance ?? 1 - h.score,
          kind: h.kind,
          body: h.body,
        });
      }
    }
  }
  const sortedUnion = [...byId.values()].sort((a, b) => a.contentId - b.contentId);
  const shuffledUnion = shuffleDeterministic(sortedUnion, prompt);
  const judgeAttempted = shuffledUnion.length > 0;
  let judgeFailed = false;
  const judgedUnion = await judgeHits(llm, prompt, shuffledUnion, {
    onError: () => {
      judgeFailed = true;
    },
  });
  const relMap = new Map(judgedUnion.map((j) => [j.contentId, j.relevant]));
  const wideHits: JudgedHit[] = locWideCurated.map((h) => ({
    contentId: h.contentId,
    distance: h.distance ?? 1 - h.score,
    kind: h.kind,
    relevant: relMap.get(h.contentId) === true,
  }));

  // Corrections: sweep local floors on this prompt and judge the space-blind union of fired items.
  const localCorrsByFloor = new Map<number, RelevantCorrection[]>();
  const corrUnion = new Map<number, RelevantCorrection>();
  for (const c of item.geminiCorrs) corrUnion.set(c.id, c);
  for (const t of correctionGrid) {
    const fired = item.localQuery
      ? selectRelevantCorrections(db, item.localQuery, { minSim: t })
      : [];
    localCorrsByFloor.set(t, fired);
    for (const c of fired) {
      if (!corrUnion.has(c.id)) corrUnion.set(c.id, c);
    }
  }
  let corrRelMap = new Map<number, boolean>();
  const correctionJudgeAttempted = corrUnion.size > 0;
  let correctionJudgeFailed = false;
  if (correctionJudgeAttempted) {
    const bodies = loadCorrectionBodies(db, [...corrUnion.keys()]);
    const candidates = [...corrUnion.values()]
      .sort((a, b) => a.id - b.id)
      .map((c) => ({
        contentId: c.id,
        distance: 1 - c.similarity,
        kind: 'correction',
        body: bodies.get(c.id) ?? c.correction,
      }));
    const shuffledCorrs = shuffleDeterministic(candidates, `${prompt}\0corrections`);
    const judgedCorrs = await judgeHits(llm, prompt, shuffledCorrs, {
      onError: () => {
        correctionJudgeFailed = true;
      },
    });
    corrRelMap = new Map(judgedCorrs.map((j) => [j.contentId, j.relevant]));
  }

  // Habits: informational only — never gates `gatePassed`.
  const gemHabits = item.geminiQuery
    ? selectHabitInjections(db, item.geminiQuery, { cap: HABIT_INJECT_CAP })
    : [];
  const locHabits = item.localQuery
    ? selectHabitInjections(db, item.localQuery, {
        cap: HABIT_INJECT_CAP,
        minSimilarity: baseFloors.habitMinSim,
        sensitiveMinSimilarity: baseFloors.habitSensitiveMinSim,
      })
    : [];
  const habitOverlap =
    gemHabits.length > 0 &&
    locHabits.some((lh) => gemHabits.some((gh) => gh.habitId === lh.habitId));
  const habitSummary: HabitMatchSummary | null =
    gemHabits.length > 0 || locHabits.length > 0
      ? {
          prompt,
          gemini: gemHabits.map((h) => ({
            habitId: h.habitId,
            statement: h.statement,
            domain: h.domain,
            similarity: Number(h.similarity.toFixed(4)),
          })),
          local: locHabits.map((h) => ({
            habitId: h.habitId,
            statement: h.statement,
            domain: h.domain,
            similarity: Number(h.similarity.toFixed(4)),
          })),
        }
      : null;

  return {
    gemAuto,
    locAuto,
    gemManual: gemManual.slice(0, MANUAL_RECALL_LIMIT),
    locManual: locManual.slice(0, MANUAL_RECALL_LIMIT),
    relMap,
    judgedPairs: judgedUnion.length,
    judgeAttempted,
    judgeFailed,
    wideHits,
    localCorrsByFloor,
    corrRelMap,
    correctionJudgeAttempted,
    correctionJudgeFailed,
    gemHabitCount: gemHabits.length,
    locHabitCount: locHabits.length,
    habitOverlap,
    habitSummary,
  };
}

function evaluateCorrectionSweep(
  db: RobinDb,
  correctionPool: CorrectionPoolSample[],
  generalLocalCorrsByFloor: Map<number, RelevantCorrection[][]>,
  generalCorrRelevantMaps: Array<Map<number, boolean>>,
  correctionGrid: number[],
  geminiFpPromptRate: number,
  generalCount: number,
  baselineFloor: number,
): {
  totalGeminiItems: number;
  sweep: CorrectionSweepRow[];
  recommendedFloor: number;
  recallAtRecommended: number;
  correctionsPassed: boolean;
} {
  const totalGeminiItems = correctionPool.reduce((sum, p) => sum + p.geminiCorrs.length, 0);
  const emptyGeneral = Array.from({ length: generalCount }, () => [] as RelevantCorrection[]);
  const sweep: CorrectionSweepRow[] = correctionGrid.map((minSim) => {
    let matchedItems = 0;
    let matchedPrompts = 0;
    for (const item of correctionPool) {
      const targetIds = new Set(item.geminiCorrs.map((c) => c.id));
      const localCorrs = item.localQuery
        ? selectRelevantCorrections(db, item.localQuery, { minSim })
        : [];
      const hits = localCorrs.filter((c) => targetIds.has(c.id)).length;
      if (hits > 0) matchedPrompts += 1;
      matchedItems += hits;
    }
    const genStats = summarizeCorrectionStats(
      minSim,
      generalLocalCorrsByFloor.get(minSim) ?? emptyGeneral,
      generalCorrRelevantMaps,
    );
    return {
      minSim,
      recall: totalGeminiItems > 0 ? matchedItems / totalGeminiItems : 0,
      promptRecall: correctionPool.length > 0 ? matchedPrompts / correctionPool.length : 0,
      matchedItems,
      totalGeminiItems,
      matchedPrompts,
      generalFireRate: genStats.fireRate,
      generalFpPromptRate: genStats.fpPromptRate,
      generalFpPrompts: genStats.fpPrompts,
    };
  });

  const passing = sweep.filter(
    (r) =>
      correctionPool.length > 0 &&
      r.recall >= MIN_CORRECTION_RECALL - EPSILON &&
      r.generalFpPromptRate <= geminiFpPromptRate + EPSILON,
  );
  let chosen: CorrectionSweepRow | undefined;
  let correctionsPassed = false;
  if (passing.length > 0) {
    correctionsPassed = true;
    chosen = [...passing].sort(
      (a, b) => a.generalFpPromptRate - b.generalFpPromptRate || b.minSim - a.minSim,
    )[0];
  } else if (sweep.length > 0 && correctionPool.length > 0) {
    chosen = [...sweep].sort(
      (a, b) =>
        b.recall - a.recall || a.generalFpPromptRate - b.generalFpPromptRate || b.minSim - a.minSim,
    )[0];
  }

  return {
    totalGeminiItems,
    sweep,
    recommendedFloor: chosen?.minSim ?? baselineFloor,
    recallAtRecommended: chosen?.recall ?? 0,
    correctionsPassed,
  };
}

/**
 * Two-pool head-to-head blind-judged replay comparing `local` vs `gemini`:
 * - General pool (unstratified): curated auto-hybrid Hit@4 & MRR, manual hybrid Hit@10,
 *   correction FP-prompt rate, and informational habit matches.
 * - Correction pool (prompts where Gemini fired corrections): sweeps `local` correction
 *   cosine floor and checks >= 90% recall against Gemini without raising general FP rate.
 * All replay queries pass `deferLog: () => {}` so `recall_log` is never polluted.
 */
export async function runHeadToHeadReplay(
  db: RobinDb,
  llm: LLMDispatcher,
  opts: HeadToHeadReplayOptions = {},
): Promise<HeadToHeadReport> {
  const generalLimit = Math.max(0, opts.generalLimit ?? DEFAULT_GENERAL_LIMIT);
  const correctionLimit = Math.max(0, opts.correctionLimit ?? DEFAULT_CORRECTION_LIMIT);
  const { generalEmbedded, correctionPool, detectedLocalModel } = await collectComparisonPools(
    db,
    llm,
    {
      generalLimit,
      correctionLimit,
      generalSinceDays: opts.sinceDays ?? DEFAULT_GENERAL_SINCE_DAYS,
      correctionSinceDays: opts.sinceDays ?? DEFAULT_CORRECTION_SCAN_SINCE_DAYS,
    },
  );

  const baseFloors: LocalRecallFloors = {
    ...localRecallFloorsFor(detectedLocalModel ?? undefined),
    ...opts.localFloors,
  };
  const correctionGrid = buildCorrectionThresholdGrid(
    baseFloors.correctionMinSim,
    opts.correctionThresholds,
  );

  const geminiAutoRuns: RecallHit[][] = [];
  const localAutoRuns: RecallHit[][] = [];
  const geminiManualRuns: RecallHit[][] = [];
  const localManualRuns: RecallHit[][] = [];
  const relevantMaps: Array<Map<number, boolean>> = [];
  const wideJudged: Array<{ prompt: string; hits: JudgedHit[] }> = [];
  const generalGeminiCorrs: RelevantCorrection[][] = [];
  const generalLocalCorrsByFloor = new Map<number, RelevantCorrection[][]>(
    correctionGrid.map((t) => [t, []]),
  );
  const generalCorrRelevantMaps: Array<Map<number, boolean>> = [];
  const habitMatches: HabitMatchSummary[] = [];

  let geminiHabitMatchedPrompts = 0;
  let localHabitMatchedPrompts = 0;
  let overlapHabitPrompts = 0;
  let judgedPairs = 0;
  let attemptedJudges = 0;
  let judgeFailures = 0;
  let attemptedCorrectionJudges = 0;
  let correctionJudgeFailures = 0;

  for (const item of generalEmbedded) {
    const res = await evaluateGeneralPrompt(db, llm, item, baseFloors, correctionGrid);
    geminiAutoRuns.push(res.gemAuto);
    localAutoRuns.push(res.locAuto);
    geminiManualRuns.push(res.gemManual);
    localManualRuns.push(res.locManual);
    relevantMaps.push(res.relMap);
    wideJudged.push({ prompt: item.sample.prompt, hits: res.wideHits });

    generalGeminiCorrs.push(item.geminiCorrs);
    for (const t of correctionGrid) {
      generalLocalCorrsByFloor.get(t)?.push(res.localCorrsByFloor.get(t) ?? []);
    }
    generalCorrRelevantMaps.push(res.corrRelMap);

    judgedPairs += res.judgedPairs;
    if (res.judgeAttempted) attemptedJudges += 1;
    if (res.judgeFailed) judgeFailures += 1;
    if (res.correctionJudgeAttempted) attemptedCorrectionJudges += 1;
    if (res.correctionJudgeFailed) correctionJudgeFailures += 1;
    if (res.gemHabitCount > 0) geminiHabitMatchedPrompts += 1;
    if (res.locHabitCount > 0) localHabitMatchedPrompts += 1;
    if (res.habitOverlap) overlapHabitPrompts += 1;
    if (res.habitSummary) habitMatches.push(res.habitSummary);
  }

  const autoScored = scoreRankMetrics(
    geminiAutoRuns,
    localAutoRuns,
    relevantMaps,
    AUTO_SNIPPET_KEEP,
  );
  const manualScored = scoreRankMetrics(
    geminiManualRuns,
    localManualRuns,
    relevantMaps,
    MANUAL_RECALL_LIMIT,
  );
  const autoPassed =
    autoScored.gemini.evaluatedPrompts > 0 &&
    autoScored.gemini.hitAtK - autoScored.local.hitAtK <= MAX_AUTO_HIT4_DROP + EPSILON &&
    autoScored.gemini.mrr - autoScored.local.mrr <= MAX_AUTO_MRR_DROP + EPSILON;
  const manualPassed =
    manualScored.gemini.evaluatedPrompts > 0 &&
    manualScored.gemini.hitAtK - manualScored.local.hitAtK <= MAX_MANUAL_HIT10_DROP + EPSILON;

  const geminiCorrStats = summarizeCorrectionStats(
    CORRECTION_MIN_SIM,
    generalGeminiCorrs,
    generalCorrRelevantMaps,
  );
  const emptyGeneral = Array.from(
    { length: generalEmbedded.length },
    () => [] as RelevantCorrection[],
  );
  const localBaselineStats = summarizeCorrectionStats(
    baseFloors.correctionMinSim,
    generalLocalCorrsByFloor.get(Number(baseFloors.correctionMinSim.toFixed(4))) ?? emptyGeneral,
    generalCorrRelevantMaps,
  );
  const corrResult = evaluateCorrectionSweep(
    db,
    correctionPool,
    generalLocalCorrsByFloor,
    generalCorrRelevantMaps,
    correctionGrid,
    geminiCorrStats.fpPromptRate,
    generalEmbedded.length,
    baseFloors.correctionMinSim,
  );
  const localRecommendedStats = summarizeCorrectionStats(
    corrResult.recommendedFloor,
    generalLocalCorrsByFloor.get(Number(corrResult.recommendedFloor.toFixed(4))) ?? emptyGeneral,
    generalCorrRelevantMaps,
  );

  const localAutoDistanceSweep = sweepThresholds(wideJudged, LOCAL_AUTO_DISTANCE_THRESHOLDS);
  const totalWideRelevant = wideJudged.reduce(
    (sum, j) => sum + j.hits.filter((h) => h.relevant).length,
    0,
  );
  const autoFloorRecs = selectRecommendedAutoFloors(
    localAutoDistanceSweep,
    totalWideRelevant,
    baseFloors,
  );
  const recommendedFloors: LocalRecallFloors = {
    ...autoFloorRecs,
    correctionMinSim: corrResult.recommendedFloor,
    habitMinSim: baseFloors.habitMinSim,
    habitSensitiveMinSim: baseFloors.habitSensitiveMinSim,
  };

  return {
    gatePassed: autoPassed && manualPassed && corrResult.correctionsPassed,
    autoPassed,
    manualPassed,
    correctionsPassed: corrResult.correctionsPassed,
    recommendedFloors,
    localModel: detectedLocalModel,
    general: {
      samples: generalEmbedded.length,
      judgedPairs,
      auto: {
        gemini: {
          hitAt4: autoScored.gemini.hitAtK,
          mrr: autoScored.gemini.mrr,
          evaluatedPrompts: autoScored.gemini.evaluatedPrompts,
          avgHits: autoScored.gemini.avgHits,
        },
        local: {
          hitAt4: autoScored.local.hitAtK,
          mrr: autoScored.local.mrr,
          evaluatedPrompts: autoScored.local.evaluatedPrompts,
          avgHits: autoScored.local.avgHits,
        },
        hitAt4Delta: autoScored.local.hitAtK - autoScored.gemini.hitAtK,
        mrrDelta: autoScored.local.mrr - autoScored.gemini.mrr,
      },
      manual: {
        gemini: {
          hitAt10: manualScored.gemini.hitAtK,
          mrr: manualScored.gemini.mrr,
          evaluatedPrompts: manualScored.gemini.evaluatedPrompts,
          avgHits: manualScored.gemini.avgHits,
        },
        local: {
          hitAt10: manualScored.local.hitAtK,
          mrr: manualScored.local.mrr,
          evaluatedPrompts: manualScored.local.evaluatedPrompts,
          avgHits: manualScored.local.avgHits,
        },
        hitAt10Delta: manualScored.local.hitAtK - manualScored.gemini.hitAtK,
      },
      corrections: {
        gemini: geminiCorrStats,
        localAtBaseline: localBaselineStats,
        localAtRecommended: localRecommendedStats,
      },
      habits: {
        geminiMatchedPrompts: geminiHabitMatchedPrompts,
        localMatchedPrompts: localHabitMatchedPrompts,
        overlapPrompts: overlapHabitPrompts,
        matches: habitMatches,
      },
    },
    correctionPool: {
      samples: correctionPool.length,
      totalGeminiItems: corrResult.totalGeminiItems,
      baselineFloor: baseFloors.correctionMinSim,
      recommendedFloor: corrResult.recommendedFloor,
      recallAtRecommended: corrResult.recallAtRecommended,
      sweep: corrResult.sweep,
    },
    localAutoDistanceSweep,
    attemptedJudges,
    judgeFailures,
    attemptedCorrectionJudges,
    correctionJudgeFailures,
  };
}
