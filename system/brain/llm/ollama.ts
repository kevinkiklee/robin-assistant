import { parseStructuredOutput, zodToCleanJsonSchema } from './schema-util.ts';
import type {
  EmbedOptions,
  InvokeRequest,
  InvokeResult,
  LLMProvider,
  LLMRole,
  ProviderBilling,
  ProviderLocality,
  ProviderMeta,
} from './types.ts';

/** Qwen3-Embedding is instruction-aware: queries (not documents) carry this task prefix. */
export const QWEN3_EMBED_QUERY_PREFIX =
  'Instruct: Given a question, retrieve personal memory notes that answer it\nQuery: ';

/** Default `num_ctx` sent to `/api/embed` so Ollama doesn't allocate a huge default KV/buffer. */
export const DEFAULT_OLLAMA_EMBED_NUM_CTX = 4096;

export interface OllamaProviderConfig {
  baseUrl?: string;
  chatModel: string;
  embedModel?: string;
  /** Matryoshka output size sent as `dimensions` to /api/embed. Omit for the model's native size. */
  embedDims?: number;
  capabilities?: LLMRole[];
  meta?: Partial<ProviderMeta>;
  /** Cap the context window (Ollama `num_ctx`). Omit to use the model default. */
  numCtx?: number;
  /** Cap `/api/embed` context window (`options.num_ctx`). Defaults to `numCtx` or 4096. */
  embedNumCtx?: number;
  /** Toggle qwen3.x thinking mode (Ollama `think`). false = skip reasoning phase. */
  think?: boolean;
}

export class OllamaProvider implements LLMProvider {
  readonly name = 'ollama';
  readonly locality: ProviderLocality = 'local';
  readonly billing: ProviderBilling = 'local';
  readonly capabilities: Set<LLMRole>;
  readonly meta: ProviderMeta;
  private baseUrl: string;
  private chatModel: string;
  private embedModel?: string;
  private embedDims?: number;
  private numCtx?: number;
  private embedNumCtx: number;
  private think?: boolean;

  /** The embedding model tag (used to detect a local-index model change). */
  get embedModelId(): string | undefined {
    return this.embedModel;
  }

  constructor(cfg: OllamaProviderConfig) {
    this.baseUrl = cfg.baseUrl ?? 'http://127.0.0.1:11434';
    this.chatModel = cfg.chatModel;
    this.embedModel = cfg.embedModel;
    this.embedDims = cfg.embedDims;
    this.numCtx = cfg.numCtx;
    this.embedNumCtx = cfg.embedNumCtx ?? cfg.numCtx ?? DEFAULT_OLLAMA_EMBED_NUM_CTX;
    this.think = cfg.think;
    this.capabilities = new Set(
      cfg.capabilities ?? ['classify', 'summarize', 'reasoning', 'agentic', 'embed', 'embed-local'],
    );
    this.meta = {
      contextWindow: cfg.meta?.contextWindow ?? 32_768,
      inputPricePerM: 0,
      outputPricePerM: 0,
      avgLatencyMs: cfg.meta?.avgLatencyMs,
    };
  }

  async invoke(req: InvokeRequest): Promise<InvokeResult> {
    const start = Date.now();
    const messages = req.systemPrompt
      ? [{ role: 'system' as const, content: req.systemPrompt }, ...req.messages]
      : req.messages;
    const options: Record<string, unknown> = {
      temperature: req.temperature ?? 0.2,
      num_predict: req.maxTokens,
    };
    if (this.numCtx !== undefined) options.num_ctx = this.numCtx;
    const body: Record<string, unknown> = {
      model: this.chatModel,
      messages,
      stream: false,
      options,
    };
    if (this.think !== undefined) body.think = this.think;
    if (req.outputSchema) {
      body.format = zodToCleanJsonSchema(req.outputSchema);
    }
    const data = await this.withTimeoutSignal(req.timeoutMs, async (signal) => {
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) throw new Error(`ollama chat ${res.status}: ${await res.text()}`);
      return (await res.json()) as {
        message?: { content?: string };
        prompt_eval_count?: number;
        eval_count?: number;
      };
    });
    const text = data.message?.content ?? '';
    const structured = req.outputSchema ? parseStructuredOutput(req.outputSchema, text) : undefined;
    return {
      text,
      ...(structured !== undefined ? { structured } : {}),
      usage: { inputTokens: data.prompt_eval_count ?? 0, outputTokens: data.eval_count ?? 0 },
      costUsd: 0,
      latencyMs: Date.now() - start,
      provider: this.name,
    };
  }

  async embed(text: string | string[], opts?: EmbedOptions): Promise<number[][]> {
    if (!this.embedModel) throw new Error('OllamaProvider: embedModel not configured');
    const prefix =
      opts?.kind === 'query' && this.embedModel.startsWith('qwen3-embedding')
        ? QWEN3_EMBED_QUERY_PREFIX
        : '';
    const input = (Array.isArray(text) ? text : [text]).map((item) => {
      // Defense-in-depth: Ollama's `input` entries are Go strings. A non-string (e.g. a Buffer
      // read back from a BLOB-affinity body row) would serialize to an object and be rejected
      // with a cryptic `400: cannot unmarshal object`. `item` is typed `string`; widen to
      // `unknown` so the runtime guard can narrow it.
      const raw = item as unknown;
      const s =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw) || raw instanceof Uint8Array
            ? Buffer.from(raw).toString('utf8')
            : String(raw);
      return prefix + s;
    });
    const body: Record<string, unknown> = {
      model: this.embedModel,
      input,
      options: { num_ctx: this.embedNumCtx },
    };
    if (this.embedDims !== undefined) body.dimensions = this.embedDims;
    const data = await this.withTimeoutSignal(opts?.timeoutMs, async (signal) => {
      const res = await fetch(`${this.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) throw new Error(`ollama embed ${res.status}: ${await res.text()}`);
      return (await res.json()) as { embeddings: number[][] };
    });
    return data.embeddings.map(l2Normalize);
  }

  private async withTimeoutSignal<T>(
    timeoutMs: number | undefined,
    fn: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return fn(undefined);
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`ollama request timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}

function l2Normalize(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  return norm === 0 ? v : v.map((x) => x / norm);
}
