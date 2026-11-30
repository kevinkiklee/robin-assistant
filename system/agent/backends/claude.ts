import type {
  AgentBackend,
  BackendLocality,
  BackendRunContext,
  BackendRunInput,
  BackendRunResult,
} from '../backend.ts';
import { type ChainResult, runSdkWithCredentials } from '../credentials/chain.ts';
import { type McpServerConfigLike, mcpServersForRun, withAgentRunEnv } from '../mcp-servers.ts';
import type { RunSdkInput } from '../sdk.ts';

// Agentic runs default to Opus 5.5 (2026-10-15; was Opus 4.8). `[1m]` sizes the
// SDK's context window at 1M; the SDK strips the suffix before the API call.
// ROBIN_AGENT_MODEL is the no-rebuild escape hatch; an explicit `input.model` wins.
export const DEFAULT_CLAUDE_AGENT_MODEL = 'claude-opus-5-5[1m]';
// Opus 5.5 defaults to effort `medium` when none is sent; send `high` to keep depth.
export const DEFAULT_CLAUDE_AGENT_EFFORT: NonNullable<RunSdkInput['effort']> = 'high';

function resolveModel(callerModel?: string): string {
  return callerModel ?? process.env.ROBIN_AGENT_MODEL ?? DEFAULT_CLAUDE_AGENT_MODEL;
}

function mapChainResult(result: ChainResult): BackendRunResult {
  return {
    status: result.status,
    text: result.text,
    ...(result.structured !== undefined ? { structured: result.structured } : {}),
    turns: result.turns,
    costUsd: result.costUsd,
    ...(result.costEstimated !== undefined ? { costEstimated: result.costEstimated } : {}),
    usage: result.usage,
    raw: result.raw,
    limitHit: result.limitHit,
    ...(result.deferred !== undefined ? { deferred: result.deferred } : {}),
    ...(result.stopped !== undefined ? { stopped: result.stopped } : {}),
    toolUsed: result.toolUsed,
  };
}

// Bare write/shell builtins in Claude SDK `allowedTools` auto-approve before
// `canUseTool` runs (CLAUDE_SDK_CAN_USE_TOOL_SHADOWED). Strip them when a
// `canUseTool` guard is present so every write/shell call falls through to the
// callback, while handlers keep declaring them for other backends (e.g. agy).
const CAN_USE_TOOL_GATED_BUILTINS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash']);

/** Claude Agent SDK backend with credential-chain rotation and lazy MCP server resolution. */
export class ClaudeAgentBackend implements AgentBackend {
  readonly id = 'claude' as const;
  readonly locality: BackendLocality = 'cloud';
  readonly defaultModel = DEFAULT_CLAUDE_AGENT_MODEL;

  async run(input: BackendRunInput, ctx: BackendRunContext): Promise<BackendRunResult> {
    const explicitServers = input.mcpServers
      ? Object.fromEntries(
          Object.entries(input.mcpServers).map(([k, v]) => [
            k,
            withAgentRunEnv(v as McpServerConfigLike),
          ]),
        )
      : undefined;
    const mcpServers =
      explicitServers ??
      (ctx.repoRoot
        ? (ctx.mcpServersForRun ?? mcpServersForRun)(input.allowedTools, {
            repoRoot: ctx.repoRoot,
            ...(ctx.userDataDir ? { userDataDir: ctx.userDataDir } : {}),
          })
        : undefined);

    const sdkInput: RunSdkInput = {
      prompt: input.goal,
      cwd: input.cwd,
      allowedTools: input.canUseTool
        ? input.allowedTools.filter((t) => !CAN_USE_TOOL_GATED_BUILTINS.has(t))
        : input.allowedTools,
      ...(input.disallowedTools ? { disallowedTools: input.disallowedTools } : {}),
      permissionMode: input.permissionMode,
      maxTurns: input.maxTurns,
      maxBudgetUsd: input.maxBudgetUsd,
      abortSignal: ctx.abortSignal,
      billToPool: true,
      onMessage: ctx.onMessage,
      model: resolveModel(input.model),
      effort: input.effort ?? DEFAULT_CLAUDE_AGENT_EFFORT,
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      ...(input.canUseTool ? { canUseTool: input.canUseTool } : {}),
      ...(input.loadProjectSettings ? { loadProjectSettings: true } : {}),
      ...(input.enableFileCheckpointing ? { enableFileCheckpointing: true } : {}),
      ...(input.outputFormat ? { outputFormat: input.outputFormat } : {}),
      ...(input.sandbox ? { sandbox: input.sandbox } : {}),
    };

    // An injected `runSdk` without `chain` bypasses the credential chain (tests
    // only). Production code never injects `runSdk` so the chain always runs.
    const result: ChainResult =
      ctx.runSdk && !ctx.chain
        ? await ctx.runSdk(sdkInput)
        : await runSdkWithCredentials(sdkInput, ctx.callClass, {
            ...(ctx.runSdk ? { runSdk: ctx.runSdk } : {}),
            ...ctx.chain,
          });

    return mapChainResult(result);
  }
}

export const claudeAgentBackend = new ClaudeAgentBackend();
