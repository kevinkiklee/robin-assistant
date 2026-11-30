import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CREDENTIAL_SOURCE_VARS } from '../../agent/credentials/config.ts';
import type { UsageLedger } from '../../agent/usage-ledger.ts';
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

export type AgyEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ResolveAgyBinOptions {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  isExecutable?: (p: string) => boolean;
}

export interface AgyProcessRun {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
}

export interface AgyProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type AgyRunFn = (run: AgyProcessRun) => Promise<AgyProcessResult>;

export interface AgyProviderConfig {
  model?: string;
  effort?: AgyEffort;
  binaryPath?: string;
  home?: string;
  capabilities?: LLMRole[];
  meta?: Partial<ProviderMeta>;
  ledger?: UsageLedger;
  runProcess?: AgyRunFn;
  schemaFileThresholdBytes?: number;
}

const DEFAULT_MODEL = 'gemini-3.8-flash-low';
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_SCHEMA_FILE_THRESHOLD_BYTES = 4096;
const KILL_ESCALATION_MS = 2000;

const AUTH_ERROR_RE = /authentication required|not logged in|unauthorized|unauthenticated/i;
export const LIMIT_ERROR_RE =
  /quota|rate.?limit|resource.?exhausted|too many requests|\b429\b|capacity|limit reached|overloaded/i;

const MODEL_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

export type EffectiveAgyEffort = 'low' | 'medium' | 'high' | 'xhigh';

/** Clamp Claude-only `max` effort to `high`; `agy` natively supports `low|medium|high|xhigh`. */
export function clampAgyEffort(effort: AgyEffort): EffectiveAgyEffort {
  if (effort === 'max') return 'high';
  return effort;
}

/** True when a suffixed `agy` model tier conflicts with the requested effort. */
export function isConflictingAgyEffort(model: string, effort: AgyEffort | undefined): boolean {
  if (!effort) return false;
  const clamped = clampAgyEffort(effort);
  const suffixMatch = MODEL_EFFORT_SUFFIX_RE.exec(model);
  return Boolean(suffixMatch && suffixMatch[1].toLowerCase() !== clamped);
}

/**
 * Only emit `--effort` when explicitly requested and compatible with `model`.
 * `agy` rejects `--model <name>-<tier> --effort <other>` with "invalid model
 * selection", so suffixed models whose tier differs omit `--effort`.
 */
export function resolveAgyEffortArg(
  model: string,
  effort: AgyEffort | undefined,
): EffectiveAgyEffort | undefined {
  if (!effort) return undefined;
  const clamped = clampAgyEffort(effort);
  if (isConflictingAgyEffort(model, effort)) return undefined;
  return clamped;
}

/**
 * Build a hardened subprocess env for `agy`: marks internal SDK execution so
 * Robin lifecycle hooks skip self-capture/primer injection, and strips metered
 * Gemini/Claude keys plus credential-chain tokens so `agy` stays subscription-only
 * and never exposes secrets to tools.
 */
export function buildAgySubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: { agentRun?: boolean } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.CLAUDE_API_KEY;
  for (const key of CREDENTIAL_SOURCE_VARS) {
    delete env[key];
  }
  env.ROBIN_INTERNAL_SDK = '1';
  delete env.ROBIN_OPERATOR_SESSION;
  if (opts.agentRun) {
    env.ROBIN_AGENT_RUN = '1';
  }
  return env;
}

export const ALWAYS_KNOWN_MCP_SERVERS = [
  'chrome-devtools',
  'robin_core',
  'robin_extension',
] as const;

/**
 * Static baseline of built-in Robin MCP tool names per server so partially-allowed
 * handlers deny unallowed Robin sibling tools even when `~/.gemini/antigravity-cli/mcp/`
 * has not been populated yet (fresh install or cleared cache). Merged with cached
 * schemas on disk so user-data extensions are covered too.
 */
export const BUILTIN_ROBIN_MCP_TOOLS: Readonly<Record<string, readonly string[]>> = {
  robin_core: [
    'alerts',
    'audit',
    'believe',
    'explain',
    'find_entity',
    'get',
    'health',
    'integration_status',
    'journal',
    'list',
    'metrics',
    'power',
    'predict',
    'recall',
    'recall_belief',
    'recommend',
    'record_correction',
    'related_entities',
    'remember',
    'resolve_belief_candidate',
    'review_beliefs',
    'skill',
  ],
  robin_extension: [
    'agent',
    'discord',
    'finance',
    'gmail',
    'google_calendar',
    'ingest',
    'integration_status',
    'linear',
    'related_entities',
    'resolve_prediction',
    'resolve_recommendation',
    'run',
  ],
};

const MCP_RULE_RE = /^mcp\(([^/()]+)(?:\/.*)?\)$/;

export function normalizeAgyMcpPrefix(entry: string): string | undefined {
  const trimmed = entry.trim();
  if (!trimmed) return undefined;
  const matched = MCP_RULE_RE.exec(trimmed);
  if (matched) return matched[1];
  const stripped = trimmed.replace(/\/\*$/, '').replace(/\/.*$/, '').trim();
  return stripped || undefined;
}

/** Read globally allowed MCP server prefixes from `~/.gemini/antigravity-cli/settings.json`. */
export function readAgyGlobalMcpPrefixes(home?: string): string[] {
  const settingsPath = join(home ?? homedir(), '.gemini', 'antigravity-cli', 'settings.json');
  if (!existsSync(settingsPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      permissions?: { allow?: unknown };
    };
    const allowList = parsed?.permissions?.allow;
    if (!Array.isArray(allowList)) return [];
    const prefixes: string[] = [];
    for (const rule of allowList) {
      if (typeof rule !== 'string') continue;
      const m = MCP_RULE_RE.exec(rule.trim());
      if (m && m[1] !== '*') prefixes.push(m[1]);
    }
    return prefixes;
  } catch {
    return [];
  }
}

/**
 * Read cached MCP server names and their tool names from
 * `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`. Used to emit explicit
 * per-server and per-tool deny rules since `agy` does not match wildcard MCP rules.
 */
export function readAgyCachedMcpTools(home?: string): Record<string, string[]> {
  const mcpRoot = join(home ?? homedir(), '.gemini', 'antigravity-cli', 'mcp');
  if (!existsSync(mcpRoot)) return {};
  const result: Record<string, string[]> = {};
  try {
    for (const serverEntry of readdirSync(mcpRoot, { withFileTypes: true })) {
      if (!serverEntry.isDirectory()) continue;
      const serverName = serverEntry.name;
      const serverDir = join(mcpRoot, serverName);
      const tools: string[] = [];
      try {
        for (const toolEntry of readdirSync(serverDir, { withFileTypes: true })) {
          if (!toolEntry.isFile() || !toolEntry.name.endsWith('.json')) continue;
          const toolName = toolEntry.name.slice(0, -'.json'.length);
          if (toolName) tools.push(toolName);
        }
      } catch {
        // Ignore unreadable server directory.
      }
      result[serverName] = tools.sort();
    }
  } catch {
    return {};
  }
  return result;
}

/**
 * Build a locked-down `--settings` payload for non-agentic `AgyProvider` calls.
 * Explicitly sets `permissions.allow: []` (so global `settings.json` allows
 * cannot inherit) and denies every known MCP server by name because `agy` does
 * not match a wildcard server/tool deny against `mcp(<server>/<tool>)`.
 *
 * Platform note (verified on agy 1.5.18): built-in `search_web` is server-side
 * and ignores `permissions.deny` rules (`search_web(*)` / `web_search(*)`).
 */
export function buildAgyLockedDownSettings(opts?: {
  home?: string;
  globalAllowedMcpPrefixes?: string[];
  mcpToolsByServer?: Record<string, string[]>;
}): {
  agentMode: '';
  toolPermission: 'request-review';
  allowNonWorkspaceAccess: false;
  permissions: { allow: string[]; deny: string[] };
} {
  const globalPrefixes = opts?.globalAllowedMcpPrefixes ?? readAgyGlobalMcpPrefixes(opts?.home);
  const cachedTools =
    opts?.mcpToolsByServer ??
    (opts?.globalAllowedMcpPrefixes !== undefined && opts?.home === undefined
      ? {}
      : readAgyCachedMcpTools(opts?.home));

  const deny = [
    'command(*)',
    'mcp(*/*)',
    'write_file(*)',
    'edit_file(*)',
    'read_file(*)',
    'read_url(*)',
    'execute_url(*)',
  ];
  const seenServers = new Set<string>();
  for (const raw of [...ALWAYS_KNOWN_MCP_SERVERS, ...globalPrefixes, ...Object.keys(cachedTools)]) {
    const prefix = normalizeAgyMcpPrefix(raw);
    if (!prefix || prefix === '*' || seenServers.has(prefix)) continue;
    seenServers.add(prefix);
    deny.push(`mcp(${prefix}/*)`);
  }

  return {
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: { allow: [], deny },
  };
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
}

function defaultIsExecutable(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the `agy` CLI binary path in launchd-safe priority order:
 * explicit `binaryPath` -> `ROBIN_AGY_BIN` -> `~/.local/bin/agy` (if executable) -> `'agy'`.
 */
export function resolveAgyBin(opts?: ResolveAgyBinOptions): string {
  const explicit = opts?.binaryPath?.trim();
  if (explicit) return explicit;

  const envBin = (opts?.env ?? process.env).ROBIN_AGY_BIN?.trim();
  if (envBin) return envBin;

  const home = opts?.home ?? homedir();
  const isExecutable = opts?.isExecutable ?? defaultIsExecutable;
  const localBin = join(home, '.local', 'bin', 'agy');
  if (isExecutable(localBin)) return localBin;

  return 'agy';
}

/**
 * Default child-process runner for `agy`: feeds stdin, drains stdout/stderr,
 * and enforces a hard `timeoutMs` kill (`SIGTERM`, escalating to `SIGKILL` 2s later).
 */
export function defaultRunAgyProcess(run: AgyProcessRun): Promise<AgyProcessResult> {
  return new Promise<AgyProcessResult>((resolve, reject) => {
    const child = spawn(run.bin, run.args, {
      cwd: run.cwd,
      env: run.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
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
      }, KILL_ESCALATION_MS);
      killTimer.unref?.();
    }, run.timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    // Guard against EPIPE when a child exits before consuming stdin.
    child.stdin.on('error', () => {});
    child.stdin.end(run.stdin);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseTerminalResult(stdout: string): AgyResultPayload | undefined {
  let terminal: AgyResultPayload | undefined;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.event !== 'result') continue;
    const payload = isRecord(parsed.result) ? parsed.result : parsed;
    terminal = payload as AgyResultPayload;
  }
  return terminal;
}

function coerceErrorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error != null) {
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return '';
}

function classifyAgyError(detail: string, statusLabel: string): Error {
  if (AUTH_ERROR_RE.test(detail)) {
    return new ProviderAuthError('agy', detail);
  }
  if (LIMIT_ERROR_RE.test(detail)) {
    return new ProviderLimitError('agy', detail);
  }
  return new Error(`agy failed (${statusLabel}): ${detail}`);
}

function buildPrompt(req: InvokeRequest): string {
  const systemParts: string[] = [];
  if (req.systemPrompt) systemParts.push(req.systemPrompt);

  const turns: string[] = [];
  for (const m of req.messages) {
    if (m.role === 'system') {
      systemParts.push(m.content);
    } else if (m.role === 'assistant') {
      turns.push(`Assistant: ${m.content}`);
    } else {
      turns.push(m.content);
    }
  }

  const body = turns.join('\n\n');
  if (systemParts.length === 0) return body;
  return `<instructions>\n${systemParts.join('\n\n')}\n</instructions>\n\n${body}`;
}

/**
 * Subscription-backed Gemini provider powered by single-turn non-interactive
 * `agy` over stdin/stdout `stream-json`. Runs inside an isolated empty temp
 * directory with locked-down tool permissions and `ROBIN_INTERNAL_SDK=1`.
 */
export class AgyProvider implements LLMProvider {
  readonly name = 'agy';
  readonly locality: ProviderLocality = 'cloud';
  readonly billing: ProviderBilling = 'subscription';
  readonly capabilities: Set<LLMRole>;
  readonly meta: ProviderMeta;
  private model: string;
  private effort?: AgyEffort;
  private binaryPath?: string;
  private home?: string;
  private ledger?: UsageLedger;
  private runProcess: AgyRunFn;
  private schemaFileThresholdBytes: number;

  constructor(cfg: AgyProviderConfig = {}) {
    this.model = cfg.model ?? DEFAULT_MODEL;
    this.effort = cfg.effort;
    this.binaryPath = cfg.binaryPath;
    this.home = cfg.home;
    this.ledger = cfg.ledger;
    this.runProcess = cfg.runProcess ?? defaultRunAgyProcess;
    this.schemaFileThresholdBytes =
      cfg.schemaFileThresholdBytes ?? DEFAULT_SCHEMA_FILE_THRESHOLD_BYTES;
    this.capabilities = new Set(cfg.capabilities ?? ['reasoning', 'summarize', 'classify']);
    this.meta = {
      contextWindow: cfg.meta?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      inputPricePerM: cfg.meta?.inputPricePerM ?? 0,
      outputPricePerM: cfg.meta?.outputPricePerM ?? 0,
      avgLatencyMs: cfg.meta?.avgLatencyMs,
    };
  }

  async invoke(req: InvokeRequest): Promise<InvokeResult> {
    const start = Date.now();
    const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const tmpDir = mkdtempSync(join(tmpdir(), 'robin-agy-'));

    try {
      const args: string[] = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--model',
        this.model,
      ];
      const effectiveEffort = resolveAgyEffortArg(this.model, this.effort);
      if (effectiveEffort) {
        args.push('--effort', effectiveEffort);
      }
      if (req.outputSchema) {
        const schemaJson = JSON.stringify(zodToCleanJsonSchema(req.outputSchema));
        if (Buffer.byteLength(schemaJson, 'utf8') > this.schemaFileThresholdBytes) {
          const schemaPath = join(tmpDir, 'schema.json');
          writeFileSync(schemaPath, schemaJson, 'utf8');
          args.push('--json-schema', schemaPath);
        } else {
          args.push('--json-schema', schemaJson);
        }
      }
      args.push(
        '--disable-slash-commands',
        '--print-timeout',
        `${timeoutSec}s`,
        '--sandbox',
        '--settings',
        JSON.stringify(buildAgyLockedDownSettings({ home: this.home })),
      );

      // A model call, not the operator: any Robin MCP server agy starts resolves origin 'agent'.
      const env = buildAgySubprocessEnv(process.env, { agentRun: true });

      const prompt = buildPrompt(req);
      const stdin = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
      const bin = resolveAgyBin({ binaryPath: this.binaryPath, home: this.home });

      const proc = await this.runProcess({
        bin,
        args,
        cwd: tmpDir,
        env,
        stdin,
        timeoutMs,
      });

      if (proc.timedOut) {
        throw new Error(`agy timed out after ${timeoutMs}ms`);
      }

      const result = parseTerminalResult(proc.stdout);
      if (!result) {
        const stderrTrimmed = proc.stderr.trim();
        if (
          stderrTrimmed &&
          (AUTH_ERROR_RE.test(stderrTrimmed) || LIMIT_ERROR_RE.test(stderrTrimmed))
        ) {
          throw classifyAgyError(stderrTrimmed, `exit ${proc.exitCode ?? 'null'}`);
        }
        const suffix = stderrTrimmed ? `: ${stderrTrimmed}` : '';
        throw new Error(
          `agy exited without terminal result event (code ${proc.exitCode ?? 'null'})${suffix}`,
        );
      }

      if (result.status !== 'SUCCESS') {
        const errorText = coerceErrorText(result.error);
        const responseFallback = typeof result.response === 'string' ? result.response : '';
        const detail = (errorText || proc.stderr || responseFallback || 'unknown error').trim();
        throw classifyAgyError(detail, result.status ?? `exit ${proc.exitCode ?? 'null'}`);
      }

      if (proc.exitCode !== 0 && proc.exitCode !== null) {
        const errorText = coerceErrorText(result.error);
        const detail = (errorText || proc.stderr || `exit code ${proc.exitCode}`).trim();
        throw classifyAgyError(detail, `exit ${proc.exitCode}`);
      }

      const responseText = typeof result.response === 'string' ? result.response : '';
      const hasStructuredOutput =
        result.structured_output !== undefined && result.structured_output !== null;

      if (!hasStructuredOutput && responseText.trim() === '') {
        throw new ProviderLimitError('agy', 'empty completion');
      }

      const structured = req.outputSchema
        ? parseStructuredOutput(
            req.outputSchema,
            hasStructuredOutput ? result.structured_output : responseText,
          )
        : undefined;

      // agy's output_tokens already includes thinking_tokens; do not double-count.
      const inputTokens = result.usage?.input_tokens ?? 0;
      const outputTokens = result.usage?.output_tokens ?? 0;
      const cachedInputTokens = result.usage?.cache_read_tokens;
      const turns =
        typeof result.num_turns === 'number' && result.num_turns > 0 ? result.num_turns : 1;

      this.ledger?.record({
        surface: 'provider',
        costUsd: 0,
        inputTokens,
        outputTokens,
        turns,
        status: 'success',
        subtype: 'agy',
        label: req.role ?? this.model,
      });

      return {
        text: responseText,
        ...(structured !== undefined ? { structured } : {}),
        usage: {
          inputTokens,
          outputTokens,
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
        },
        costUsd: 0,
        latencyMs: Date.now() - start,
        provider: this.name,
      };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
