import { isHoldVerdict } from './store.ts';
import type { Recommendation } from './types.ts';

/**
 * The calibration summary over a ledger. The acted-rate covers ACT-type advice only
 * (buy/try/other/no verdict): resolved = acted + expired + declined; `actedRate` =
 * acted / resolved (null when none resolved); `byDomain` carries per-domain
 * acted-vs-resolved counts, sorted by resolved desc then domain name.
 *
 * Hold-type advice (skip/avoid/wait) is excluded from that denominator (audit
 * 2026-10-02): following it means NOT acting, so counting it there made good "don't buy"
 * advice read as advice that didn't land. It gets its own tally — `held` (window passed,
 * nothing contrary), `contrary` (declined: the operator did it anyway), `lapsed` (expired under
 * the pre-2026-10 rule, before `held` existed). `superseded`/`suppressed` are in neither.
 *
 * The one copy: the `robin recommendations` CLI, the dream digest and the brief's
 * attention feedback all read it.
 */
export interface RecommendationsCalibration {
  /** Every open rec (act- and hold-type). */
  open: number;
  acted: number;
  expired: number;
  declined: number;
  /** acted / (acted + expired + declined) over act-type recs; null when none resolved. */
  actedRate: number | null;
  byDomain: Array<{ domain: string; acted: number; resolved: number }>;
  /** Hold-type (skip/avoid/wait) outcomes — never in the acted-rate. */
  hold: { held: number; contrary: number; lapsed: number; open: number };
  /** Recs logged past the per-session daily cap. */
  suppressed: number;
}

/** Compute the calibration over a list of recommendations. */
export function calibrate(recs: Recommendation[]): RecommendationsCalibration {
  let open = 0;
  let acted = 0;
  let expired = 0;
  let declined = 0;
  let suppressed = 0;
  const hold = { held: 0, contrary: 0, lapsed: 0, open: 0 };
  // Per-domain acted-vs-resolved tally (only domains with ≥1 resolved rec are emitted).
  const domainTally = new Map<string, { acted: number; resolved: number }>();
  for (const r of recs) {
    if (r.status === 'open') open += 1;
    if (r.status === 'suppressed') suppressed += 1;
    if (isHoldVerdict(r.verdict)) {
      if (r.status === 'held') hold.held += 1;
      else if (r.status === 'declined') hold.contrary += 1;
      else if (r.status === 'expired') hold.lapsed += 1;
      else if (r.status === 'open') hold.open += 1;
      continue;
    }
    if (r.status === 'acted') acted += 1;
    else if (r.status === 'expired') expired += 1;
    else if (r.status === 'declined') declined += 1;
    // Resolved = a terminal acted/expired/declined outcome (the calibration denominator).
    const isActed = r.status === 'acted';
    const isResolved = isActed || r.status === 'expired' || r.status === 'declined';
    if (isResolved) {
      const slot = domainTally.get(r.domain) ?? { acted: 0, resolved: 0 };
      slot.resolved += 1;
      if (isActed) slot.acted += 1;
      domainTally.set(r.domain, slot);
    }
  }
  const resolvedTotal = acted + expired + declined;
  const byDomain = [...domainTally.entries()]
    .map(([domain, t]) => ({ domain, acted: t.acted, resolved: t.resolved }))
    .sort((a, b) => b.resolved - a.resolved || a.domain.localeCompare(b.domain));
  return {
    open,
    acted,
    expired,
    declined,
    actedRate: resolvedTotal > 0 ? acted / resolvedTotal : null,
    byDomain,
    hold,
    suppressed,
  };
}

/**
 * Attention feedback (pure): the domains whose advice is rarely acted on get `lowCap`
 * brief slots. A domain qualifies with `resolved >= minResolved` and
 * `acted/resolved < lowRatio * cal.actedRate`. Empty when `actedRate` is null; a domain
 * absent from the result keeps the ranker's normal per-domain cap.
 */
export function domainCaps(
  cal: RecommendationsCalibration,
  o: { minResolved: number; lowRatio: number; lowCap: number },
): Record<string, number> {
  const caps: Record<string, number> = {};
  if (cal.actedRate == null) return caps;
  for (const d of cal.byDomain) {
    if (d.resolved >= o.minResolved && d.acted / d.resolved < o.lowRatio * cal.actedRate) {
      caps[d.domain] = o.lowCap;
    }
  }
  return caps;
}
