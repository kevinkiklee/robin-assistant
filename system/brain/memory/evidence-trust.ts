/**
 * Evidence trust — is the evidence behind a proposed belief safe to commit
 * without operator review? Default-deny: an event counts as trusted only when
 * positively recognised (first-party by kind, an internal source Robin itself
 * writes, or a configured structured source). Everything else, including any
 * unknown source, is untrusted.
 */
import { loadPolicies } from '../../kernel/config/load.ts';
import { memoryPolicySchema } from '../../kernel/config/schema.ts';
import type { RobinDb } from './db.ts';
import { isFirstPartyKind } from './provenance.ts';

/**
 * `events.source` values Robin's own code writes for its own records. Never
 * add an integration name here. Not included on purpose: `docs` (ingested
 * document text), `cognition`, `invariant`, `sky`, `agent-runner` (alerts, not events).
 * `mcp` is excluded on purpose: the MCP `remember` tool writes it for local, agent
 * and remote callers alike and the event does not say which, so it stays untrusted
 * until a later change tags the caller.
 */
export const INTERNAL_SOURCES: ReadonlySet<string> = new Set([
  'capture',
  'dream',
  'biographer',
  'belief',
  'daemon',
  'maintenance',
  'recommendation-linker',
  'entity-hygiene',
  'topic-hygiene',
]);

/**
 * A caller-supplied `source` that would classify as trusted: an internal source
 * or a configured structured source. MCP write tools refuse these so a caller
 * cannot forge trusted evidence; in-process `ingest()` is not guarded.
 */
export function reservedTrustedSource(
  source: string | undefined,
  structuredSources: readonly string[],
): string | null {
  if (!source) return null;
  const s = source.trim();
  return INTERNAL_SOURCES.has(s) || structuredSources.includes(s) ? s : null;
}

/**
 * The configured `memory.structuredSources`; the schema default when there is no
 * user-data dir (tests) or policies.yaml is unreadable, so the guard never opens up.
 */
export function structuredSourcesFor(userData: string | undefined): readonly string[] {
  const fallback = memoryPolicySchema.parse({}).structuredSources;
  if (!userData) return fallback;
  try {
    return loadPolicies(userData).memory.structuredSources;
  } catch {
    return fallback;
  }
}

/** The MCP refusal for a write whose caller-supplied `source` is reserved. */
export function reservedSourceRefusal(source: string): {
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
} {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `Refused: source '${source}' is reserved for Robin's own records and structured feeds. Use a different source label.`,
      },
    ],
  };
}

export type EvidenceTrust = 'trusted' | 'untrusted' | 'none';

/**
 * Classify the events a belief cites. `none` when no id resolves to an event;
 * `untrusted` when any resolved event is not positively trusted; else `trusted`.
 */
export function evidenceTrust(
  db: RobinDb,
  eventIds: number[] | undefined,
  structuredSources: readonly string[],
): EvidenceTrust {
  const ids = [...new Set((eventIds ?? []).filter((n) => Number.isInteger(n)))];
  if (ids.length === 0) return 'none';
  const structured = new Set(structuredSources);
  const stmt = db.prepare('SELECT kind, source FROM events WHERE id = ?');
  let resolved = 0;
  for (const id of ids) {
    const row = stmt.get(id) as { kind: string; source: string } | undefined;
    if (!row) continue;
    resolved++;
    if (isFirstPartyKind(row.kind)) continue;
    if (INTERNAL_SOURCES.has(row.source)) continue;
    if (structured.has(row.source)) continue;
    return 'untrusted';
  }
  return resolved === 0 ? 'none' : 'trusted';
}
