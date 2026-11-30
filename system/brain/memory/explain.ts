import { recallBelief } from './belief.ts';
import type { RobinDb } from './db.ts';
import type { WriteOrigin } from './origin.ts';
import { parseKept } from './recall-outcome.ts';

export type ExplainType = 'recall' | 'belief' | 'recommendation' | 'habit';

export interface ExplainOptions {
  /** Where the request came from. Anything but `'local'` (including absent) is
   *  treated as untrusted: held candidate text is withheld. */
  origin?: WriteOrigin;
}

const MAX_SNIPPET = 80;
const MAX_LISTED = 8;
const MAX_SUPERSEDED = 5;
const GONE = 'source no longer stored';
const HELD = 'held for operator review';

/** Stored text is data, never instructions: one line, no control/format chars, clipped. */
function oneLine(text: string | null | undefined, max = MAX_SNIPPET): string {
  // Strip control/format chars first; a whitespace control (newline, tab) becomes a
  // space so words stay apart. Then collapse whitespace and trim.
  const clean = (text ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (/\s/.test(c) ? ' ' : ''))
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : clean;
}

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function idList(raw: string | null | undefined): number[] {
  const v = parseJson(raw);
  return Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : [];
}

interface EventRow {
  kind: string;
  ts: string;
  payload: string;
  body: string | null;
}

/** `kind · date · title-or-snippet`, or the purged-source notice. */
function describeEvent(db: RobinDb, id: number | null | undefined): string {
  if (id == null) return GONE;
  const row = db
    .prepare(
      `SELECT e.kind AS kind, e.ts AS ts, e.payload AS payload, c.body AS body
         FROM events e LEFT JOIN events_content c ON c.id = e.content_ref WHERE e.id = ?`,
    )
    .get(id) as EventRow | undefined;
  if (!row) return GONE;
  const payload = parseJson(row.payload);
  let title = '';
  if (payload && typeof payload === 'object') {
    const p = payload as Record<string, unknown>;
    for (const key of ['title', 'name', 'subject', 'summary']) {
      if (typeof p[key] === 'string' && p[key].trim()) {
        title = p[key] as string;
        break;
      }
    }
  }
  return `${oneLine(row.kind)} · ${row.ts.slice(0, 10)} · ${oneLine(title || row.body)}`;
}

/** Up to 8 event lines under a label, then a `(+N more)` line. */
function eventLines(db: RobinDb, label: string, ids: number[]): string[] {
  if (ids.length === 0) return [];
  const lines = [`${label}:`];
  for (const id of ids.slice(0, MAX_LISTED)) lines.push(`  #${id} ${describeEvent(db, id)}`);
  if (ids.length > MAX_LISTED) lines.push(`  (+${ids.length - MAX_LISTED} more)`);
  return lines;
}

interface CandidateRow {
  id: number;
  claim: string;
  hold: string | null;
}

function candidateText(c: CandidateRow, opts: ExplainOptions): string {
  return c.hold === 'operator' && opts.origin !== 'local' ? HELD : oneLine(c.claim);
}

function nothing(type: string, ref: string): string {
  return `nothing found for ${oneLine(type)} "${oneLine(ref)}"`;
}

function explainRecall(db: RobinDb, ref: string): string {
  const row = (
    ref === 'last'
      ? db.prepare(`SELECT * FROM recall_log ORDER BY ts DESC, id DESC LIMIT 1`).get()
      : db
          .prepare(
            `SELECT * FROM recall_log WHERE session_id = ? ORDER BY ts DESC, id DESC LIMIT 1`,
          )
          .get(ref)
  ) as
    | {
        ts: string;
        result_count: number;
        outcome: string;
        top_score: number | null;
        session_id: string | null;
        injected_content_ids: string | null;
        kept_json: string | null;
        source: string | null;
        space: string | null;
      }
    | undefined;
  if (!row) return nothing('recall', ref);
  const header = [
    `recall · ${row.ts}`,
    row.session_id ? `session ${oneLine(row.session_id)}` : null,
    row.source ? oneLine(row.source) : null,
    `${row.result_count} results`,
    row.outcome ? oneLine(row.outcome) : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const lines = [header];
  const kept = parseKept(row.kept_json);
  if (kept) {
    const n = (v: unknown) => (Array.isArray(v) ? v.length : typeof v === 'number' ? v : 0);
    lines.push(
      `kept: docs ${n(kept.docs)}, snippets ${n(kept.snippets)}, corrections ${n(kept.corrections)}, habits ${n(kept.habits)}, loops ${n(kept.loops)}`,
    );
  }
  const ids = idList(row.injected_content_ids);
  lines.push(...(ids.length ? eventLines(db, 'injected', ids) : ['injected: none']));
  return lines.join('\n');
}

function explainBelief(db: RobinDb, ref: string, opts: ExplainOptions): string {
  let topic = ref;
  let eventId: number | null = null;
  if (/^\d+$/.test(ref)) {
    const ev = db
      .prepare(
        `SELECT json_extract(payload,'$.topic') AS topic FROM events WHERE id = ? AND kind = 'belief.update'`,
      )
      .get(Number(ref)) as { topic: string | null } | undefined;
    if (ev?.topic) {
      topic = ev.topic;
      eventId = Number(ref);
    }
  }
  const history = recallBelief(db, { topic, history: true });
  if (!Array.isArray(history) || history.length === 0) return nothing('belief', ref);
  const rec = eventId == null ? history[0] : history.find((b) => b.eventId === eventId);
  if (!rec) return nothing('belief', ref);

  const lines = [
    `belief "${oneLine(rec.topic)}" · event #${rec.eventId} · ${rec.ts.slice(0, 10)}${rec.retracted ? ' · retracted' : ''}`,
    `claim: ${oneLine(rec.claim)}`,
    `confidence ${rec.confidence ?? 'unknown'} · provenance ${rec.provenance}${rec.verifiedAt ? ` · verified ${rec.verifiedAt.slice(0, 10)}` : ''}`,
    ...eventLines(db, 'sources', rec.sources),
  ];

  const byId = new Map(history.map((b) => [b.eventId, b]));
  const older: string[] = [];
  const seen = new Set<number>([rec.eventId]);
  for (let next = rec.supersedes; next != null && older.length < MAX_SUPERSEDED; ) {
    const prev = byId.get(next);
    if (!prev || seen.has(prev.eventId)) break;
    seen.add(prev.eventId);
    older.push(`  #${prev.eventId} ${prev.ts.slice(0, 10)} · ${oneLine(prev.claim)}`);
    next = prev.supersedes;
  }
  if (older.length) lines.push('superseded:', ...older);

  const cands = db
    .prepare(
      `SELECT id, claim, hold FROM belief_candidates WHERE topic = ? AND status = 'promoted' ORDER BY id DESC`,
    )
    .all(rec.topic) as CandidateRow[];
  const promoted = cands.find((c) => c.claim.trim() === rec.claim.trim());
  if (promoted)
    lines.push(`promoted from candidate #${promoted.id}: ${candidateText(promoted, opts)}`);
  return lines.join('\n');
}

function explainRecommendation(db: RobinDb, ref: string): string {
  if (!/^\d+$/.test(ref)) return nothing('recommendation', ref);
  const r = db.prepare(`SELECT * FROM recommendations WHERE id = ?`).get(Number(ref)) as
    | {
        id: number;
        subject: string;
        claim: string;
        status: string;
        kind: string | null;
        evidence: string | null;
        source_event_id: number | null;
        action_event_id: number | null;
      }
    | undefined;
  if (!r) return nothing('recommendation', ref);
  return [
    `recommendation #${r.id} · ${oneLine(r.subject)} · status ${oneLine(r.status)} · kind ${oneLine(r.kind ?? 'rec')}`,
    `claim: ${oneLine(r.claim)}`,
    `made from: ${describeEvent(db, r.source_event_id)}`,
    `evidence: ${r.evidence ? oneLine(r.evidence) : 'none recorded'}`,
    `action: ${r.action_event_id == null ? 'none linked' : describeEvent(db, r.action_event_id)}`,
  ].join('\n');
}

function explainHabit(db: RobinDb, ref: string, opts: ExplainOptions): string {
  if (!/^\d+$/.test(ref)) return nothing('habit', ref);
  const h = db.prepare(`SELECT * FROM habits WHERE id = ?`).get(Number(ref)) as
    | {
        id: number;
        statement: string;
        status: string;
        confidence: number;
        support_count: number;
        evidence_event_ids: string | null;
        evidence_summary: string | null;
        graduated_belief_id: number | null;
      }
    | undefined;
  if (!h) return nothing('habit', ref);
  const lines = [
    `habit #${h.id} · ${oneLine(h.statement)} · status ${oneLine(h.status)} · confidence ${h.confidence} · support ${h.support_count}`,
    `evidence summary: ${h.evidence_summary ? oneLine(h.evidence_summary) : 'none recorded'}`,
    ...eventLines(db, 'evidence events', idList(h.evidence_event_ids)),
  ];
  if (h.graduated_belief_id != null) {
    const c = db
      .prepare(`SELECT id, claim, hold FROM belief_candidates WHERE id = ?`)
      .get(h.graduated_belief_id) as CandidateRow | undefined;
    if (c) lines.push(`graduated to candidate #${c.id}: ${candidateText(c, opts)}`);
  }
  return lines.join('\n');
}

/** Read-only, compact account of where a piece of memory came from. */
export function explain(
  db: RobinDb,
  type: ExplainType,
  ref: string,
  opts: ExplainOptions = {},
): string {
  const key = ref.trim();
  switch (type) {
    case 'recall':
      return explainRecall(db, key);
    case 'belief':
      return explainBelief(db, key, opts);
    case 'recommendation':
      return explainRecommendation(db, key);
    case 'habit':
      return explainHabit(db, key, opts);
    default:
      return nothing(String(type), key);
  }
}
