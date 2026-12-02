import { loadPolicies } from '../../kernel/config/load.ts';
import type { Policies } from '../../kernel/config/schema.ts';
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
  model?: string;
}

/**
 * Cap on the local-first attempt when ONLINE (`policies.recall.preferLocal: true`).
 * Warm `qwen3-embedding:4b` answers in ~14 ms; if Ollama is cold-reloading or down,
 * trip at 400 ms and transparently fall back to Gemini instead of blocking ~1.4 s.
 */
export const LOCAL_ONLINE_TIMEOUT_MS = 400;

/**
 * Cap on the local attempt after Gemini failed (online path only). A cold Ollama can
 * take seconds to load the model, and the auto-recall hook's whole budget is ~5 s; a
 * miss here just means lexical-only for this turn. The true offline path keeps
 * the dispatcher's normal embed timeout — there, the local model is the only option.
 */
export const LOCAL_FALLBACK_TIMEOUT_MS = 2000;

export interface LocalRecallFloors {
  maxDistance: number;
  lexMaxDistance: number;
  sensitiveMaxDistance: number;
  correctionMinSim: number;
  habitMinSim: number;
  habitSensitiveMinSim: number;
}

const DEFAULT_LOCAL_RECALL_FLOORS: LocalRecallFloors = {
  maxDistance: 1.01,
  lexMaxDistance: 1.04,
  sensitiveMaxDistance: 0.98,
  correctionMinSim: 0.7,
  habitMinSim: 0.6,
  habitSensitiveMinSim: 0.78,
};

/**
 * Per-model local retrieval floors for `events_vec_local`,
 * `correction_embeddings_local`, and `habit_embeddings_local`.
 *
 * `qwen3-embedding:4b` calibrated via two-pool `recall-replay --compare` (1024-d,
 * `num_ctx: 4096`, int8 scale 580): auto distance floors `1.00 / 1.03 / 0.98`;
 * `correctionMinSim: 0.66` matches Gemini's false-positive prompt rate without
 * relaxing authoritative correction precision.
 */
export const LOCAL_RECALL_FLOORS: Record<string, LocalRecallFloors> = {
  'qwen3-embedding:0.6b': DEFAULT_LOCAL_RECALL_FLOORS,
  'qwen3-embedding:4b': {
    maxDistance: 1.0,
    lexMaxDistance: 1.03,
    sensitiveMaxDistance: 0.98,
    correctionMinSim: 0.66,
    habitMinSim: 0.6,
    habitSensitiveMinSim: 0.78,
  },
};

/** Return the local retrieval floors for `model`, falling back to `0.6b` defaults. */
export function localRecallFloorsFor(model?: string): LocalRecallFloors {
  if (model && Object.hasOwn(LOCAL_RECALL_FLOORS, model)) {
    return LOCAL_RECALL_FLOORS[model];
  }
  return DEFAULT_LOCAL_RECALL_FLOORS;
}

function safeEmbedModel(llm: LLMDispatcher, role: 'embed' | 'embed-local'): string | undefined {
  try {
    return typeof llm.getProvider === 'function' ? llm.getProvider(role).embedModelId : undefined;
  } catch {
    return undefined;
  }
}

async function tryEmbed(
  llm: LLMDispatcher,
  space: EmbedSpace,
  text: string,
  timeoutMs?: number,
): Promise<QueryEmbedding | null> {
  try {
    // Gemini is called exactly as recall always called it (no options). The local
    // provider applies its query instruction prefix for kind 'query'.
    const role = space === 'gemini' ? 'embed' : 'embed-local';
    const call =
      space === 'gemini'
        ? llm.embed('embed', text)
        : llm.embed('embed-local', text, {
            kind: 'query',
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
    const [vec] = await (timeoutMs
      ? withTimeout(call, timeoutMs, `embedQueryForRecall ${space}`)
      : call);
    if (!vec || vec.length === 0) return null;
    // A local vector of the wrong size (a misconfigured model) could only produce junk.
    if (space === 'local' && vec.length !== LOCAL_VEC_DIMS) return null;
    const model = safeEmbedModel(llm, role);
    return model ? { vec, space, model } : { vec, space };
  } catch {
    // Includes the synchronous throw for an unassigned role.
    return null;
  }
}

export interface EmbedQueryOptions {
  /** Local-first routing (online `policies.recall.preferLocal` or offline/unreachable). */
  preferLocal: boolean;
  /** True offline/unreachable mode: local only, no 400 ms cap, never calls Gemini. */
  offline?: boolean;
  /**
   * Embed in this space only, with no fallback — for callers whose results are only
   * meaningful in one space (the Gemini floor-calibration replay, or `--offline`). Overrides preferLocal.
   */
  only?: EmbedSpace;
  /** Override LOCAL_ONLINE_TIMEOUT_MS (tests). */
  localOnlineTimeoutMs?: number;
  /** Override LOCAL_FALLBACK_TIMEOUT_MS (tests). */
  localFallbackTimeoutMs?: number;
}

/**
 * Embed a recall query once, in the right space:
 * - `only`: pins one space with no fallback and no online timeout cap.
 * - `offline`: tries only the local model with the dispatcher's normal embed timeout (never Gemini).
 * - `preferLocal` (online): tries the local model capped at `LOCAL_ONLINE_TIMEOUT_MS` (400 ms),
 *   transparently falling back to Gemini on timeout or failure.
 * - otherwise (online Gemini-first): Gemini first, then time-capped local fallback.
 * Returns null when every attempt fails (callers go lexical-only). Never throws.
 */
export async function embedQueryForRecall(
  llm: LLMDispatcher,
  text: string,
  opts: EmbedQueryOptions,
): Promise<QueryEmbedding | null> {
  if (opts.only) return tryEmbed(llm, opts.only, text);
  if (opts.offline) return tryEmbed(llm, 'local', text);
  if (opts.preferLocal) {
    return (
      (await tryEmbed(llm, 'local', text, opts.localOnlineTimeoutMs ?? LOCAL_ONLINE_TIMEOUT_MS)) ??
      (await tryEmbed(llm, 'gemini', text))
    );
  }
  return (
    (await tryEmbed(llm, 'gemini', text)) ??
    (await tryEmbed(llm, 'local', text, opts.localFallbackTimeoutMs ?? LOCAL_FALLBACK_TIMEOUT_MS))
  );
}

/**
 * Pure policy evaluation for `recallPrefersLocal`, shared with callers that already loaded
 * `policies.yaml` (e.g. `auto-recall.ts`) to avoid duplicate disk reads.
 */
export function policiesPreferLocal(
  policies: Pick<Policies, 'network' | 'recall'>,
  surface?: 'auto' | 'manual',
): boolean {
  if (isOfflineNetwork(policies.network)) return true;
  if (policies.recall?.preferLocal) return true;
  if (surface === 'auto' && policies.recall?.autoPreferLocal) return true;
  return false;
}

/**
 * Whether recall should try the local space first: true when offline/unreachable,
 * `policies.recall.preferLocal` is enabled, or (`surface === 'auto'` and
 * `policies.recall.autoPreferLocal` is enabled). Any policy read failure → false.
 */
export function recallPrefersLocal(userData: string, surface?: 'auto' | 'manual'): boolean {
  try {
    return policiesPreferLocal(loadPolicies(userData), surface);
  } catch {
    return false;
  }
}

/**
 * Whether recall must stay strictly offline (no 400 ms cap, never call Gemini):
 * true only when the network policy is `offline` or an auto `unreachable` rule is active.
 */
export function recallIsOffline(userData: string): boolean {
  try {
    return isOfflineNetwork(loadPolicies(userData).network);
  } catch {
    return false;
  }
}
