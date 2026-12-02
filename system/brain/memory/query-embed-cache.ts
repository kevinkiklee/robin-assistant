import type { LLMDispatcher } from '../llm/dispatcher.ts';
import {
  type EmbedQueryOptions,
  type EmbedSpace,
  embedQueryForRecall,
  type QueryEmbedding,
} from './query-embed.ts';

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_TTL_MS = 15 * 60_000;

export interface QueryEmbedCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

interface CacheEntry {
  value: QueryEmbedding;
  expiresAt: number;
}

/**
 * Key a cached query embedding by `(space, model, trimmedText)` using a null-byte
 * separator so colons in Ollama tags (`qwen3-embedding:4b`) or queries never collide.
 */
export function embedCacheKey(
  space: EmbedSpace | 'auto',
  model: string | undefined,
  text: string,
): string {
  return `${space}\0${model ?? ''}\0${text.trim()}`;
}

/**
 * Bounded insertion-order LRU + TTL cache for query embeddings. Never stores `null`
 * failed embeddings or empty vectors.
 */
export class QueryEmbedCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(opts: QueryEmbedCacheOptions = {}) {
    this.maxEntries = Math.max(0, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.ttlMs = Math.max(0, opts.ttlMs ?? DEFAULT_TTL_MS);
    this.now = opts.now ?? Date.now;
  }

  get(key: string): QueryEmbedding | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh insertion-order LRU recency.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  set(key: string, value: QueryEmbedding): void {
    if (!value || !Array.isArray(value.vec) || value.vec.length === 0) return;
    if (this.maxEntries <= 0 || this.ttlMs <= 0) return;
    this.cache.delete(key);
    this.cache.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    const t = this.now();
    for (const [k, entry] of this.cache) {
      if (t >= entry.expiresAt) this.cache.delete(k);
    }
    return this.cache.size;
  }
}

function safeEmbedModel(llm: LLMDispatcher, space: EmbedSpace): string | undefined {
  try {
    const role = space === 'local' ? 'embed-local' : 'embed';
    return typeof llm.getProvider === 'function' ? llm.getProvider(role).embedModelId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a cached query embedding synchronously when warm, or launch `embedQueryForRecall`
 * immediately so synchronous FTS5 / Layer-1 work can overlap with embed I/O. Stores only
 * non-null embeddings under their actual `(res.space, model)` key and attaches `.catch(() => null)`
 * so synchronous errors before `await` never emit an unhandledRejection.
 */
export function startCachedQueryEmbed(
  llm: LLMDispatcher,
  text: string,
  opts: EmbedQueryOptions,
  cache?: QueryEmbedCache,
): { hit?: QueryEmbedding; promise?: Promise<QueryEmbedding | null> } {
  if (cache) {
    const targetSpace: EmbedSpace =
      opts.only ?? (opts.preferLocal || opts.offline ? 'local' : 'gemini');
    const targetModel = safeEmbedModel(llm, targetSpace);
    const cached = cache.get(embedCacheKey(targetSpace, targetModel, text));
    if (cached && (!opts.only || cached.space === opts.only)) {
      return { hit: cached };
    }
  }
  const promise = embedQueryForRecall(llm, text, opts)
    .then((res) => {
      if (res && cache) {
        try {
          cache.set(
            embedCacheKey(res.space, res.model ?? safeEmbedModel(llm, res.space), text),
            res,
          );
        } catch {
          // Cache write failure must never disrupt recall or reject.
        }
      }
      return res;
    })
    .catch(() => null);
  return { promise };
}
