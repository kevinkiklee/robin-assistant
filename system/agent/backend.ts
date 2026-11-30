import type { AgentBackendId, Policies } from '../kernel/config/schema.ts';
import { agyAgentBackend } from './backends/agy.ts';
import { claudeAgentBackend } from './backends/claude.ts';
import type { ChainDeps } from './credentials/chain.ts';
import type { CallClass } from './credentials/select.ts';
import type { mcpServersForRun } from './mcp-servers.ts';
import type { RunSdkInput, runSdk } from './sdk.ts';

export type BackendLocality = 'cloud' | 'local';
export type BackendRunStatus = 'success' | 'max_turns' | 'max_budget' | 'denied' | 'error';
export type AgentSurface = 'agentic-on-demand' | 'agentic-autonomous';

export interface BackendRunInput {
  goal: string;
  cwd: string;
  allowedTools: string[];
  disallowedTools?: string[];
  permissionMode: 'plan' | 'default' | 'acceptEdits';
  maxTurns: number;
  timeoutMs: number;
  maxBudgetUsd: number;
  model?: string;
  effort?: RunSdkInput['effort'];
  outputFormat?: unknown;
  sandbox?: unknown;
  mcpServers?: Record<string, unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: SDK canUseTool callback type is internal to the SDK
  canUseTool?: any;
  loadProjectSettings?: boolean;
  enableFileCheckpointing?: boolean;
  label?: string;
  surface: AgentSurface;
}

export interface BackendRunContext {
  abortSignal: AbortSignal;
  onMessage: (m: unknown) => void;
  callClass: CallClass;
  userDataDir?: string;
  repoRoot?: string;
  mcpServersForRun?: typeof mcpServersForRun;
  runSdk?: typeof runSdk;
  chain?: ChainDeps;
}

export interface BackendRunResult {
  status: BackendRunStatus;
  text: string;
  structured?: unknown;
  turns: number;
  costUsd: number;
  costEstimated?: boolean;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
  raw: unknown;
  limitHit: boolean;
  deferred?: boolean;
  stopped?: boolean;
  toolUsed: boolean;
}

export interface AgentBackend {
  readonly id: AgentBackendId;
  readonly locality: BackendLocality;
  readonly defaultModel: string;
  run(input: BackendRunInput, ctx: BackendRunContext): Promise<BackendRunResult>;
}

export interface AgentRoute {
  backend: AgentBackendId;
  fallbackBackend?: AgentBackendId;
  model?: string;
  effort?: RunSdkInput['effort'];
}

/**
 * Resolve the effective backend, fallback backend, model, and effort for a run
 * by layering call overrides > per-handler policy overrides > global agent policy.
 */
export function resolveAgentRoute(
  policies: Pick<Policies, 'agent'> | undefined,
  handlerId: string | undefined,
  overrides?: { backend?: AgentBackendId; model?: string; effort?: RunSdkInput['effort'] },
): AgentRoute {
  const agentCfg = policies?.agent;
  const handlerCfg = handlerId ? agentCfg?.handlers?.[handlerId] : undefined;
  const configuredBackend: AgentBackendId = handlerCfg?.backend ?? agentCfg?.backend ?? 'claude';
  const backend: AgentBackendId = overrides?.backend ?? configuredBackend;

  const rawFallback = handlerCfg?.fallback_backend ?? agentCfg?.fallback_backend;
  const fallbackBackend = rawFallback && rawFallback !== backend ? rawFallback : undefined;

  const switchedBackend =
    overrides?.backend !== undefined && overrides.backend !== configuredBackend;
  const model = overrides?.model ?? (switchedBackend ? undefined : handlerCfg?.model);
  const effort = overrides?.effort ?? handlerCfg?.effort;

  return {
    backend,
    ...(fallbackBackend !== undefined ? { fallbackBackend } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

const BACKENDS = new Map<AgentBackendId, AgentBackend>();

/** Register an agent backend implementation under its `id`. */
export function registerAgentBackend(backend: AgentBackend): void {
  BACKENDS.set(backend.id, backend);
}

/** Look up an agent backend by `id`, checking per-call test `overrides` first. */
export function getAgentBackend(
  id: AgentBackendId,
  overrides?: Partial<Record<AgentBackendId, AgentBackend>>,
): AgentBackend {
  const backend = overrides?.[id] ?? BACKENDS.get(id);
  if (!backend) {
    throw new Error(`Unknown agent backend: ${id}`);
  }
  return backend;
}

registerAgentBackend(claudeAgentBackend);
registerAgentBackend(agyAgentBackend);
