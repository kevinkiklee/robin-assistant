import { ProviderAuthError, ProviderLimitError } from './errors.ts';
import { parseStructuredOutput, zodToCleanJsonSchema } from './schema-util.ts';
import type {
  InvokeRequest,
  InvokeResult,
  LLMProvider,
  LLMRole,
  ProviderBilling,
  ProviderLocality,
  ProviderMeta,
} from './types.ts';

const DEFAULT_BASE_URL = 'http://127.0.0.1:1234/v1';
const DEFAULT_CONTEXT_WINDOW = 32_768;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Returns true when `baseUrl` targets the local loopback interface
 * (`127.0.0.1`, `localhost`, `::1`, or `[::1]`).
 */
export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const { hostname } = new URL(baseUrl);
    return LOOPBACK_HOSTS.has(hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface OpenAICompatProviderConfig {
  baseUrl?: string;
  chatModel?: string;
  embedModel?: string;
  embedDims?: number;
  apiKey?: string;
  locality?: ProviderLocality;
  maxTokens?: number;
  capabilities?: LLMRole[];
  meta?: Partial<ProviderMeta>;
}

interface OpenAIChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

interface OpenAIEmbeddingResponse {
  data?: Array<{
    index?: number;
    embedding: number[];
  }>;
}

function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

function l2Normalize(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  return norm === 0 ? v : v.map((x) => x / norm);
}

function coerceInputString(item: string): string {
  const raw = item as unknown;
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    return Buffer.from(raw).toString('utf8');
  }
  return String(raw);
}

/**
 * OpenAI-compatible HTTP adapter for local servers (LM Studio, llama-server,
 * vLLM) and optional remote OpenAI-compatible endpoints.
 */
export class OpenAICompatProvider implements LLMProvider {
  readonly name = 'openai-compat';
  readonly locality: ProviderLocality;
  readonly billing: ProviderBilling;
  readonly capabilities: Set<LLMRole>;
  readonly meta: ProviderMeta;
  private baseUrl: string;
  private chatModel?: string;
  private embedModel?: string;
  private embedDims?: number;
  private apiKey?: string;
  private maxTokens?: number;

  /** The embedding model identifier (used by reindex to detect model changes). */
  get embedModelId(): string | undefined {
    return this.embedModel;
  }

  constructor(cfg: OpenAICompatProviderConfig = {}) {
    this.baseUrl = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.chatModel = cfg.chatModel;
    this.embedModel = cfg.embedModel;
    this.embedDims = cfg.embedDims;
    this.apiKey = cfg.apiKey;
    this.maxTokens = cfg.maxTokens;
    this.locality = cfg.locality ?? (isLoopbackBaseUrl(this.baseUrl) ? 'local' : 'cloud');
    this.billing = this.locality === 'local' ? 'local' : 'metered';
    const defaultCaps: LLMRole[] =
      this.locality === 'local'
        ? ['classify', 'summarize', 'reasoning', 'agentic', 'embed', 'embed-local']
        : ['classify', 'summarize', 'reasoning', 'agentic', 'embed'];
    this.capabilities = new Set(cfg.capabilities ?? defaultCaps);
    this.meta = {
      contextWindow: cfg.meta?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      inputPricePerM: cfg.meta?.inputPricePerM ?? 0,
      outputPricePerM: cfg.meta?.outputPricePerM ?? 0,
      avgLatencyMs: cfg.meta?.avgLatencyMs,
    };
  }

  async invoke(req: InvokeRequest): Promise<InvokeResult> {
    const start = Date.now();
    if (!this.chatModel) {
      throw new Error('OpenAICompatProvider: chatModel not configured');
    }

    const messages = req.systemPrompt
      ? [{ role: 'system' as const, content: req.systemPrompt }, ...req.messages]
      : req.messages;

    const body: Record<string, unknown> = {
      model: this.chatModel,
      messages,
    };
    const maxTokens = req.maxTokens ?? this.maxTokens;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.outputSchema) {
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'response',
          strict: false,
          schema: zodToCleanJsonSchema(req.outputSchema),
        },
      };
    }

    const data = (await this.postJson('/chat/completions', body, 'chat')) as OpenAIChatResponse;
    const text = data.choices?.[0]?.message?.content ?? '';
    const structured = req.outputSchema ? parseStructuredOutput(req.outputSchema, text) : undefined;

    const inputTokens = data.usage?.prompt_tokens ?? 0;
    const outputTokens = data.usage?.completion_tokens ?? 0;
    const cachedInputTokens = data.usage?.prompt_tokens_details?.cached_tokens;

    const costUsd =
      this.billing === 'local'
        ? 0
        : (inputTokens * this.meta.inputPricePerM + outputTokens * this.meta.outputPricePerM) /
          1_000_000;

    return {
      text,
      ...(structured !== undefined ? { structured } : {}),
      usage: {
        inputTokens,
        outputTokens,
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      },
      costUsd,
      latencyMs: Date.now() - start,
      provider: this.name,
    };
  }

  async embed(text: string | string[]): Promise<number[][]> {
    if (!this.embedModel) {
      throw new Error('OpenAICompatProvider: embedModel not configured');
    }

    const input = (Array.isArray(text) ? text : [text]).map(coerceInputString);
    const body: Record<string, unknown> = {
      model: this.embedModel,
      input,
      ...(this.embedDims ? { dimensions: this.embedDims } : {}),
    };

    const data = (await this.postJson('/embeddings', body, 'embed')) as OpenAIEmbeddingResponse;
    const items = (data.data ?? [])
      .map((item, pos) => ({ index: item.index ?? pos, embedding: item.embedding }))
      .sort((a, b) => a.index - b.index);
    return items.map((item) => l2Normalize(item.embedding));
  }

  private async postJson(
    path: string,
    body: Record<string, unknown>,
    op: 'chat' | 'embed',
  ): Promise<unknown> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    if (res.ok) return res.json();

    const detail = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      throw new ProviderAuthError(this.name, `${res.status}: ${detail}`);
    }
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      throw new ProviderLimitError(this.name, `${res.status}: ${detail}`, retryAfterMs);
    }
    throw new Error(`openai-compat ${op} ${res.status}: ${detail}`);
  }
}
