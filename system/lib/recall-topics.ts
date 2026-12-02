import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { hasSliceableSections } from '../brain/memory/section-slice.ts';

export interface TopicRule {
  id: string;
  match: string[];
  /** Optional gate: when non-empty, at least one of these terms must also match
   *  for the rule to fire (prevents two person names in a sensitive rule from
   *  clearing SENSITIVE_MIN_TERM_HITS without an actual sensitive keyword). */
  require_any?: string[];
  docs: string[];
}

/**
 * Soft size budget for a mapped canonical doc. Auto-recall slices an oversized
 * doc to the query-relevant `##` section and hard-caps injection at the Layer-1
 * budget (~4000 chars), so a sectioned oversized doc is never injected whole.
 * This warn exists to catch un-sliceable docs (no `##` sections), which degrade
 * to a blind top-of-doc truncation — the least query-specific prefix. The doctor
 * invariant warns past this so it gets curated — it does NOT cap injection.
 * ~16k chars ≈ 4k tokens: comfortably above the largest curated docs seen
 * in practice (~14k) yet low enough to flag genuine bloat.
 */
export const DOC_SIZE_WARN_CHARS = 16000;

function topicsFilePath(userData: string): string {
  return join(userData, 'config', 'recall-topics.yaml');
}

const TOPICS_CACHE_MAX = 32;
const topicsCache = new Map<string, { sig: string; rules: TopicRule[] }>();
const TERM_REGEX_CACHE_MAX = 4096;
const termRegexCache = new Map<string, RegExp>();

function topicsStatSig(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

/**
 * Load + validate the curated topic→canonical-doc map from
 * `<userData>/config/recall-topics.yaml` (shape `{ topics: TopicRule[] }`).
 * A rule needs a string `id` plus at least one match term and one doc path;
 * anything malformed is skipped. Missing file or any parse error → `[]` (logged
 * once). Never throws — the auto-recall hot path must degrade to "inject
 * nothing", never crash.
 */
export function loadRecallTopics(userData: string): TopicRule[] {
  const path = topicsFilePath(userData);
  const sig = topicsStatSig(path);
  if (sig === null) {
    topicsCache.delete(path);
    return [];
  }
  const cached = topicsCache.get(path);
  if (cached && cached.sig === sig) return cached.rules;
  try {
    const raw = parseYaml(readFileSync(path, 'utf8')) as { topics?: unknown };
    const topics = raw?.topics;
    if (!Array.isArray(topics)) return [];
    const rules: TopicRule[] = [];
    for (const t of topics) {
      if (!t || typeof t !== 'object') continue;
      const r = t as Record<string, unknown>;
      if (typeof r.id !== 'string') continue;
      const match = Array.isArray(r.match)
        ? r.match.filter((m): m is string => typeof m === 'string')
        : [];
      const requireAny = Array.isArray(r.require_any)
        ? r.require_any.filter((m): m is string => typeof m === 'string')
        : [];
      const docs = Array.isArray(r.docs)
        ? r.docs.filter((d): d is string => typeof d === 'string')
        : [];
      if (match.length === 0 || docs.length === 0) continue;
      rules.push({
        id: r.id,
        match,
        ...(requireAny.length > 0 ? { require_any: requireAny } : {}),
        docs,
      });
    }
    if (topicsCache.size >= TOPICS_CACHE_MAX && !topicsCache.has(path)) {
      const oldest = topicsCache.keys().next().value;
      if (oldest !== undefined) topicsCache.delete(oldest);
    }
    topicsCache.set(path, { sig, rules });
    return rules;
  } catch (err) {
    topicsCache.delete(path);
    // biome-ignore lint/suspicious/noConsole: surface a malformed topic map to the operator
    console.error(
      `[recall-topics] failed to load ${path}: ${err instanceof Error ? err.message : err}`,
    );
    return [];
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function regexForTerm(normalizedTerm: string): RegExp {
  let re = termRegexCache.get(normalizedTerm);
  if (!re) {
    if (termRegexCache.size >= TERM_REGEX_CACHE_MAX) {
      termRegexCache.clear();
    }
    re = new RegExp(`\\b${escapeRegExp(normalizedTerm)}\\b`, 'i');
    termRegexCache.set(normalizedTerm, re);
  }
  return re;
}

/**
 * Return the rules whose ANY match term appears in `prompt` as a whole word
 * (case-insensitive, `\b` word boundaries — so "art" does not fire on
 * "started"). Result preserves map order; each rule appears at most once.
 */
export function matchTopics(prompt: string, rules: TopicRule[]): TopicRule[] {
  const normalizedPrompt = normalizeQuotes(prompt);
  const hits: TopicRule[] = [];
  for (const rule of rules) {
    if (
      rule.require_any &&
      rule.require_any.length > 0 &&
      !rule.require_any.some((term) => termHitsNormalized(normalizedPrompt, term))
    ) {
      continue;
    }
    const hit = rule.match.some((term) => termHitsNormalized(normalizedPrompt, term));
    if (hit) hits.push(rule);
  }
  return hits;
}

function normalizeQuotes(s: string): string {
  return s.replace(/[\u2018\u2019]/g, "'");
}

function termHitsNormalized(normalizedPrompt: string, term: string): boolean {
  const t = normalizeQuotes(term).trim();
  if (!t) return false;
  return regexForTerm(t).test(normalizedPrompt);
}

/**
 * How many DISTINCT match terms of `rule` appear in `prompt` (case-insensitive, whole
 * word). A term contained in a longer matched term ("heart" inside "heart rate") does
 * not count again, so one phrase can't fake breadth. Used to hold sensitive docs to a
 * higher bar than "any one keyword" — see auto-recall's SENSITIVE_MIN_TERM_HITS.
 */
export function countTopicTermHits(prompt: string, rule: TopicRule): number {
  const normalizedPrompt = normalizeQuotes(prompt);
  const matched = [
    ...new Set(
      rule.match
        .map((m) => m.trim().toLowerCase())
        .filter((t) => termHitsNormalized(normalizedPrompt, t)),
    ),
  ];
  return matched.filter((t) => !matched.some((o) => o !== t && o.includes(t))).length;
}

/**
 * For the `recall.topics_resolvable` doctor invariant: resolve each rule.docs
 * path under `userData`, reporting which are missing and which exceed
 * `DOC_SIZE_WARN_CHARS` (oversized AND un-sliceable docs — no `##` sections —
 * which would inject a blind top-of-doc truncation instead of a relevant section).
 * `topicCount` is the number of loaded rules.
 */
export function validateRecallTopics(userData: string): {
  topicCount: number;
  missingDocs: string[];
  oversizedDocs: Array<{ doc: string; chars: number }>;
} {
  const rules = loadRecallTopics(userData);
  const missing = new Set<string>();
  const oversized = new Map<string, number>();
  for (const rule of rules) {
    for (const doc of rule.docs) {
      const abs = join(userData, doc);
      if (!existsSync(abs)) {
        missing.add(doc);
        continue;
      }
      try {
        const { size } = statSync(abs);
        if (size > DOC_SIZE_WARN_CHARS) {
          // Post-slicer, an oversized doc with `##` sections is sliced to the
          // query-relevant section (≤ Layer-1 budget) — same token cost as any other
          // doc. Only a no-H2 oversized doc degrades to a blind top-of-doc truncation
          // (least query-specific prefix) — flag it for curation on relevance grounds.
          const content = readFileSync(abs, 'utf8');
          // `hasSliceableSections` is fence-aware (shares the slicer's `splitSections`), so a `##` that only appears inside a code fence is correctly treated as un-sliceable.
          if (!hasSliceableSections(content)) oversized.set(doc, content.length);
        }
      } catch {
        // stat/read failed (race, perms) — treat as resolvable; missing-check already passed.
      }
    }
  }
  return {
    topicCount: rules.length,
    missingDocs: [...missing],
    oversizedDocs: [...oversized].map(([doc, chars]) => ({ doc, chars })),
  };
}
