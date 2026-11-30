import { estimateCostUsd, priceFor } from '../../agent/pricing.ts';
import { ProviderAuthError, ProviderLimitError } from './errors.ts';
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

export interface GoogleProviderConfig {
  apiKey: string;
  chatModel?: string;
  maxTokens?: number;
  embedModel?: string;
  embedDims?: number;
  capabilities?: LLMRole[];
  meta?: Partial<ProviderMeta>;
  /** Base URL override (mostly for tests). */
  baseUrl?: string;
  /**
   * Backoff sleeper. Defaults to a real exponential-backoff-with-jitter delay.
   * Inject a no-op (`async () => {}`) to make retry paths fast in tests.
   */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_CHAT_MODEL = 'gemini-3.8-flash';
const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const CACHE_READ_MULTIPLIER = 0.1;
const MAX_ATTEMPTS = 4;
const MAX_RETRY_AFTER_MS = 10_000;
const RETRY_STATUS = new Set([429, 500, 502, 503]);

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('google request aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('google request aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(Math.round(secs * 1000), MAX_RETRY_AFTER_MS);
  }
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) {
    return Math.min(Math.max(0, at - Date.now()), MAX_RETRY_AFTER_MS);
  }
  return undefined;
}

interface EmbedResponse {
  embedding?: { values?: number[] };
  embeddings?: Array<{ values?: number[] }>;
}

interface GenerateContentPart {
  text?: string;
  thought?: boolean;
}

interface GenerateContentCandidate {
  content?: {
    role?: string;
    parts?: GenerateContentPart[];
  };
  finishReason?: string;
}

interface GenerateContentResponse {
  candidates?: GenerateContentCandidate[];
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

export class GoogleProvider implements LLMProvider {
  readonly name = 'google';
  readonly locality: ProviderLocality = 'cloud';
  readonly billing: ProviderBilling = 'metered';
  readonly capabilities: Set<LLMRole>;
  readonly meta: ProviderMeta;
  private apiKey: string;
  private chatModel: string;
  private maxTokens: number;
  private embedModel: string;
  private embedDims: number;
  private baseUrl: string;
  private sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private hasCustomPricing: boolean;

  constructor(cfg: GoogleProviderConfig) {
    this.apiKey = cfg.apiKey;
    this.chatModel = cfg.chatModel ?? DEFAULT_CHAT_MODEL;
    this.maxTokens = cfg.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.embedModel = cfg.embedModel ?? 'gemini-embedding-2';
    this.embedDims = cfg.embedDims ?? 3072;
    this.baseUrl = cfg.baseUrl ?? 'https://generativelanguage.googleapis.com';
    this.sleep = cfg.sleep ?? defaultSleep;
    this.capabilities = new Set(
      cfg.capabilities ?? ['reasoning', 'summarize', 'classify', 'embed'],
    );
    const listPrice = priceFor(this.chatModel);
    this.hasCustomPricing =
      cfg.meta?.inputPricePerM !== undefined || cfg.meta?.outputPricePerM !== undefined;
    this.meta = {
      contextWindow: cfg.meta?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      inputPricePerM: cfg.meta?.inputPricePerM ?? listPrice.input,
      outputPricePerM: cfg.meta?.outputPricePerM ?? listPrice.output,
      avgLatencyMs: cfg.meta?.avgLatencyMs,
    };
  }

  async invoke(req: InvokeRequest): Promise<InvokeResult> {
    const start = Date.now();
    const systemParts: string[] = [];
    if (req.systemPrompt) systemParts.push(req.systemPrompt);

    const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
    for (const m of req.messages) {
      if (m.role === 'system') {
        systemParts.push(m.content);
      } else {
        contents.push({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        });
      }
    }

    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: req.maxTokens ?? this.maxTokens,
    };
    if (req.temperature !== undefined) {
      generationConfig.temperature = req.temperature;
    }
    if (req.outputSchema) {
      generationConfig.responseMimeType = 'application/json';
      generationConfig.responseJsonSchema = zodToCleanJsonSchema(req.outputSchema);
    }

    const body: Record<string, unknown> = {
      contents,
      generationConfig,
    };
    if (systemParts.length > 0) {
      body.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
    }

    const url = `${this.baseUrl}/v1beta/models/${this.chatModel}:generateContent`;
    const data = (await this.withTimeoutSignal(req.timeoutMs, (signal) =>
      this.request(url, body, signal),
    )) as GenerateContentResponse;

    if (data.promptFeedback?.blockReason) {
      const detail = data.promptFeedback.blockReasonMessage
        ? `: ${data.promptFeedback.blockReasonMessage}`
        : '';
      throw new Error(`google prompt blocked (${data.promptFeedback.blockReason})${detail}`);
    }

    const candidate = data.candidates?.[0];
    if (!candidate) {
      throw new Error('google generateContent returned no candidates');
    }

    const parts = candidate.content?.parts ?? [];
    const answerParts = parts.filter(
      (part) => part.thought !== true && typeof part.text === 'string',
    );
    const text = answerParts.map((part) => part.text as string).join('');
    if (answerParts.length === 0 || (!req.outputSchema && text.trim() === '')) {
      const reason = candidate.finishReason ? ` (finishReason: ${candidate.finishReason})` : '';
      throw new Error(`google generateContent returned empty candidate${reason}`);
    }

    const structured = req.outputSchema ? parseStructuredOutput(req.outputSchema, text) : undefined;

    const promptTokens = data.usageMetadata?.promptTokenCount ?? 0;
    const candidatesTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
    const thoughtsTokens = data.usageMetadata?.thoughtsTokenCount ?? 0;
    const cachedInputTokens = data.usageMetadata?.cachedContentTokenCount;
    const outputTokens = candidatesTokens + thoughtsTokens;
    const cached = cachedInputTokens ?? 0;
    const uncachedInputTokens = Math.max(0, promptTokens - cached);

    const costUsd = this.hasCustomPricing
      ? (uncachedInputTokens * this.meta.inputPricePerM +
          cached * this.meta.inputPricePerM * CACHE_READ_MULTIPLIER +
          outputTokens * this.meta.outputPricePerM) /
        1_000_000
      : estimateCostUsd(this.chatModel, {
          inputTokens: uncachedInputTokens,
          outputTokens,
          cacheReadTokens: cached,
        });

    return {
      text,
      ...(structured !== undefined ? { structured } : {}),
      usage: {
        inputTokens: promptTokens,
        outputTokens,
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      },
      costUsd,
      latencyMs: Date.now() - start,
      provider: this.name,
    };
  }

  async embed(text: string | string[], opts?: EmbedOptions): Promise<number[][]> {
    const inputs = Array.isArray(text) ? text : [text];

    if (Array.isArray(text)) {
      const url = `${this.baseUrl}/v1beta/models/${this.embedModel}:batchEmbedContents`;
      const body = {
        requests: inputs.map((t) => ({
          model: `models/${this.embedModel}`,
          content: { parts: [{ text: t }] },
          outputDimensionality: this.embedDims,
        })),
      };
      const data = (await this.withTimeoutSignal(opts?.timeoutMs, (signal) =>
        this.request(url, body, signal),
      )) as EmbedResponse;
      return (data.embeddings ?? []).map((e) => e.values ?? []);
    }

    const url = `${this.baseUrl}/v1beta/models/${this.embedModel}:embedContent`;
    const body = {
      model: `models/${this.embedModel}`,
      content: { parts: [{ text: inputs[0] }] },
      outputDimensionality: this.embedDims,
    };
    const data = (await this.withTimeoutSignal(opts?.timeoutMs, (signal) =>
      this.request(url, body, signal),
    )) as EmbedResponse;
    return [data.embedding?.values ?? []];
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
      () => controller.abort(new Error(`google request timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** POST JSON with retry/backoff on transient (429/5xx) statuses. */
  private async request(url: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    let lastStatus = 0;
    let lastText = '';
    let lastRetryAfterMs: number | undefined;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('google request aborted');
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (res.ok) return res.json();

      lastStatus = res.status;
      lastText = await res.text().catch(() => '');

      if (res.status === 401 || res.status === 403) {
        throw new ProviderAuthError('google', `${res.status}: ${lastText}`);
      }

      lastRetryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      if (!RETRY_STATUS.has(res.status) || attempt === MAX_ATTEMPTS - 1) break;

      // Respect Retry-After on 429 (capped at 10s); else exponential backoff with full jitter.
      const delayMs =
        res.status === 429 && lastRetryAfterMs !== undefined
          ? lastRetryAfterMs
          : Math.random() * 250 * 2 ** attempt;
      await this.sleep(delayMs, signal);
    }

    if (lastStatus === 429) {
      throw new ProviderLimitError('google', `${lastStatus}: ${lastText}`, lastRetryAfterMs);
    }
    throw new Error(`google ${lastStatus}: ${lastText}`);
  }
}
