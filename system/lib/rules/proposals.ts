import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isOperatorOrigin } from '../../brain/memory/correction-recall.ts';
import type { RobinDb } from '../../brain/memory/db.ts';
import { ruleProposalsDir } from '../paths.ts';
import { withFileLock, writeFileAtomic } from './lock.ts';
import { appendRule, cleanRuleText, validateRuleText } from './rules.ts';

/**
 * Staged rule proposals, drafted weekly from repeated operator corrections. Each batch is
 * `<ruleProposalsDir>/<date>.json` (source of truth) plus `<date>.md` (a human view only;
 * a failed .md write never undoes the JSON). A same-day rerun merges into the batch: existing
 * proposals keep their id and decision, and an item whose correction set is already staged
 * is skipped. `rule` is staged already cleaned and validated, so the JSON holds exactly the
 * text `appendRule` will write. Every read-modify-write of a batch holds `<date>.json.lock`.
 * Proposals expire on their own after 28 days; only an accepted one writes a rule and
 * marks its corrections ruled.
 */

export type RuleProposalStatus = 'proposed' | 'accepted' | 'rejected' | 'expired';

export interface RuleProposal {
  id: string;
  createdAt: string;
  expiresAt: string;
  rule: string;
  why: string;
  correctionIds: number[];
  status: RuleProposalStatus;
  decidedAt: string | null;
}

/** A proposal to stage; `writeProposals` sets the id, dates and status itself. */
export type RuleProposalInput = Pick<RuleProposal, 'rule' | 'why' | 'correctionIds'>;

export interface WriteProposalsResult {
  /** Proposals newly staged by this call. */
  added: RuleProposal[];
  /** Items refused: rule text `validateRuleText` rejects, or no valid correction ids. */
  rejected: number;
  /** Items skipped because their correction set is already staged for the date. */
  duplicates: number;
}

export interface ListProposalsResult {
  proposals: RuleProposal[];
  /** Batch files (`<date>.json`) that could not be parsed; their proposals are left out. */
  unreadable: string[];
}

export interface DecideResult {
  result: 'accepted' | 'rejected' | 'unchanged';
  reason?: string;
  /** Corrections newly marked ruled (accept only; 0 otherwise). */
  stamped: number;
  /** The rule text that was written (accept only). */
  rule?: string;
}

export const PROPOSAL_TTL_DAYS = 28;
/** `decideProposal`'s reason when no proposal has the id. */
export const UNKNOWN_PROPOSAL = 'unknown proposal';
const PROPOSAL_TTL_MS = PROPOSAL_TTL_DAYS * 24 * 60 * 60 * 1000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^(\d{4}-\d{2}-\d{2})-(\d+)$/;

function jsonPath(userData: string, date: string): string {
  return join(ruleProposalsDir(userData), `${date}.json`);
}

function mdPath(userData: string, date: string): string {
  return join(ruleProposalsDir(userData), `${date}.md`);
}

/** Expired at the earlier of `expiresAt` and createdAt + 28 days; unreadable dates expire. */
function isExpired(p: RuleProposal, now: Date): boolean {
  const at = proposalExpiresAt(p);
  return at === null || now.getTime() >= at.getTime();
}

/** When a proposal expires: the earlier of `expiresAt` and createdAt + 28 days; null if unreadable. */
export function proposalExpiresAt(p: RuleProposal): Date | null {
  const created = Date.parse(p.createdAt);
  const expires = Date.parse(p.expiresAt);
  if (Number.isNaN(created) || Number.isNaN(expires)) return null;
  return new Date(Math.min(expires, created + PROPOSAL_TTL_MS));
}

/** One line of view text: every field is cleaned, so no value can open a new block. */
function viewText(value: unknown): string {
  return cleanRuleText(String(value ?? ''));
}

function renderMarkdown(date: string, proposals: RuleProposal[]): string {
  const parts = [`# Rule proposals ${date}`];
  for (const p of proposals) {
    const ids = Array.isArray(p.correctionIds) ? p.correctionIds.map(Number) : [];
    parts.push(
      [
        `## ${viewText(p.id)}`,
        `Rule: ${viewText(p.rule)}`,
        `Why: ${viewText(p.why)}`,
        `Corrections: ${ids.join(', ')}`,
        `Status: ${viewText(p.status)}${p.decidedAt ? ` (${viewText(p.decidedAt)})` : ''}`,
      ].join('\n'),
    );
  }
  return `${parts.join('\n\n')}\n`;
}

/** Write the JSON atomically, then the .md view best-effort. Call under the batch lock. */
function saveBatch(userData: string, date: string, proposals: RuleProposal[]): void {
  writeFileAtomic(jsonPath(userData, date), `${JSON.stringify(proposals, null, 1)}\n`);
  try {
    writeFileAtomic(mdPath(userData, date), renderMarkdown(date, proposals));
  } catch {
    /* the .md is a view only — the JSON above stands */
  }
}

/** Run `fn` holding the batch lock for `date` (the proposals dir is created first). */
function withBatchLock<T>(userData: string, date: string, fn: () => T): T {
  mkdirSync(ruleProposalsDir(userData), { recursive: true });
  return withFileLock(jsonPath(userData, date), fn);
}

function loadBatch(userData: string, date: string): RuleProposal[] | null {
  try {
    const parsed = JSON.parse(readFileSync(jsonPath(userData, date), 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as RuleProposal[]) : null;
  } catch {
    return null;
  }
}

/** Mark past-expiry `proposed` rows expired; true when anything changed. */
function expireBatch(batch: RuleProposal[], now: Date): boolean {
  let changed = false;
  for (const p of batch) {
    if (p.status === 'proposed' && isExpired(p, now)) {
      p.status = 'expired';
      changed = true;
    }
  }
  return changed;
}

/**
 * Stage `items` for `date`, merging into an existing batch under its lock. Each item's
 * rule is cleaned and validated exactly as `appendRule` will write it, and `why` is
 * flattened to one clean line; an item that fails, or has no valid correction ids, is
 * rejected. An item whose correction set is already staged is a duplicate.
 * `createdAt` is `now` and `expiresAt` is `now` + 28 days; callers cannot set either.
 */
export function writeProposals(
  userData: string,
  date: string,
  items: RuleProposalInput[],
  now: Date = new Date(),
): WriteProposalsResult {
  if (!DATE_RE.test(date)) throw new Error(`writeProposals: bad date '${date}'`);
  return withBatchLock(userData, date, () => {
    const existing = existsSync(jsonPath(userData, date)) ? loadBatch(userData, date) : [];
    // Never overwrite a batch we can't read: it may hold decisions.
    if (!existing) throw new Error(`writeProposals: ${date}.json is unreadable; not overwriting`);

    const seen = new Set(existing.map((p) => correctionSetKey(p.correctionIds)));
    let n = existing.reduce((max, p) => Math.max(max, Number(ID_RE.exec(p.id)?.[2] ?? 0)), 0);
    const added: RuleProposal[] = [];
    let rejected = 0;
    let duplicates = 0;
    for (const it of items) {
      let rule: string;
      try {
        rule = validateRuleText(it.rule);
      } catch {
        rejected += 1;
        continue;
      }
      const ids = Array.isArray(it.correctionIds) ? it.correctionIds : [];
      if (ids.length === 0 || !ids.every((x) => Number.isInteger(x) && x > 0)) {
        rejected += 1;
        continue;
      }
      const key = correctionSetKey(ids);
      if (seen.has(key)) {
        duplicates += 1; // same correction set as a proposal already staged
        continue;
      }
      seen.add(key);
      n += 1;
      added.push({
        id: `${date}-${n}`,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + PROPOSAL_TTL_MS).toISOString(),
        rule,
        why: cleanRuleText(it.why),
        correctionIds: [...ids],
        status: 'proposed',
        decidedAt: null,
      });
    }
    saveBatch(userData, date, [...existing, ...added]);
    return { added, rejected, duplicates };
  });
}

/** Order- and repeat-insensitive key for a proposal's correction ids. */
function correctionSetKey(ids: number[]): string {
  return [...new Set(ids)].sort((a, b) => a - b).join(',');
}

/** Every proposal on disk, oldest batch first. Past-expiry rows become `expired` (persisted). */
export function listProposals(userData: string, now: Date = new Date()): RuleProposal[] {
  return listProposalsWithErrors(userData, now).proposals;
}

/** As `listProposals`, also naming batch files that could not be parsed. */
export function listProposalsWithErrors(
  userData: string,
  now: Date = new Date(),
): ListProposalsResult {
  let names: string[];
  try {
    names = readdirSync(ruleProposalsDir(userData));
  } catch {
    return { proposals: [], unreadable: [] };
  }
  const proposals: RuleProposal[] = [];
  const unreadable: string[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const date = name.slice(0, -'.json'.length);
    if (!DATE_RE.test(date)) continue;
    let batch = loadBatch(userData, date);
    if (batch && expireBatch(batch, now)) {
      // Re-read under the lock so the expiry write can't revert a concurrent decision.
      batch = withBatchLock(userData, date, () => {
        const fresh = loadBatch(userData, date);
        if (fresh && expireBatch(fresh, now)) saveBatch(userData, date, fresh);
        return fresh;
      });
    }
    if (!batch) {
      unreadable.push(name);
      continue;
    }
    proposals.push(...batch);
  }
  return { proposals, unreadable };
}

/**
 * Accept or reject one `proposed`, unexpired proposal. Accept appends the rule (keyed by
 * the proposal id, so a retry never duplicates it) and stamps `ruled_at` on the
 * proposal's corrections that are still un-ruled AND operator-origin; other ids are
 * ignored. Anything else — unknown id, expired, already decided — is `unchanged`.
 */
export function decideProposal(
  db: RobinDb,
  userData: string,
  id: string,
  decision: 'accept' | 'reject',
  now: Date = new Date(),
): DecideResult {
  const m = ID_RE.exec(id);
  if (!m) return { result: 'unchanged', reason: UNKNOWN_PROPOSAL, stamped: 0 };
  const date = m[1];
  if (!existsSync(jsonPath(userData, date))) {
    return { result: 'unchanged', reason: UNKNOWN_PROPOSAL, stamped: 0 };
  }
  return withBatchLock(userData, date, (): DecideResult => {
    const batch = loadBatch(userData, date);
    const p = batch?.find((x) => x.id === id);
    if (!batch || !p) return { result: 'unchanged', reason: UNKNOWN_PROPOSAL, stamped: 0 };

    if (expireBatch(batch, now)) saveBatch(userData, date, batch);
    if (p.status !== 'proposed') {
      return { result: 'unchanged', reason: `already ${p.status}`, stamped: 0 };
    }

    const decidedAt = now.toISOString();
    let stamped = 0;
    if (decision === 'accept') {
      try {
        appendRule(userData, p.rule, p.id);
      } catch (err) {
        return { result: 'unchanged', reason: (err as Error).message, stamped: 0 };
      }
      stamped = stampCorrections(db, p.correctionIds, decidedAt);
    }
    p.status = decision === 'accept' ? 'accepted' : 'rejected';
    p.decidedAt = decidedAt;
    saveBatch(userData, date, batch);
    return { result: p.status, stamped, ...(decision === 'accept' ? { rule: p.rule } : {}) };
  });
}

function stampCorrections(db: RobinDb, ids: number[], ruledAt: string): number {
  const wanted = [...new Set(ids.filter((n) => Number.isInteger(n)))];
  if (wanted.length === 0) return 0;
  const marks = wanted.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT id, origin FROM corrections WHERE id IN (${marks}) AND ruled_at IS NULL`)
    .all(...wanted) as Array<{ id: number; origin: string | null }>;
  const update = db.prepare(
    `UPDATE corrections SET ruled_at = ? WHERE id = ? AND ruled_at IS NULL`,
  );
  let stamped = 0;
  db.transaction(() => {
    for (const r of rows) {
      if (!isOperatorOrigin(r.origin)) continue;
      stamped += update.run(ruledAt, r.id).changes;
    }
  })();
  return stamped;
}
