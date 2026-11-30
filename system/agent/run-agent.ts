import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentBackendId, Policies } from '../kernel/config/schema.ts';
import { isOfflineNetwork } from '../lib/network-state.ts';
import {
  type AgentBackend,
  type AgentSurface,
  type BackendRunContext,
  type BackendRunInput,
  type BackendRunResult,
  type BackendRunStatus,
  getAgentBackend,
  resolveAgentRoute,
} from './backend.ts';
import type { ChainDeps } from './credentials/chain.ts';
import type { CallClass } from './credentials/select.ts';
import { mcpServersForRun as realMcpServersForRun } from './mcp-servers.ts';
import type { RunSdkInput, runSdk as realRunSdk } from './sdk.ts';
import type { UsageLedger } from './usage-ledger.ts';

export type { AgentSurface };

export interface RunAgentInput {
  surface: AgentSurface;
  goal: string;
  cwd: string;
  allowedTools: string[];
  /** Tools to deny even if otherwise available. `allowedTools` does not gate
   * builtins (Read/Write/Edit/Bash), so a read-only run passes the write builtins
   * here (e.g. `['Write','Edit','MultiEdit','NotebookEdit','Bash','KillBash']`). */
  disallowedTools?: string[];
  permissionMode: 'plan' | 'default' | 'acceptEdits';
  maxTurns: number;
  timeoutMs: number;
  maxBudgetUsd: number;
  mcpServers?: Record<string, unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: SDK canUseTool callback type is internal to the SDK
  canUseTool?: any;
  loadProjectSettings?: boolean;
  enableFileCheckpointing?: boolean;
  /** Explicit backend override for this run; beats policy and per-handler routing. */
  backend?: AgentBackendId;
  model?: string;
  /** Reasoning effort; unset = backend default. */
  effort?: RunSdkInput['effort'];
  /** Structured-output schema (`{ type:'json_schema', schema }`); result lands in `structured`. */
  outputFormat?: unknown;
  /** Sandbox settings — OS-level isolation that confines Bash + file writes (write handlers). */
  sandbox?: unknown;
  /** Ledger label for this run (the handler id for handler runs). */
  label?: string;
}

export type RunAgentStatus = 'success' | 'capped' | 'denied' | 'timeout' | 'error';

export interface RunAgentResult {
  status: RunAgentStatus;
  summary: string;
  /** Parsed structured output when an `outputFormat` schema was requested (else undefined). */
  structured?: unknown;
  turns: number;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
  costUsd: number;
  transcriptPath?: string;
  /** agent_usage row id for this run (absent when the pre-flight cap skipped the backend). */
  ledgerId?: number;
  /**
   * Auto-compaction events observed on the message stream. >0 means the
   * model finished the run working from a summary, not the prompt — treat the
   * output as degraded even though `status` is 'success'.
   */
  compactions: number;
  /** Credential chain deferred the run on quota (status 'capped'); no work was attempted. */
  quotaDeferred?: true;
  /** Offline network policy deferred a cloud backend (status 'capped'); no work was attempted. */
  offlineDeferred?: true;
  /** Backend that executed (or was routed for) the run. */
  backend: AgentBackendId;
}

export interface RunAgentDeps {
  ledger: UsageLedger;
  runSdk?: typeof realRunSdk;
  now?: () => Date;
  /** Directory where per-run JSONL transcripts are written. */
  transcriptDir?: string;
  /** Per-surface daily USD cap, checked pre-flight against the ledger. */
  cap: number;
  /** Credential-chain deps (tests). Production passes none. */
  chain?: ChainDeps;
  /** Loaded policies for backend routing, per-handler overrides, and offline gating. */
  policies?: Policies;
  /** Operator user-data directory (passed to backends for MCP verification/wiring). */
  userDataDir?: string;
  /** Repo root (passed to backends for lazy MCP server resolution). */
  repoRoot?: string;
  /** Per-call backend overrides (tests). */
  backends?: Partial<Record<AgentBackendId, AgentBackend>>;
  /** Lazy MCP server resolver injected for tests; defaults to `mcpServersForRun`. */
  mcpServersForRun?: typeof realMcpServersForRun;
}

/** Credential-chain call class: on-demand = interactive, dream passes = brief, rest = background. */
export function callClassFor(input: Pick<RunAgentInput, 'surface' | 'label'>): CallClass {
  if (input.surface === 'agentic-on-demand') return 'interactive';
  if (input.label?.startsWith('dream:')) return 'brief';
  return 'background';
}

const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0 } as const;

/** Map a backend's terminal status onto the agent-run status vocabulary. */
function mapBackendStatus(status: BackendRunStatus): RunAgentStatus {
  switch (status) {
    case 'success':
      return 'success';
    case 'max_turns':
    case 'max_budget':
      return 'capped';
    case 'denied':
      return 'denied';
    default:
      return 'error';
  }
}

/** Fold prior failed primary-backend spend into the fallback result so the ledger never loses it. */
function foldPriorSpend(
  result: BackendRunResult,
  priorCostUsd: number,
  priorUsage: BackendRunResult['usage'],
  priorCostEstimated: boolean,
): BackendRunResult {
  if (priorCostUsd === 0 && priorUsage.inputTokens === 0 && priorUsage.outputTokens === 0) {
    return result;
  }
  const cached =
    priorUsage.cachedInputTokens === undefined && result.usage.cachedInputTokens === undefined
      ? {}
      : {
          cachedInputTokens:
            (priorUsage.cachedInputTokens ?? 0) + (result.usage.cachedInputTokens ?? 0),
        };
  return {
    ...result,
    costUsd: priorCostUsd + result.costUsd,
    usage: {
      inputTokens: priorUsage.inputTokens + result.usage.inputTokens,
      outputTokens: priorUsage.outputTokens + result.usage.outputTokens,
      ...cached,
    },
    ...(priorCostEstimated || result.costEstimated ? { costEstimated: true } : {}),
  };
}

/**
 * Guarded agentic-execution primitive. Routes through the configured `AgentBackend`, enforcing:
 *  - a pre-flight per-surface daily cap (skips the backend entirely when already over),
 *  - offline fast-fail for cloud backends when network policy is offline/unreachable,
 *  - a hard deadline via an AbortController firing at `timeoutMs`,
 *  - a JSONL transcript streamed from the backend message hook,
 *  - one-shot cross-backend fallback on quota/limit errors before any tool use,
 *  - exactly one usage-ledger row per run with backend attribution.
 *
 * It NEVER throws on cap/timeout/deny/error — every terminal condition is returned
 * as a `RunAgentResult.status` so callers (handlers, surfaces) can branch cleanly.
 */
export async function runAgent(input: RunAgentInput, deps: RunAgentDeps): Promise<RunAgentResult> {
  const now = deps.now ?? (() => new Date());
  const route = resolveAgentRoute(deps.policies, input.label, {
    ...(input.backend !== undefined ? { backend: input.backend } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
  });
  const primary = getAgentBackend(route.backend, deps.backends);

  // (a) Pre-flight cap — never spend a dollar past the surface's daily ceiling.
  if (deps.ledger.overCap(input.surface, deps.cap)) {
    return {
      status: 'capped',
      summary: '',
      turns: 0,
      usage: { ...EMPTY_USAGE },
      costUsd: 0,
      compactions: 0,
      backend: primary.id,
    };
  }

  // (b) Offline fast-fail — skip cloud backends when network is offline/unreachable.
  if (
    deps.policies?.network &&
    isOfflineNetwork(deps.policies.network) &&
    primary.locality === 'cloud'
  ) {
    const net = deps.policies.network;
    const reasonSuffix = net.reason ? ` (${net.reason})` : '';
    const ledgerId = deps.ledger.record({
      surface: input.surface,
      ...(input.label ? { label: input.label } : {}),
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
      status: 'capped',
      subtype: 'offline',
      compactions: 0,
      backend: primary.id,
    });
    return {
      status: 'capped',
      summary: `offline deferred: ${primary.id} requires network (${net.mode}${reasonSuffix})`,
      turns: 0,
      usage: { ...EMPTY_USAGE },
      costUsd: 0,
      ledgerId,
      compactions: 0,
      offlineDeferred: true,
      backend: primary.id,
    };
  }

  // (c) Deadline. Backends accept a plain AbortSignal; we own the timer.
  const controller = new AbortController();
  const deadline = setTimeout(
    () => controller.abort(new Error('runAgent timeout')),
    input.timeoutMs,
  );
  // Don't keep the event loop alive solely for the deadline.
  if (typeof deadline.unref === 'function') deadline.unref();

  // Transcript: one JSONL line per streamed backend message.
  let transcriptPath: string | undefined;
  let stream: ReturnType<typeof createWriteStream> | undefined;
  if (deps.transcriptDir) {
    mkdirSync(deps.transcriptDir, { recursive: true });
    const ts = now().toISOString().replace(/[:.]/g, '-');
    transcriptPath = join(deps.transcriptDir, `${ts}-${input.surface}.jsonl`);
    stream = createWriteStream(transcriptPath, { flags: 'a' });
    // Prevent unhandled 'error' events (disk full, permission denied) from crashing
    // the daemon. A failed transcript is non-fatal — the agent run should continue.
    stream.on('error', () => {
      stream = undefined;
    });
  }
  let compactions = 0;
  const onMessage = (m: unknown) => {
    if (isCompactBoundary(m)) compactions += 1;
    stream?.write(`${JSON.stringify(m)}\n`);
  };

  const buildBackendInput = (model: string | undefined): BackendRunInput => ({
    goal: input.goal,
    cwd: input.cwd,
    allowedTools: input.allowedTools,
    ...(input.disallowedTools ? { disallowedTools: input.disallowedTools } : {}),
    permissionMode: input.permissionMode,
    maxTurns: input.maxTurns,
    timeoutMs: input.timeoutMs,
    maxBudgetUsd: input.maxBudgetUsd,
    ...(model !== undefined ? { model } : {}),
    ...(route.effort !== undefined ? { effort: route.effort } : {}),
    ...(input.outputFormat ? { outputFormat: input.outputFormat } : {}),
    ...(input.sandbox ? { sandbox: input.sandbox } : {}),
    ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
    ...(input.canUseTool ? { canUseTool: input.canUseTool } : {}),
    ...(input.loadProjectSettings ? { loadProjectSettings: true } : {}),
    ...(input.enableFileCheckpointing ? { enableFileCheckpointing: true } : {}),
    ...(input.label ? { label: input.label } : {}),
    surface: input.surface,
  });

  const backendCtx: BackendRunContext = {
    abortSignal: controller.signal,
    onMessage,
    callClass: callClassFor(input),
    ...(deps.userDataDir ? { userDataDir: deps.userDataDir } : {}),
    ...(deps.repoRoot ? { repoRoot: deps.repoRoot } : {}),
    mcpServersForRun: deps.mcpServersForRun ?? realMcpServersForRun,
    ...(deps.runSdk ? { runSdk: deps.runSdk } : {}),
    ...(deps.chain ? { chain: deps.chain } : {}),
  };

  let activeBackend: AgentBackend = primary;
  let result: BackendRunResult;
  let threw = false;
  let priorCostUsd = 0;
  let priorUsage: BackendRunResult['usage'] = { ...EMPTY_USAGE };
  let priorCostEstimated = false;
  try {
    result = await primary.run(buildBackendInput(route.model), backendCtx);

    // One-shot cross-backend fallback on quota/limit errors before any tool side effects.
    if (
      result.status !== 'success' &&
      result.limitHit &&
      !result.toolUsed &&
      !controller.signal.aborted &&
      route.fallbackBackend
    ) {
      const fallback = getAgentBackend(route.fallbackBackend, deps.backends);
      const fallbackBlockedOffline =
        deps.policies?.network &&
        isOfflineNetwork(deps.policies.network) &&
        fallback.locality === 'cloud';
      if (!fallbackBlockedOffline) {
        priorCostUsd = result.costUsd;
        priorUsage = result.usage;
        priorCostEstimated = result.costEstimated === true;
        const handlerCfg = input.label ? deps.policies?.agent?.handlers?.[input.label] : undefined;
        const fallbackModel = handlerCfg?.backend === fallback.id ? handlerCfg.model : undefined;
        activeBackend = fallback;
        result = foldPriorSpend(
          await fallback.run(buildBackendInput(fallbackModel), backendCtx),
          priorCostUsd,
          priorUsage,
          priorCostEstimated,
        );
      }
    }
  } catch (err) {
    threw = true;
    result = {
      status: 'error',
      text: err instanceof Error ? err.message : String(err),
      turns: 0,
      costUsd: priorCostUsd,
      ...(priorCostEstimated ? { costEstimated: true } : {}),
      usage: { ...priorUsage },
      raw: null,
      limitHit: false,
      toolUsed: false,
    };
  } finally {
    clearTimeout(deadline);
    await closeStream(stream);
  }

  // (d) Status mapping. A fired deadline wins over whatever the backend reported —
  // an aborted run is a timeout regardless of how the backend surfaced the abort.
  // A chain deferral (quota) is 'capped'; a full stop is an error. Both may carry
  // the real spend of earlier failed attempts, recorded as-is.
  const quota = result.deferred || result.stopped;
  const status: RunAgentStatus = controller.signal.aborted
    ? 'timeout'
    : result.deferred
      ? 'capped'
      : mapBackendStatus(result.status);

  // Subtype precedence: threw > quota > denied > cost-estimated.
  const subtype = threw
    ? 'threw'
    : quota
      ? 'quota'
      : status === 'denied'
        ? 'denied'
        : result.costEstimated
          ? 'cost-estimated'
          : undefined;

  // (e) One ledger row per run. Record even on timeout/error so partial spend is tracked.
  const ledgerId = deps.ledger.record({
    surface: input.surface,
    ...(input.label ? { label: input.label } : {}),
    costUsd: result.costUsd,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    turns: result.turns,
    status,
    ...(subtype !== undefined ? { subtype } : {}),
    compactions,
    backend: activeBackend.id,
  });

  return {
    status,
    summary: result.text,
    ...(result.structured !== undefined ? { structured: result.structured } : {}),
    turns: result.turns,
    usage: result.usage,
    costUsd: result.costUsd,
    ...(transcriptPath ? { transcriptPath } : {}),
    ledgerId,
    compactions,
    backend: activeBackend.id,
    ...(result.deferred && status === 'capped' ? { quotaDeferred: true as const } : {}),
  };
}

/** SDK `SDKCompactBoundaryMessage`: `{ type: 'system', subtype: 'compact_boundary', … }`. */
function isCompactBoundary(m: unknown): boolean {
  return (
    typeof m === 'object' &&
    m !== null &&
    (m as { type?: unknown }).type === 'system' &&
    (m as { subtype?: unknown }).subtype === 'compact_boundary'
  );
}

function closeStream(stream?: ReturnType<typeof createWriteStream>): Promise<void> {
  if (!stream || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once('error', () => resolve()); // don't reject on close-time errors
    stream.end(resolve);
  });
}
