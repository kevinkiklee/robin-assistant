import { loadPolicies } from '../../../kernel/config/load.ts';
import { followupsPolicySchema } from '../../../kernel/config/schema.ts';
import { createLogger } from '../../../lib/logging/logger.ts';
import type { RobinDb } from '../../memory/db.ts';
import { applyRecommendGate, type RecommendGateResult } from './gate.ts';
import { distinctiveTokens, tokenize } from './match-text.ts';
import { subjectMatches } from './store.ts';

const log = createLogger({ module: 'recommendations' });

/** Longest follow-up text tracked; longer text is a ramble, not a next step. */
export const MAX_FOLLOWUP_CHARS = 500;
const SUBJECT_CHARS = 80;
const MS_PER_DAY = 86_400_000;

/**
 * One line, no control or format characters. Those are stripped first (a whitespace
 * control such as a newline or tab becomes a space so words stay apart), then
 * whitespace runs collapse to one space, then trim.
 */
export function normalizeFollowUpText(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (/\s/.test(c) ? ' ' : ''))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Cut at the last word boundary at or before `SUBJECT_CHARS`; a longer first word is cut hard. */
function followUpSubject(text: string): string {
  if (text.length <= SUBJECT_CHARS) return text;
  const space = text.lastIndexOf(' ', SUBJECT_CHARS);
  return space > 0 ? text.slice(0, space) : text.slice(0, SUBJECT_CHARS);
}

/**
 * Does `prompt` bear on a follow-up `subject`? Either the literal subject run appears
 * (`subjectMatches`), or at least 2 of the subject's distinctive tokens — and at least
 * half of them, rounded up — appear in the prompt as whole words. Follow-up subjects
 * are sentence fragments, so requiring every token (the linker's rule) rarely fires.
 */
export function followUpMatchesPrompt(subject: string, prompt: string): boolean {
  if (subjectMatches(prompt, subject)) return true;
  const required = distinctiveTokens(subject);
  if (required.length < 2) return false;
  const words = new Set(tokenize(prompt));
  const hits = required.filter((t) => words.has(t)).length;
  return hits >= 2 && hits >= Math.ceil(required.length / 2);
}

/**
 * Track a session's stated next step as an open `followup` row. Goes through the
 * creation gate (kind-scoped), so the same text from two sessions is one row. The
 * session event is the source; no session cap, so these never use up the rec budget.
 * Returns null, writing nothing, for empty or over-long text.
 */
export function recordFollowUp(
  db: RobinDb,
  input: { text: string | null; sessionEventId: number; expiryDays: number; now?: Date },
): RecommendGateResult | null {
  const text = input.text === null ? '' : normalizeFollowUpText(input.text);
  if (text === '' || text.length > MAX_FOLLOWUP_CHARS) return null;
  const now = input.now ?? new Date();
  return applyRecommendGate(
    db,
    {
      kind: 'followup',
      subject: followUpSubject(text),
      claim: text,
      verdict: null,
      domain: 'life_events',
      confidence: 0.6,
      expiresAt: new Date(now.getTime() + input.expiryDays * MS_PER_DAY),
      now,
    },
    () => input.sessionEventId,
  );
}

/**
 * The `followups` policy for a manual biographer run, read the way the scheduled
 * run reads it (`loadPolicies(userData).followups`); no user data or an unreadable
 * policies file → schema defaults.
 */
export function followupsPolicyFor(userData: string | undefined): {
  enabled: boolean;
  expiryDays: number;
} {
  const fallback = followupsPolicySchema.parse({});
  if (!userData) return fallback;
  try {
    return loadPolicies(userData).followups;
  } catch {
    return fallback;
  }
}

/**
 * The biographer's "after summary" step. Best-effort: a disabled policy writes
 * nothing, and any failure is logged and swallowed so the session still completes.
 */
export function recordSessionFollowUp(
  db: RobinDb,
  sessionEventId: number,
  summary: { followUp: string | null },
  policy: { enabled: boolean; expiryDays: number },
): void {
  if (!policy.enabled) return;
  try {
    recordFollowUp(db, {
      text: summary.followUp,
      sessionEventId,
      expiryDays: policy.expiryDays,
    });
  } catch (err) {
    log.warn(
      `follow-up for session event ${sessionEventId} not recorded: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
