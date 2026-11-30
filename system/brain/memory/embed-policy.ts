import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { resolveUserDataDir } from '../../lib/paths.ts';

/**
 * Embed policy — which event kinds get a semantic (vector) embedding.
 *
 * recall() runs a brute-force vec0 KNN over EVERY embedded row (sqlite-vec has no
 * ANN index), so latency and storage scale linearly with the embedded corpus.
 * High-volume operational/log/integration records (ledger line items, media plays,
 * integration ticks, hook-receipts) add cost and noise to that scan while carrying
 * little semantic-recall value — they compete in nearest-neighbor space against
 * curated knowledge and beliefs.
 *
 * Denied kinds are still ingested as events and remain FTS-searchable via
 * events_content; only the vector embedding is skipped. Recall over them still
 * works lexically. Extension-specific denylist entries live in the gitignored
 * `user-data/config/cognition.yaml` under `no_embed_kinds:`.
 */

/** Built-in event kinds that must NOT be vectorized. (`*.tick` / `*.standings` handled separately.) */
export const CORE_NO_EMBED_KINDS: ReadonlySet<string> = new Set([
  // Operational acks / lifecycle — not memories.
  'invariant.check',
  'daemon.start',
  'daemon.shutdown',
  // High-frequency, low-recall-value built-in integration records.
  'integration.chrome.visit',
  'weather.current',
]);

/** Alias kept for callers referencing the built-in denylist. Use {@link noEmbedKinds} for the full merged set. */
export const NO_EMBED_KINDS: ReadonlySet<string> = CORE_NO_EMBED_KINDS;

let cachedExtra: string[] | null = null;
let testExtraOverride: string[] | null = null;

function readExtraNoEmbedKinds(): string[] {
  if (testExtraOverride !== null) return testExtraOverride;
  if (cachedExtra !== null) return cachedExtra;
  try {
    const file = join(resolveUserDataDir(), 'config', 'cognition.yaml');
    if (!existsSync(file)) {
      cachedExtra = [];
      return cachedExtra;
    }
    const raw = (parseYaml(readFileSync(file, 'utf8')) ?? {}) as Record<string, unknown>;
    const list = Array.isArray(raw.no_embed_kinds)
      ? raw.no_embed_kinds
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim())
      : [];
    cachedExtra = list;
    return cachedExtra;
  } catch (err) {
    if ((err as Error)?.name === 'LabIsolationError') throw err;
    return [];
  }
}

/** Tests only. Pass `null` to clear the override and reload from disk on next read. */
export function setExtraNoEmbedKindsForTests(kinds: string[] | null): void {
  testExtraOverride = kinds ? [...kinds] : null;
  if (kinds === null) cachedExtra = null;
}

/** Effective set of denied event kinds (built-in + `user-data/config/cognition.yaml` `no_embed_kinds`). */
export function noEmbedKinds(): ReadonlySet<string> {
  const extra = readExtraNoEmbedKinds();
  if (extra.length === 0) return CORE_NO_EMBED_KINDS;
  return new Set([...CORE_NO_EMBED_KINDS, ...extra]);
}

/** True when an event of `kind` should receive a vector embedding. */
export function shouldEmbed(kind: string): boolean {
  if (noEmbedKinds().has(kind)) return false;
  // Any integration heartbeat (`integration.tick`, `integration.finance_quote.tick`,
  // and any future `*.tick`) is a periodic ack, never recall-worthy. League-table
  // snapshots (`*.standings`) are telemetry read by kind, the same class.
  if (kind.endsWith('.tick') || kind.endsWith('.standings')) return false;
  return true;
}

/**
 * SQL predicate (+ bound params) selecting rows whose kind IS embeddable, for use
 * in the embedder eligibility query. `col` is the qualified kind column, e.g.
 * `e.kind`. Mirrors {@link shouldEmbed} so the embedder and the pure predicate
 * can never drift.
 */
export function embeddableKindSql(col = 'kind'): { sql: string; params: string[] } {
  const params = [...noEmbedKinds()];
  const placeholders = params.map(() => '?').join(',');
  return {
    sql: `(${col} NOT IN (${placeholders}) AND ${col} NOT LIKE '%.tick' AND ${col} NOT LIKE '%.standings')`,
    params,
  };
}

/**
 * SQL predicate (+ bound params) selecting rows whose kind is DENIED (the logical
 * inverse of {@link embeddableKindSql}). Used in `NOT EXISTS` eligibility clauses
 * and the noise-vector prune.
 */
export function deniedKindSql(col = 'kind'): { sql: string; params: string[] } {
  const params = [...noEmbedKinds()];
  const placeholders = params.map(() => '?').join(',');
  return {
    sql: `(${col} IN (${placeholders}) OR ${col} LIKE '%.tick' OR ${col} LIKE '%.standings')`,
    params,
  };
}
