// Disposition of proposed beliefs (nightly synthesis): commit, stage for review,
// or hold for the operator. Moved from the dream-synthesis job so the trust gate
// (F1) lives in tracked code and the personal eval can probe it.
import { resolveUserDataDir } from '../../lib/paths.ts';
import { believe, normalizeTopic, recallBelief } from './belief.ts';
import { insertBeliefCandidate } from './belief-candidate.ts';
import type { RobinDb } from './db.ts';
import { evidenceTrust, structuredSourcesFor } from './evidence-trust.ts';

/**
 * Resolve the first source id that actually exists as an event row. The agent
 * cites event ids in `sources`; a hallucinated id would violate the
 * `belief_candidates.source_event_id` foreign key, so we verify before linking
 * (else NULL — the candidate still records, just without a source link).
 */
export function firstExistingEventId(db: RobinDb, sources?: number[]): number | null {
  if (!sources || sources.length === 0) return null;
  const exists = db.prepare('SELECT 1 FROM events WHERE id = ? LIMIT 1');
  for (const id of sources) {
    if (typeof id === 'number' && exists.get(id)) return id;
  }
  return null;
}

/** A belief proposal the agent returned (structured). */
export interface ProposedBelief {
  topic: string;
  claim: string;
  confidence?: number;
  sources?: number[];
  /**
   * Set in code (never by the model) on every proposal from a `full`-view
   * specialist: it was shown untrusted text, so the proposal must not be
   * committed without operator review.
   */
  tainted?: boolean;
  /**
   * Set in code: the view that produced this proposal showed untrusted records.
   * An uncited proposal (`none` evidence) from such a view is held, not committed.
   */
  viewHadUntrusted?: boolean;
}

/** Cheap normalize so a materially-unchanged claim is detected as a no-op. */
export function sameClaim(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  return norm(a) === norm(b);
}

export interface BeliefDisposition {
  committed: number;
  staged: number;
  /** Tainted or untrusted-evidence proposals staged as operator-held candidates. */
  held: number;
  skipped: number;
}

export interface DisposeBeliefsOptions {
  /** `events.source` values counted as trusted data; default: the configured policy. */
  structuredSources?: readonly string[];
  userDataDir?: string;
  /**
   * Topics (kebab-normalized) that always stage for human review. Supplied by the
   * caller (the operator's high-stakes prefixes live in user-data). Required so a
   * caller can never silently stage nothing; pass `() => false` to mean none.
   */
  topicStages: (topic: string) => boolean;
}

/**
 * Tier each proposed belief: STAGE (insertBeliefCandidate) for high-stakes
 * topics OR when the claim contradicts the current head; COMMIT (believe)
 * otherwise. Skip a commit when the claim is materially unchanged vs the current
 * head (no nightly re-statement churn). A tainted proposal, or one citing
 * untrusted evidence, is never committed: it is staged as an operator-held
 * candidate that never auto-promotes.
 */
export function disposeBeliefs(
  db: RobinDb,
  proposals: ProposedBelief[],
  date: string,
  opts: DisposeBeliefsOptions,
): BeliefDisposition {
  let committed = 0;
  let staged = 0;
  let held = 0;
  let skipped = 0;
  const structuredSources =
    opts.structuredSources ?? structuredSourcesFor(opts.userDataDir ?? resolveUserDataDir());
  const topicStages = opts.topicStages;
  for (const p of proposals) {
    const topic = normalizeTopic(p.topic);
    if (!topic || !p.claim.trim()) {
      skipped += 1;
      continue;
    }
    const head = recallBelief(db, { topic }) as { claim: string } | { claim: string }[] | null;
    const headClaim = head && !Array.isArray(head) ? head.claim : null;

    // Materially-unchanged vs the current head → skip entirely (no churn, and
    // nothing new to review). Applies to both commit and stage tiers: a nightly
    // restatement of an identical claim is exactly the noise this pass avoids.
    if (headClaim && sameClaim(headClaim, p.claim)) {
      skipped += 1;
      continue;
    }

    // Trust gate: tainted, or evidence from an untrusted source → operator hold.
    // `none` (no resolvable source) takes the normal path, unless the view that
    // produced the proposal also showed untrusted records.
    const trust = evidenceTrust(db, p.sources, structuredSources);
    if (
      p.tainted === true ||
      trust === 'untrusted' ||
      (p.viewHadUntrusted === true && trust === 'none')
    ) {
      const { id } = insertBeliefCandidate(db, {
        topic,
        claim: p.claim.trim(),
        confidence: p.confidence ?? null,
        sourceEventId: firstExistingEventId(db, p.sources),
        provenance: 'third-party',
        hold: 'operator',
      });
      if (id === -1) skipped += 1;
      else held += 1;
      continue;
    }

    // Stage (human review) for high-stakes topics OR when this changes an
    // existing head (a contradiction with the current belief). Commit only a
    // genuinely-new neutral-topic belief.
    const contradictsHead = headClaim != null;
    const mustStage = topicStages(topic) || contradictsHead;

    if (mustStage) {
      insertBeliefCandidate(db, {
        topic,
        claim: p.claim.trim(),
        confidence: p.confidence ?? null,
        sourceEventId: firstExistingEventId(db, p.sources),
        provenance: 'inferred',
      });
      staged += 1;
    } else {
      believe(db, null, {
        topic,
        claim: p.claim.trim(),
        ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
        ...(p.sources ? { sources: p.sources } : {}),
        date,
      });
      committed += 1;
    }
  }
  return { committed, staged, held, skipped };
}
