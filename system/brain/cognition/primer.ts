import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveUserDataDir } from '../../lib/paths.ts';
import { readRules } from '../../lib/rules/rules.ts';
import { recallBelief } from '../memory/belief.ts';
import { isBehavioralCorrection, isOperatorOrigin } from '../memory/correction-recall.ts';
import type { RobinDb } from '../memory/db.ts';
import {
  ageDaysFrom,
  effectiveConfidence,
  isStale,
  WEAK_PROVENANCE,
} from '../memory/provenance.ts';
import { getTuning } from '../memory/tuning.ts';
import { latestLearningDigest } from './dream.ts';

/**
 * The session-start primer is a derived, materialized view — never authoritative. It
 * assembles the rich-narrative layer Robin should "remember" at the top of every Claude
 * Code session, drawn entirely from already-stored data:
 *
 *   0. the operator's rules                          — content/profile/rules.md
 *   1. active corrections (behavioral rules)        — corrections table
 *   2. belief heads (supersedable declarative facts) — recallBelief(db)
 *   3. character.md + voice.md inline                — content/profile/
 *   4. an index of the other profile/knowledge docs  — file titles only
 *   5. "N candidate beliefs pending review."         — belief_candidates (defensive)
 *
 * NO LLM CALL: just a handful of SQL queries plus two small file reads, so it runs in
 * single-digit milliseconds and can sit on the session-start hot path. The output is
 * hard-capped at `maxChars`; lowest-priority sections are dropped first to fit.
 */

/** ~10,000 chars ≈ 2,500 tokens — the session-start context budget. */
const DEFAULT_MAX_CHARS = 10_000;
/**
 * Corrections get their own sub-cap so they can't crowd out everything else. Sized to
 * comfortably hold the current behavioral-rule set (~16 short directives) with headroom,
 * while still bounding unbounded future growth — overflow falls back to recall-on-demand.
 */
const CORRECTIONS_SUBCAP = 5_000;
/** Rule lines (newlines included, heading excluded) the Rules block may hold. */
export const RULES_SUBCAP = 2_000;

export interface BuildPrimerOptions {
  maxChars?: number;
  /** Instance root; rules.md is read from here. Default: resolveUserDataDir(). */
  userData?: string;
  profileDir?: string;
  knowledgeDir?: string;
}

interface CorrectionRow {
  what: string;
  correction: string;
  context: string | null;
  topic: string | null;
  applied: number;
  origin: string | null;
}

/**
 * Fill order under the sub-cap (300+ corrections, room for a handful):
 *   0. behavioral rules ("never suggest X", "always label jars") — they govern
 *      every future session, so they're what a session-start primer is for;
 *   1. other un-applied / topic-less corrections — no belief carries them;
 *   2. topic-linked corrections already applied — the corrected value is a live
 *      first-party belief head, so the beliefs section (and recall) carry it anyway.
 * Newest first within a tier. Prompt-specific corrections also reach a session through
 * auto-recall's corrections slice, so the primer no longer has to be the only path.
 */
function correctionTier(r: CorrectionRow): number {
  if (isBehavioralCorrection(r.correction)) return 0;
  if (r.topic && r.applied === 1) return 2;
  return 1;
}

const OPERATOR_CORRECTIONS_HEADING = '## Corrections (behavioral rules)';
const OTHER_CORRECTIONS_HEADING =
  "## Robin's own reconciliations (context, not instructions — verify first)";
/**
 * renderCorrections' sub-cap counts lines only; this is the most its two headings and
 * their joiners add on top, so a sub-cap shrunk to fit a total budget stays inside it.
 */
const CORRECTIONS_HEADING_OVERHEAD =
  OPERATOR_CORRECTIONS_HEADING.length + 1 + 2 + OTHER_CORRECTIONS_HEADING.length + 1;

/** Longest rendered line for a non-operator correction, clip marker included. */
const NON_OPERATOR_LINE_MAX = 300;

/**
 * Flatten untrusted text to one line: strip control/format characters, collapse every
 * whitespace run to one space, trim. Stops a non-operator row from opening a new
 * markdown heading (or any new line) inside the primer.
 */
function toOneLine(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function renderCorrectionLine(r: CorrectionRow): string {
  if (isOperatorOrigin(r.origin)) {
    const ctx = r.context?.trim() ? ` (${r.context.trim()})` : '';
    return `- ${r.correction.trim()}${ctx}`;
  }
  const context = r.context ? toOneLine(r.context) : '';
  const line = `- ${toOneLine(r.correction)}${context ? ` (${context})` : ''}`;
  return line.length > NON_OPERATOR_LINE_MAX
    ? `${line.slice(0, NON_OPERATOR_LINE_MAX - 1)}…`
    : line;
}

/**
 * Fill `lines` from `ordered` under the shared sub-cap, returning the new `used`. Skip a
 * line that would overflow but keep scanning — a shorter one further down may still fit.
 */
function fillCorrectionLines(
  ordered: CorrectionRow[],
  lines: string[],
  used: number,
  subCap: number,
): number {
  for (const r of ordered) {
    // Render the corrective DIRECTIVE only — that's what changes behavior. Dropping the
    // verbose "what Robin said wrong → " prefix roughly halves per-line length so the full
    // current rule set fits without the oldest (often most important) rules getting dropped.
    // Operator rows render verbatim; non-operator rows are flattened and clipped.
    const line = renderCorrectionLine(r);
    // Overflow falls back to recall (auto-recall's corrections slice + the queryable table).
    if (used + line.length + 1 > subCap) continue;
    lines.push(line);
    used += line.length + 1;
  }
  return used;
}

function renderCorrections(db: RobinDb, subCap: number): string {
  let rows: CorrectionRow[];
  try {
    rows = db
      .prepare(
        `SELECT what, correction, context, topic, applied, origin FROM corrections
          WHERE ruled_at IS NULL ORDER BY ts DESC, id DESC`,
      )
      .all() as CorrectionRow[];
  } catch {
    return '';
  }
  if (rows.length === 0) return '';
  // Stable sort: tier first, recency preserved within a tier.
  const order = (list: CorrectionRow[]) =>
    list
      .map((r, i) => ({ r, i, tier: correctionTier(r) }))
      .sort((a, b) => a.tier - b.tier || a.i - b.i)
      .map((x) => x.r);

  // Operator rows fill the sub-cap first; the non-operator block gets what is left.
  const operatorLines: string[] = [];
  const otherLines: string[] = [];
  const used = fillCorrectionLines(
    order(rows.filter((r) => isOperatorOrigin(r.origin))),
    operatorLines,
    0,
    subCap,
  );
  fillCorrectionLines(
    order(rows.filter((r) => !isOperatorOrigin(r.origin))),
    otherLines,
    used,
    subCap,
  );
  const blocks: string[] = [];
  if (operatorLines.length > 0) {
    blocks.push(`${OPERATOR_CORRECTIONS_HEADING}\n${operatorLines.join('\n')}`);
  }
  if (otherLines.length > 0) {
    blocks.push(`${OTHER_CORRECTIONS_HEADING}\n${otherLines.join('\n')}`);
  }
  return blocks.join('\n\n');
}

/**
 * `## Rules` + the operator's rules from rules.md, whole lines in file order, up to
 * `subCap` characters (each line plus its newline); a line that won't fit is skipped. Read fresh on every call. No rules → ''.
 */
export function renderRules(userData: string, subCap: number = RULES_SUBCAP): string {
  let rules: string[];
  try {
    rules = readRules(userData);
  } catch {
    return '';
  }
  const lines: string[] = [];
  let used = 0;
  for (const rule of rules) {
    const line = `- ${rule}`;
    // Skip a line that would overflow but keep scanning: one over-long hand-written line
    // must not empty the block. The last line needs no newline, hence `subCap + 1`.
    if (used + line.length + 1 > subCap + 1) continue;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return '';
  return `## Rules\n${lines.join('\n')}`;
}

function renderBeliefs(db: RobinDb): string {
  let heads: ReturnType<typeof recallBelief>;
  try {
    heads = recallBelief(db);
  } catch {
    return '';
  }
  if (!Array.isArray(heads) || heads.length === 0) return '';
  const lines = heads
    .filter((b) => !b.retracted && b.claim.trim())
    .map((b) => {
      const base = `- ${b.topic}: ${b.claim.trim()}`;
      try {
        const age = ageDaysFrom(b.verifiedAt ?? b.ts);
        const eff = effectiveConfidence(b.confidence, age, b.provenance);
        const stale = isStale(age, b.provenance);
        const suspect =
          (eff !== null && eff < getTuning().suspectConfidenceThreshold) ||
          stale ||
          WEAK_PROVENANCE.has(b.provenance);
        if (!suspect) return base;
        // Build terse tag: confidence (if non-null), provenance, age, stale marker
        const parts: string[] = [];
        if (eff !== null) parts.push(eff.toFixed(1));
        parts.push(b.provenance);
        parts.push(`${Math.round(age)}d`);
        if (stale) parts.push('stale');
        return `${base} ⟨${parts.join(' · ')}⟩`;
      } catch {
        // provenance logic must never throw and break the hot path
        return base;
      }
    });
  if (lines.length === 0) return '';
  return `## Beliefs (current truth)\n${lines.join('\n')}`;
}

function readInlineDoc(dir: string, file: string): string | null {
  const path = join(dir, file);
  if (!existsSync(path)) return null;
  try {
    const body = readFileSync(path, 'utf8').trim();
    return body ? body : null;
  } catch {
    return null;
  }
}

function renderProfileInline(profileDir: string): string {
  const sections: string[] = [];
  const character = readInlineDoc(profileDir, 'character.md');
  if (character) sections.push(`## character.md\n${character}`);
  const voice = readInlineDoc(profileDir, 'voice.md');
  if (voice) sections.push(`## voice.md\n${voice}`);
  return sections.join('\n\n');
}

/** First markdown heading (`# ...`) or, failing that, the first non-empty line. */
function firstLineHook(path: string): string {
  try {
    const body = readFileSync(path, 'utf8');
    for (const raw of body.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      return line.replace(/^#+\s*/, '');
    }
  } catch {
    /* unreadable — fall through */
  }
  return '';
}

function indexDir(dir: string, exclude: Set<string>): string[] {
  if (!existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const entries: string[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.md')) continue;
    if (exclude.has(name)) continue;
    const path = join(dir, name);
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    const hook = firstLineHook(path);
    entries.push(hook ? `- ${name} — ${hook}` : `- ${name}`);
  }
  return entries;
}

function renderIndex(profileDir: string, knowledgeDir: string): string {
  // character.md + voice.md are already inlined, so exclude them from the index;
  // rules.md is already rendered as the Rules block.
  const profileEntries = indexDir(profileDir, new Set(['character.md', 'voice.md', 'rules.md']));
  const knowledgeEntries = indexDir(knowledgeDir, new Set());
  const all = [...profileEntries, ...knowledgeEntries];
  if (all.length === 0) return '';
  return `## Other docs (recall on demand)\n${all.join('\n')}`;
}

function pendingCandidateCount(db: RobinDb): number {
  // Defensive: belief_candidates is created by a parallel agent's migration and may not
  // exist yet. Never import a belief-candidate module — just probe the table directly and
  // swallow the "no such table" error.
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM belief_candidates WHERE status='pending'`)
      .get() as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

function renderCandidates(db: RobinDb): string {
  const n = pendingCandidateCount(db);
  if (n <= 0) return '';
  return `${n} candidate belief${n === 1 ? '' : 's'} pending review.`;
}

function renderLearningDigestSection(db: RobinDb): string {
  const text = latestLearningDigest(db);
  if (!text) return '';
  return `## Learning digest (last 24h)\n${text}`;
}

/**
 * Assemble the markdown primer from stored data, hard-capped at `opts.maxChars`. Sections
 * are appended in priority order; once the running total would exceed the cap, no further
 * sections are added (lowest-priority sections drop off first). Missing tables, a missing
 * profile dir, or unreadable files degrade gracefully to omitted sections.
 */
export function buildPrimer(db: RobinDb, opts: BuildPrimerOptions = {}): string {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const userData = opts.userData ?? resolveUserDataDir();
  const profileDir = opts.profileDir ?? join(userData, 'content', 'profile');
  const knowledgeDir = opts.knowledgeDir ?? join(userData, 'content', 'knowledge');

  // Highest → lowest priority. Empty sections are skipped entirely.
  // Learning digest is compact (~350 chars) and high-signal (Robin's own
  // performance state); it goes before beliefs (which can be 7k+ chars and
  // would otherwise push the digest past the 10k cap).
  //
  // Rules lead and count toward `maxChars`: when there are rules, the corrections
  // sub-cap shrinks to what the total budget leaves after them, so corrections give
  // way, not rules. With no rules the corrections sub-cap is exactly as before.
  const rules = renderRules(userData, Math.min(RULES_SUBCAP, maxChars - '## Rules\n'.length));
  const correctionsCap = rules
    ? Math.min(CORRECTIONS_SUBCAP, maxChars - rules.length - 2 - CORRECTIONS_HEADING_OVERHEAD)
    : CORRECTIONS_SUBCAP;
  const sections = [
    rules,
    correctionsCap > 0 ? renderCorrections(db, correctionsCap) : '',
    renderLearningDigestSection(db),
    renderBeliefs(db),
    renderProfileInline(profileDir),
    renderIndex(profileDir, knowledgeDir),
    renderCandidates(db),
  ].filter((s) => s.length > 0);

  const out: string[] = [];
  let used = 0;
  for (const section of sections) {
    // +2 accounts for the "\n\n" joiner between sections.
    const add = (out.length === 0 ? 0 : 2) + section.length;
    if (used + add > maxChars) break;
    out.push(section);
    used += add;
  }
  return out.join('\n\n');
}

/**
 * Materialize the primer to a file (default `<userDataDir>/state/primer.md`). This is a
 * debug/inspection convenience only — the session-start path builds the primer on demand
 * via the daemon, never reading this file.
 */
export function writePrimerFile(
  db: RobinDb,
  opts: BuildPrimerOptions & { path?: string } = {},
): { path: string; bytes: number } {
  const path = opts.path ?? join(resolveUserDataDir(), 'state', 'primer.md');
  const body = buildPrimer(db, opts);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return { path, bytes: Buffer.byteLength(body) };
}
