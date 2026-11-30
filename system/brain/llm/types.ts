import type { ZodSchema } from 'zod';

export type LLMRole =
  | 'interactive'
  | 'agentic'
  | 'reasoning'
  | 'summarize'
  | 'classify'
  | 'embed'
  | 'embed-local'
  | 'rerank';

export interface ProviderMeta {
  contextWindow: number;
  inputPricePerM: number;
  outputPricePerM: number;
  avgLatencyMs?: number;
}

export interface Message {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface InvokeRequest {
  systemPrompt?: string;
  messages: Message[];
  tools?: ToolDef[];
  outputSchema?: ZodSchema;
  maxTokens?: number;
  temperature?: number;
  cacheable?: boolean;
  /**
   * Per-call invocation timeout (ms). Overrides the LLMDispatcher's default
   * ceiling for this single call. Use for handlers that want a tighter bound
   * than the platform default (e.g. biographer disambiguation at 60s vs the
   * 5-min dispatcher default). Falls back to the dispatcher default when
   * unset.
   */
  timeoutMs?: number;
  /**
   * The role this request was dispatched under. Set by `LLMDispatcher.invoke`
   * (callers never need to) so providers that share one instance across roles
   * can attribute spend per role — e.g. the claude-agent provider's ledger label.
   */
  role?: LLMRole;
}

export interface InvokeUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export interface InvokeResult {
  text: string;
  structured?: unknown;
  toolCalls?: ToolCall[];
  usage: InvokeUsage;
  costUsd: number;
  latencyMs: number;
  provider: string;
}

/** `kind` lets an embedder apply an asymmetric query prefix; providers that don't need it ignore it. */
export interface EmbedOptions {
  kind?: 'query' | 'document';
  /** Per-call embedding timeout (ms). Stamped by `LLMDispatcher.embed` from its default when omitted. */
  timeoutMs?: number;
}

export type ProviderLocality = 'local' | 'cloud';

export type ProviderBilling = 'local' | 'subscription' | 'metered';

export interface LLMProvider {
  readonly name: string;
  readonly capabilities: Set<LLMRole>;
  readonly meta: ProviderMeta;
  readonly locality?: ProviderLocality;
  readonly billing?: ProviderBilling;
  readonly embedModelId?: string;
  invoke(req: InvokeRequest): Promise<InvokeResult>;
  embed?(text: string | string[], opts?: EmbedOptions): Promise<number[][]>;
}

/** Locality defaults to `'cloud'` for legacy providers and test fakes that omit it. */
export function providerLocality(p: LLMProvider): ProviderLocality {
  return p.locality ?? 'cloud';
}

/** Billing defaults to `'metered'` so legacy test fakes preserve spend-cap behavior. */
export function providerBilling(p: LLMProvider): ProviderBilling {
  return p.billing ?? 'metered';
}
