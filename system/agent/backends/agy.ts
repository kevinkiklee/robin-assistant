import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAgySubprocessEnv,
  LIMIT_ERROR_RE,
  resolveAgyBin,
  resolveAgyEffortArg,
} from '../../brain/llm/agy.ts';
import {
  AGY_MCP_CORE_KEY,
  AGY_MCP_EXTENSION_KEY,
  agyPluginDir,
} from '../../lib/agy-plugin/install.ts';
import type {
  AgentBackend,
  BackendLocality,
  BackendRunContext,
  BackendRunInput,
  BackendRunResult,
} from '../backend.ts';
import { canonicalizeCwd, translateAgyPermissions } from './agy-permissions.ts';

export const DEFAULT_AGY_AGENT_MODEL = 'gemini-4-neon-high';
export { LIMIT_ERROR_RE };

const PLUGIN_MCP_SERVERS = new Set(['robin', 'robin-extension']);

const DEFAULT_SCHEMA_FILE_THRESHOLD_BYTES = 4096;
const DEFAULT_KILL_ESCALATION_MS = 2000;
const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0 } as const;

const TOOL_STEP_RE =
  /tool|command|file_?edit|write_?file|edit_?file|read_?file|view_?file|write_to_file|replace_file|read_?url|execute_?url|search_?web|grep|find_by|list_dir|mcp/i;

export interface AgySpawnRequest {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface AgyChildProcess {
  stdin: {
    write?(chunk: string): unknown;
    end(chunk?: string): unknown;
    on(event: 'error', listener: (err: Error) => void): unknown;
  };
  stdout: {
    setEncoding?(encoding: BufferEncoding): unknown;
    on(event: 'data', listener: (chunk: string | Buffer) => void): unknown;
  };
  stderr: {
    setEncoding?(encoding: BufferEncoding): unknown;
    on(event: 'data', listener: (chunk: string | Buffer) => void): unknown;
  };
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export type AgySpawnFn = (req: AgySpawnRequest) => AgyChildProcess;

export interface AgyAgentBackendOptions {
  binaryPath?: string;
  home?: string;
  spawnProcess?: AgySpawnFn;
  schemaFileThresholdBytes?: number;
  killEscalationMs?: number;
  realpath?: (p: string) => string;
  globalAllowedMcpPrefixes?: string[];
}

interface AgyUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

interface AgyResultPayload {
  status?: string;
  response?: string;
  structured_output?: unknown;
  error?: unknown;
  num_turns?: number;
  usage?: AgyUsagePayload;
  denied_actions?: unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultSpawnAgyProcess(req: AgySpawnRequest): AgyChildProcess {
  return spawn(req.bin, req.args, {
    cwd: req.cwd,
    env: req.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function unwrapJsonSchema(outputFormat: unknown): Record<string, unknown> | undefined {
  if (!isRecord(outputFormat)) return undefined;
  if (outputFormat.type === 'json_schema' && isRecord(outputFormat.schema)) {
    return outputFormat.schema;
  }
  return outputFormat;
}

function buildAgyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildAgySubprocessEnv(baseEnv, { agentRun: true });
}

function coerceErrorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error != null) {
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return '';
}

function isToolStepEvent(parsed: Record<string, unknown>): boolean {
  if (parsed.event === 'tool_use' || parsed.event === 'tool_call') return true;
  if (parsed.event !== 'step_update') return false;

  const nested = isRecord(parsed.step_update)
    ? parsed.step_update
    : isRecord(parsed.step)
      ? parsed.step
      : parsed;

  if (
    (typeof nested.tool === 'string' && nested.tool.length > 0) ||
    (typeof nested.tool_name === 'string' && nested.tool_name.length > 0) ||
    (typeof nested.toolName === 'string' && nested.toolName.length > 0) ||
    nested.tool_call != null ||
    nested.toolCall != null ||
    nested.mcp_tool != null
  ) {
    return true;
  }

  for (const candidate of [
    parsed.step,
    parsed.step_type,
    nested.type,
    nested.step_type,
    nested.kind,
  ]) {
    if (typeof candidate === 'string' && TOOL_STEP_RE.test(candidate)) {
      return true;
    }
  }
  return false;
}

function extractExplicitTurn(parsed: Record<string, unknown>): number | undefined {
  for (const candidate of [parsed.turn, parsed.num_turns]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  const nested = isRecord(parsed.step_update)
    ? parsed.step_update
    : isRecord(parsed.step)
      ? parsed.step
      : undefined;
  if (nested) {
    for (const candidate of [nested.turn, nested.num_turns]) {
      if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
        return candidate;
      }
    }
  }
  return undefined;
}

function stepIdentityKey(parsed: Record<string, unknown>): string | undefined {
  const nested = isRecord(parsed.step_update)
    ? parsed.step_update
    : isRecord(parsed.step)
      ? parsed.step
      : parsed;
  for (const key of ['step_id', 'stepId', 'step_index', 'stepIndex', 'id'] as const) {
    const val = nested[key] ?? parsed[key];
    if (typeof val === 'string' || typeof val === 'number') {
      return `${key}:${val}`;
    }
  }
  return undefined;
}

function formatDeniedSummary(deniedActions: unknown[]): string {
  try {
    return `Action denied by agy permissions: ${JSON.stringify(deniedActions)}`;
  } catch {
    return 'Action denied by agy permissions';
  }
}

/**
 * Pre-flight verification for Robin's global `agy` MCP plugin config at
 * `~/.gemini/config/plugins/robin/mcp_config.json`. Ensures the config exists,
 * is valid JSON with both `core` (`robin_core`) and `extension` (`robin_extension`)
 * servers, and matches `userDataDir` when supplied so an `agy` run can never mutate
 * another instance.
 */
export function verifyAgyMcpPlugin(opts: {
  userDataDir?: string;
  home?: string;
}): { ok: true } | { ok: false; error: string } {
  const mcpPath = join(agyPluginDir(opts.home), 'mcp_config.json');
  if (!existsSync(mcpPath)) {
    return {
      ok: false,
      error: `agy Robin plugin MCP config missing at ${mcpPath}. Run \`robin init --yes --client agy\`.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(mcpPath, 'utf8'));
  } catch {
    return {
      ok: false,
      error: `agy Robin plugin MCP config at ${mcpPath} is corrupt (invalid JSON). Run \`robin init --yes --client agy\`.`,
    };
  }

  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) {
    return {
      ok: false,
      error: `agy Robin plugin MCP config at ${mcpPath} is missing mcpServers. Run \`robin init --yes --client agy\`.`,
    };
  }

  const expectedUd = opts.userDataDir ? canonicalizeCwd(opts.userDataDir) : undefined;
  for (const serverName of [AGY_MCP_CORE_KEY, AGY_MCP_EXTENSION_KEY] as const) {
    const entry = parsed.mcpServers[serverName];
    if (!isRecord(entry)) {
      return {
        ok: false,
        error: `agy Robin plugin MCP config at ${mcpPath} is missing mcpServers.${serverName}. Run \`robin init --yes --client agy\`.`,
      };
    }
    if (expectedUd) {
      const env = isRecord(entry.env) ? entry.env : undefined;
      const actualUd = typeof env?.ROBIN_USER_DATA_DIR === 'string' ? env.ROBIN_USER_DATA_DIR : '';
      if (!actualUd) {
        return {
          ok: false,
          error: `agy Robin plugin MCP config at ${mcpPath} (${serverName}) is missing ROBIN_USER_DATA_DIR. Run \`robin init --yes --client agy\`.`,
        };
      }
      if (canonicalizeCwd(actualUd) !== expectedUd) {
        return {
          ok: false,
          error: `ROBIN_USER_DATA_DIR mismatch in ${mcpPath} (${serverName}): expected ${expectedUd}, got ${actualUd}. Run \`robin init --yes --client agy\`.`,
        };
      }
    }
  }

  return { ok: true };
}

function hasMcpTool(input: Pick<BackendRunInput, 'allowedTools' | 'disallowedTools'>): boolean {
  const disallowed = new Set(input.disallowedTools ?? []);
  return input.allowedTools.some((t) => !disallowed.has(t) && t.startsWith('mcp__'));
}

/** Antigravity CLI (`agy`) agentic backend with strict permissions and NDJSON streaming. */
export class AgyAgentBackend implements AgentBackend {
  readonly id = 'agy' as const;
  readonly locality: BackendLocality = 'cloud';
  readonly defaultModel = DEFAULT_AGY_AGENT_MODEL;

  private readonly binaryPath?: string;
  private readonly home?: string;
  private readonly spawnProcess: AgySpawnFn;
  private readonly schemaFileThresholdBytes: number;
  private readonly killEscalationMs: number;
  private readonly realpath?: (p: string) => string;
  private readonly globalAllowedMcpPrefixes?: string[];

  constructor(opts: AgyAgentBackendOptions = {}) {
    this.binaryPath = opts.binaryPath;
    this.home = opts.home;
    this.spawnProcess = opts.spawnProcess ?? defaultSpawnAgyProcess;
    this.schemaFileThresholdBytes =
      opts.schemaFileThresholdBytes ?? DEFAULT_SCHEMA_FILE_THRESHOLD_BYTES;
    this.killEscalationMs = opts.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
    this.realpath = opts.realpath;
    this.globalAllowedMcpPrefixes = opts.globalAllowedMcpPrefixes;
  }

  async run(input: BackendRunInput, ctx: BackendRunContext): Promise<BackendRunResult> {
    if (ctx.abortSignal.aborted) {
      return {
        status: 'error',
        text: coerceErrorText(ctx.abortSignal.reason) || 'aborted',
        turns: 0,
        costUsd: 0,
        usage: { ...EMPTY_USAGE },
        raw: null,
        limitHit: false,
        toolUsed: false,
      };
    }

    if (input.mcpServers) {
      const unsupported = Object.keys(input.mcpServers).filter((k) => !PLUGIN_MCP_SERVERS.has(k));
      if (unsupported.length > 0) {
        return {
          status: 'error',
          text: `agy backend cannot wire runtime-only MCP server(s): ${unsupported.join(', ')} (only plugin-managed robin / robin-extension servers are supported)`,
          turns: 0,
          costUsd: 0,
          usage: { ...EMPTY_USAGE },
          raw: null,
          limitHit: false,
          toolUsed: false,
        };
      }
    }

    if (hasMcpTool(input)) {
      const check = verifyAgyMcpPlugin({
        userDataDir: ctx.userDataDir,
        home: this.home,
      });
      if (!check.ok) {
        return {
          status: 'error',
          text: check.error,
          turns: 0,
          costUsd: 0,
          usage: { ...EMPTY_USAGE },
          raw: null,
          limitHit: false,
          toolUsed: false,
        };
      }
    }

    const realCwd = canonicalizeCwd(input.cwd, this.realpath);
    const settings = translateAgyPermissions(input, {
      realpath: () => realCwd,
      ...(this.globalAllowedMcpPrefixes !== undefined
        ? { globalAllowedMcpPrefixes: this.globalAllowedMcpPrefixes }
        : {}),
      ...(this.home !== undefined ? { home: this.home } : {}),
    });

    const timeoutSec = Math.max(1, Math.ceil(input.timeoutMs / 1000));
    const model = input.model ?? this.defaultModel;
    const effort = resolveAgyEffortArg(model, input.effort);

    let schemaTmpDir: string | undefined;
    try {
      const args: string[] = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--model',
        model,
        ...(effort ? ['--effort', effort] : []),
        '--disable-slash-commands',
        '--print-timeout',
        `${timeoutSec}s`,
        '--sandbox',
        '--settings',
        JSON.stringify(settings),
      ];

      const unwrappedSchema = unwrapJsonSchema(input.outputFormat);
      if (unwrappedSchema) {
        const schemaJson = JSON.stringify(unwrappedSchema);
        if (Buffer.byteLength(schemaJson, 'utf8') > this.schemaFileThresholdBytes) {
          schemaTmpDir = mkdtempSync(join(tmpdir(), 'robin-agy-schema-'));
          const schemaPath = join(schemaTmpDir, 'schema.json');
          writeFileSync(schemaPath, schemaJson, 'utf8');
          args.push('--json-schema', schemaPath);
        } else {
          args.push('--json-schema', schemaJson);
        }
      }

      const bin = resolveAgyBin({ binaryPath: this.binaryPath, home: this.home });
      const env = buildAgyEnv(process.env);
      const stdinPayload = `${JSON.stringify({ event: 'user', message: { content: input.goal } })}\n`;

      return await this.runSpawned(
        { bin, args, cwd: realCwd, env },
        stdinPayload,
        input.maxTurns,
        unwrappedSchema !== undefined,
        ctx,
      );
    } finally {
      if (schemaTmpDir) {
        rmSync(schemaTmpDir, { recursive: true, force: true });
      }
    }
  }

  private runSpawned(
    req: AgySpawnRequest,
    stdinPayload: string,
    maxTurns: number,
    hasJsonSchema: boolean,
    ctx: BackendRunContext,
  ): Promise<BackendRunResult> {
    // `--json-schema` appends one internal schema-formatting `agent_response` turn
    // after the work turns complete; give +1 headroom so a run finishing at maxTurns
    // isn't killed mid-JSON-format before emitting `structured_output`.
    const effectiveMaxTurns = maxTurns > 0 && hasJsonSchema ? maxTurns + 1 : maxTurns;
    return new Promise<BackendRunResult>((resolveResult) => {
      let child: AgyChildProcess;
      try {
        child = this.spawnProcess(req);
      } catch (err) {
        resolveResult({
          status: 'error',
          text: err instanceof Error ? err.message : String(err),
          turns: 0,
          costUsd: 0,
          usage: { ...EMPTY_USAGE },
          raw: null,
          limitHit: false,
          toolUsed: false,
        });
        return;
      }

      let stdoutBuf = '';
      let stderr = '';
      let terminal: AgyResultPayload | undefined;
      let terminalRaw: unknown = null;
      let toolUsed = false;
      let streamedTurns = 0;
      const seenStepIds = new Set<string>();
      let hitMaxTurns = false;
      let aborted = false;
      let settled = false;
      let terminating = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const terminateChild = () => {
        if (terminating || settled) return;
        terminating = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited.
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
        }, this.killEscalationMs);
        killTimer.unref?.();
      };

      const onAbort = () => {
        aborted = true;
        terminateChild();
      };

      const cleanup = () => {
        ctx.abortSignal.removeEventListener('abort', onAbort);
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
      };

      const handleLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        ctx.onMessage(parsed);
        if (!isRecord(parsed)) return;

        if (parsed.event === 'result') {
          const payload = isRecord(parsed.result) ? parsed.result : parsed;
          terminal = payload as AgyResultPayload;
          terminalRaw = parsed;
          return;
        }

        const isTool = isToolStepEvent(parsed);
        if (isTool) {
          toolUsed = true;
        }

        const nestedStep = isRecord(parsed.step_update) ? parsed.step_update : undefined;
        const stepType =
          typeof nestedStep?.step_type === 'string'
            ? nestedStep.step_type
            : typeof parsed.step_type === 'string'
              ? parsed.step_type
              : undefined;
        const stepState =
          typeof nestedStep?.state === 'string'
            ? nestedStep.state
            : typeof parsed.state === 'string'
              ? parsed.state
              : undefined;

        const explicitTurn = extractExplicitTurn(parsed);
        if (explicitTurn !== undefined) {
          streamedTurns = Math.max(streamedTurns, explicitTurn);
        } else if (stepType !== undefined) {
          // Real agy streams emit step_type='agent_response' per model turn (and
          // multiple 'tool' steps per turn). Count completed agent_response steps
          // so parallel tool calls never prematurely trip maxTurns.
          if (stepType === 'agent_response' && stepState === 'DONE') {
            const stepKey = stepIdentityKey(parsed);
            if (!stepKey || !seenStepIds.has(stepKey)) {
              if (stepKey) seenStepIds.add(stepKey);
              streamedTurns += 1;
            }
          }
        } else if (isTool) {
          const stepKey = stepIdentityKey(parsed);
          if (!stepKey || !seenStepIds.has(stepKey)) {
            if (stepKey) seenStepIds.add(stepKey);
            streamedTurns += 1;
          }
        }

        if (effectiveMaxTurns > 0 && streamedTurns > effectiveMaxTurns && !hitMaxTurns) {
          hitMaxTurns = true;
          terminateChild();
        }
      };

      ctx.abortSignal.addEventListener('abort', onAbort, { once: true });
      if (ctx.abortSignal.aborted) {
        onAbort();
      }

      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', (chunk: string | Buffer) => {
        stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let nl = stdoutBuf.indexOf('\n');
        while (nl !== -1) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          handleLine(line);
          nl = stdoutBuf.indexOf('\n');
        }
      });

      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', (chunk: string | Buffer) => {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });

      // Guard against EPIPE when child exits before consuming stdin.
      child.stdin.on('error', () => {});
      child.stdin.end(stdinPayload);

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveResult({
          status: 'error',
          text: err.message,
          turns: streamedTurns,
          costUsd: 0,
          usage: { ...EMPTY_USAGE },
          raw: null,
          limitHit: false,
          toolUsed,
        });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();

        if (stdoutBuf.trim()) {
          handleLine(stdoutBuf);
          stdoutBuf = '';
        }

        const usage = {
          inputTokens: terminal?.usage?.input_tokens ?? 0,
          outputTokens: terminal?.usage?.output_tokens ?? 0,
          ...(terminal?.usage?.cache_read_tokens !== undefined
            ? { cachedInputTokens: terminal.usage.cache_read_tokens }
            : {}),
        };
        const responseText = typeof terminal?.response === 'string' ? terminal.response : '';
        const structured =
          terminal?.structured_output !== undefined && terminal.structured_output !== null
            ? terminal.structured_output
            : undefined;
        // `agy`'s `num_turns` counts user inputs (1 prompt + 1 schema turn), not LLM
        // iterations; prefer the higher of reported `num_turns` and streamed turns.
        const reportedTurns =
          typeof terminal?.num_turns === 'number' && terminal.num_turns > 0
            ? terminal.num_turns
            : 0;
        const turns = Math.max(reportedTurns, streamedTurns);

        if (aborted || ctx.abortSignal.aborted) {
          resolveResult({
            status: 'error',
            text: coerceErrorText(ctx.abortSignal.reason) || 'aborted',
            turns,
            costUsd: 0,
            usage,
            raw: terminalRaw,
            limitHit: false,
            toolUsed,
          });
          return;
        }

        if (hitMaxTurns && terminal?.status !== 'SUCCESS') {
          resolveResult({
            status: 'max_turns',
            text: responseText,
            ...(structured !== undefined ? { structured } : {}),
            turns,
            costUsd: 0,
            usage,
            raw: terminalRaw,
            limitHit: false,
            toolUsed,
          });
          return;
        }

        if (!terminal) {
          const stderrTrimmed = stderr.trim();
          const detail =
            stderrTrimmed || `agy exited without terminal result event (code ${code ?? 'null'})`;
          resolveResult({
            status: 'error',
            text: detail,
            turns: streamedTurns,
            costUsd: 0,
            usage: { ...EMPTY_USAGE },
            raw: null,
            limitHit: LIMIT_ERROR_RE.test(stderrTrimmed),
            toolUsed,
          });
          return;
        }

        const deniedActions = Array.isArray(terminal.denied_actions) ? terminal.denied_actions : [];
        if (
          terminal.status === 'DENIED' ||
          (terminal.status === 'SUCCESS' &&
            responseText.trim() === '' &&
            structured === undefined &&
            deniedActions.length > 0)
        ) {
          resolveResult({
            status: 'denied',
            text: formatDeniedSummary(deniedActions),
            turns,
            costUsd: 0,
            usage,
            raw: terminalRaw,
            limitHit: false,
            toolUsed,
          });
          return;
        }

        if (terminal.status === 'MAX_TURNS') {
          resolveResult({
            status: 'max_turns',
            text: responseText,
            ...(structured !== undefined ? { structured } : {}),
            turns,
            costUsd: 0,
            usage,
            raw: terminalRaw,
            limitHit: false,
            toolUsed,
          });
          return;
        }

        const errorText = coerceErrorText(terminal.error);
        if (terminal.status !== 'SUCCESS' || (code !== 0 && code !== null)) {
          const detail = (
            errorText ||
            stderr.trim() ||
            responseText ||
            `agy failed (exit ${code ?? 'null'})`
          ).trim();
          const limitHit =
            LIMIT_ERROR_RE.test(errorText) ||
            LIMIT_ERROR_RE.test(stderr) ||
            LIMIT_ERROR_RE.test(detail);
          resolveResult({
            status: 'error',
            text: detail,
            turns,
            costUsd: 0,
            usage,
            raw: terminalRaw,
            limitHit,
            toolUsed,
          });
          return;
        }

        if (responseText.trim() === '' && structured === undefined) {
          resolveResult({
            status: 'error',
            text: stderr.trim() || 'agy returned empty response',
            turns,
            costUsd: 0,
            usage,
            raw: terminalRaw,
            limitHit: true,
            toolUsed,
          });
          return;
        }

        resolveResult({
          status: 'success',
          text: responseText,
          ...(structured !== undefined ? { structured } : {}),
          turns,
          costUsd: 0,
          usage,
          raw: terminalRaw,
          limitHit: false,
          toolUsed,
        });
      });
    });
  }
}

export function createAgyAgentBackend(opts?: AgyAgentBackendOptions): AgyAgentBackend {
  return new AgyAgentBackend(opts);
}

export const agyAgentBackend = createAgyAgentBackend();
