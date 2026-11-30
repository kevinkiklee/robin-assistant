import { loadPolicies } from '../../kernel/config/load.ts';
import { isOfflineNetwork } from '../../lib/network-state.ts';
import { withTimeout } from '../../lib/with-timeout.ts';
import type { LLMDispatcher } from '../llm/dispatcher.ts';
import { LOCAL_VEC_DIMS } from './vec-local.ts';

/**
 * Which embedding index a query vector belongs to. The Gemini (3072-d, `events_vec`,
 * `correction_embeddings`) and local (1024-d, `events_vec_local`,
 * `correction_embeddings_local`) spaces come from different models and are never
 * comparable, so a vector always travels with its space.
 */
export type EmbedSpace = 'gemini' | 'local';

export interface QueryEmbedding {
  vec: number[];
  space: EmbedSpace;
}

/**
 * Cap on the local attempt after Gemini failed (online path only). A cold Ollama can
 * take seconds to load the model, and the auto-recall hook's whole budget is ~5 s; a
 * miss here just means lexical-only for this turn. The preferLocal (offline) path keeps
 * the dispatcher's normal embed timeout — there, the local model is the only option.
 */
export const LOCAL_FALLBACK_TIMEOUT_MS = 2000;

async function tryEmbed(
  llm: LLMDispatcher,
  space: EmbedSpace,
  text: string,
  timeoutMs?: number,
): Promise<QueryEmbedding | null> {
  try {
    // Gemini is called exactly as recall always called it (no options). The local
    // provider applies its query instruction prefix for kind 'query'.
    const call =
      space === 'gemini'
        ? llm.embed('embed', text)
        : llm.embed('embed-local', text, { kind: 'query' });
    const [vec] = await (timeoutMs
      ? withTimeout(call, timeoutMs, 'embedQueryForRecall local fallback')
      : call);
    if (!vec || vec.length === 0) return null;
    // A local vector of the wrong size (a misconfigured model) could only produce junk.
    if (space === 'local' && vec.length !== LOCAL_VEC_DIMS) return null;
    return { vec, space };
  } catch {
    // Includes the synchronous throw for an unassigned role.
    return null;
  }
}

export interface EmbedQueryOptions {
  /** Offline / unreachable: go straight to the local model. */
  preferLocal: boolean;
  /**
   * Embed in this space only, with no fallback — for callers whose results are only
   * meaningful in one space (the Gemini floor-calibration replay). Overrides preferLocal.
   */
  only?: EmbedSpace;
  /** Override LOCAL_FALLBACK_TIMEOUT_MS (tests). */
  localFallbackTimeoutMs?: number;
}

/**
 * Embed a recall query once, in the right space. `preferLocal` (offline, or the
 * network is unreachable) tries only the local model: a Gemini call would just wait
 * out its timeout. Otherwise Gemini first, then the local model (time-capped) if
 * Gemini fails. `only` pins one space. Returns null when every attempt fails (callers
 * go lexical-only). Never throws.
 */
export async function embedQueryForRecall(
  llm: LLMDispatcher,
  text: string,
  opts: EmbedQueryOptions,
): Promise<QueryEmbedding | null> {
  if (opts.only) return tryEmbed(llm, opts.only, text);
  if (opts.preferLocal) return tryEmbed(llm, 'local', text);
  return (
    (await tryEmbed(llm, 'gemini', text)) ??
    (await tryEmbed(llm, 'local', text, opts.localFallbackTimeoutMs ?? LOCAL_FALLBACK_TIMEOUT_MS))
  );
}

/**
 * Whether recall should go straight to the local space: the network policy is
 * `offline`, or an auto `unreachable` rule is active. Quiet-hours `local-only` alone
 * still has internet, so it stays on Gemini. Any policy read failure → false.
 */
export function recallPrefersLocal(userData: string): boolean {
  try {
    return isOfflineNetwork(loadPolicies(userData).network);
  } catch {
    return false;
  }
}
