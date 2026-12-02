import type { UsageLedger } from '../../agent/usage-ledger.ts';
import type { ProviderBaseConfig } from '../../kernel/config/schema.ts';
import { AgyProvider } from './agy.ts';
import { AnthropicProvider } from './anthropic.ts';
import { ClaudeAgentProvider } from './claude-agent.ts';
import { GoogleProvider } from './google.ts';
import { OllamaProvider } from './ollama.ts';
import { isLoopbackBaseUrl, OpenAICompatProvider } from './openai-compat.ts';
import type { LLMProvider, ProviderBilling, ProviderLocality } from './types.ts';

const DEFAULT_OPENAI_COMPAT_BASE_URL = 'http://127.0.0.1:1234/v1';

export interface ProviderBuildContext {
  role: string;
  isEmbedRole: boolean;
  env: NodeJS.ProcessEnv;
  /** Passed ONLY to subscription providers (`claude-agent`, `agy`). */
  ledger?: UsageLedger;
}

export interface ProviderRegistration {
  readonly name: string;
  readonly defaultLocality: ProviderLocality;
  readonly billing: ProviderBilling;
  readonly defaultApiKeyEnv?: string;
  readonly supportsEmbed: boolean;
  readonly resolveLocality?: (cfg: ProviderBaseConfig) => ProviderLocality;
  build(cfg: ProviderBaseConfig, ctx: ProviderBuildContext): LLMProvider;
}

export function isEmbedRole(role: string): boolean {
  return role === 'embed' || role === 'embed-local';
}

function resolveSecret(env: NodeJS.ProcessEnv, key?: string): string {
  if (!key) return '';
  const v = env[key];
  if (!v) throw new Error(`Required secret '${key}' is not set in environment`);
  return v;
}

const BUILTIN_PROVIDERS: readonly ProviderRegistration[] = [
  {
    name: 'claude-agent',
    defaultLocality: 'cloud',
    billing: 'subscription',
    supportsEmbed: false,
    build(cfg, ctx) {
      return new ClaudeAgentProvider({
        model: cfg.model ?? 'claude-haiku-5-5',
        ...(cfg.effort ? { effort: cfg.effort } : {}),
        ...(ctx.ledger ? { ledger: ctx.ledger } : {}),
      });
    },
  },
  {
    name: 'agy',
    defaultLocality: 'cloud',
    billing: 'subscription',
    supportsEmbed: false,
    build(cfg, ctx) {
      return new AgyProvider({
        ...(cfg.model ? { model: cfg.model } : {}),
        ...(cfg.effort ? { effort: cfg.effort } : {}),
        ...(cfg.binaryPath ? { binaryPath: cfg.binaryPath } : {}),
        ...(ctx.ledger ? { ledger: ctx.ledger } : {}),
      });
    },
  },
  {
    name: 'anthropic',
    defaultLocality: 'cloud',
    billing: 'metered',
    defaultApiKeyEnv: 'CLAUDE_API_KEY',
    supportsEmbed: false,
    build(cfg, ctx) {
      return new AnthropicProvider({
        apiKey: resolveSecret(ctx.env, cfg.apiKeyEnv ?? 'CLAUDE_API_KEY'),
        model: cfg.model,
        maxTokens: cfg.maxTokens,
      });
    },
  },
  {
    name: 'google',
    defaultLocality: 'cloud',
    billing: 'metered',
    defaultApiKeyEnv: 'GEMINI_API_KEY',
    supportsEmbed: true,
    build(cfg, ctx) {
      return new GoogleProvider({
        apiKey: resolveSecret(ctx.env, cfg.apiKeyEnv ?? 'GEMINI_API_KEY'),
        ...(ctx.isEmbedRole
          ? { embedModel: cfg.embedModel ?? cfg.model }
          : { chatModel: cfg.model, embedModel: cfg.embedModel }),
        ...(cfg.embedDims !== undefined ? { embedDims: cfg.embedDims } : {}),
        ...(cfg.maxTokens !== undefined ? { maxTokens: cfg.maxTokens } : {}),
        ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
      });
    },
  },
  {
    name: 'ollama',
    defaultLocality: 'local',
    billing: 'local',
    supportsEmbed: true,
    build(cfg) {
      return new OllamaProvider({
        baseUrl: cfg.baseUrl,
        chatModel: cfg.model ?? 'qwen3:8b',
        embedModel: cfg.embedModel ?? cfg.model,
        embedDims: cfg.embedDims,
        numCtx: cfg.numCtx,
        embedNumCtx: cfg.embedNumCtx,
        think: cfg.think,
      });
    },
  },
  {
    name: 'openai-compat',
    defaultLocality: 'local',
    billing: 'local',
    supportsEmbed: true,
    resolveLocality(cfg) {
      if (cfg.locality) return cfg.locality;
      return isLoopbackBaseUrl(cfg.baseUrl ?? DEFAULT_OPENAI_COMPAT_BASE_URL) ? 'local' : 'cloud';
    },
    build(cfg, ctx) {
      const apiKey = cfg.apiKeyEnv ? resolveSecret(ctx.env, cfg.apiKeyEnv) : undefined;
      return new OpenAICompatProvider({
        ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
        ...(ctx.isEmbedRole
          ? { embedModel: cfg.embedModel ?? cfg.model }
          : { chatModel: cfg.model, ...(cfg.embedModel ? { embedModel: cfg.embedModel } : {}) }),
        ...(cfg.embedDims !== undefined ? { embedDims: cfg.embedDims } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(cfg.locality ? { locality: cfg.locality } : {}),
        ...(cfg.maxTokens !== undefined ? { maxTokens: cfg.maxTokens } : {}),
      });
    },
  },
];

const REGISTRY = new Map<string, ProviderRegistration>(
  BUILTIN_PROVIDERS.map((entry) => [entry.name, entry]),
);

export function getProviderRegistration(name: string): ProviderRegistration | undefined {
  return REGISTRY.get(name);
}

export function listRegisteredProviders(): readonly ProviderRegistration[] {
  return BUILTIN_PROVIDERS;
}

/**
 * Determine the effective locality (`'local' | 'cloud'`) of a configured provider
 * without instantiating it or requiring API keys (used by validation and `robin doctor`).
 */
export function resolveConfiguredLocality(cfg: ProviderBaseConfig): ProviderLocality {
  const reg = REGISTRY.get(cfg.provider);
  if (!reg) return cfg.locality ?? 'cloud';
  if (reg.resolveLocality) return reg.resolveLocality(cfg);
  return reg.defaultLocality;
}
