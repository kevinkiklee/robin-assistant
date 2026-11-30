// stdin/stdout plumbing shared by the secret hooks. Claude Code passes one
// snake_case JSON object on stdin per tool call; Antigravity (`agy`) passes
// camelCase `{ conversationId, toolCall: { id, name, args } }`. A hook answers
// on stdout (or prints nothing).

export type HookClient = 'claude' | 'agy';

export interface HookInput {
  client?: HookClient;
  session_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id?: string;
  tool_response?: unknown;
  error?: string;
  cwd?: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Best-effort raw-stdin detector for crash and unparseable-input paths: returns
 * `'agy'` when raw contains `"conversationId"` or `"toolCall"`, else `'claude'`.
 */
export function detectRawClient(raw: string | undefined): HookClient {
  if (typeof raw === 'string' && (raw.includes('"conversationId"') || raw.includes('"toolCall"'))) {
    return 'agy';
  }
  return 'claude';
}

function unwrapMcpArguments(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') return {};
  if (typeof rawArgs === 'string') {
    const parsed: unknown = JSON.parse(rawArgs);
    if (!isPlainObject(parsed)) {
      throw new Error('agy call_mcp_tool Arguments must parse to an object');
    }
    return parsed;
  }
  if (!isPlainObject(rawArgs)) {
    throw new Error('agy call_mcp_tool Arguments must be an object');
  }
  return rawArgs;
}

function parseAgyHookInput(o: Record<string, unknown>): HookInput {
  const tc = o.toolCall;
  if (
    typeof o.conversationId !== 'string' ||
    o.conversationId.length === 0 ||
    !isPlainObject(tc) ||
    typeof tc.name !== 'string' ||
    tc.name.length === 0
  ) {
    throw new Error('agy hook input is missing conversationId or toolCall.name');
  }
  if (tc.args !== undefined && tc.args !== null && !isPlainObject(tc.args)) {
    throw new Error('agy hook input toolCall.args must be an object');
  }
  const rawArgs = tc.args ?? {};
  let toolName = tc.name;
  let toolInput: Record<string, unknown> = rawArgs;
  if (tc.name === 'call_mcp_tool') {
    const server = rawArgs.ServerName;
    const tool = rawArgs.ToolName;
    if (
      typeof server !== 'string' ||
      server.length === 0 ||
      server.includes('__') ||
      typeof tool !== 'string' ||
      tool.length === 0 ||
      tool.includes('__')
    ) {
      throw new Error('agy call_mcp_tool ServerName or ToolName is invalid');
    }
    toolName = `mcp__${server}__${tool}`;
    toolInput = unwrapMcpArguments(rawArgs.Arguments);
  }
  const out: HookInput = {
    client: 'agy',
    session_id: o.conversationId,
    tool_name: toolName,
    tool_input: toolInput,
  };
  if (typeof tc.id === 'string') out.tool_use_id = tc.id;
  if (typeof o.cwd === 'string' && o.cwd.length > 0) out.cwd = o.cwd;
  const response = o.tool_response !== undefined ? o.tool_response : o.toolResponse;
  if (response !== undefined) out.tool_response = response;
  if (typeof o.error === 'string') {
    if (o.error.trim().length > 0) out.error = o.error;
  } else if (o.error) {
    const errStr = typeof o.error === 'object' ? JSON.stringify(o.error) : String(o.error);
    if (errStr.trim().length > 0) out.error = errStr;
  }
  return out;
}

/** Parses a Claude or agy hook payload; throws on anything that is not a well-formed tool call. */
export function parseHookInput(raw: string): HookInput {
  const v: unknown = JSON.parse(raw);
  if (!isPlainObject(v)) {
    throw new Error('hook input is not an object');
  }
  if ('conversationId' in v || 'toolCall' in v) {
    return parseAgyHookInput(v);
  }
  const ti = v.tool_input;
  if (typeof v.session_id !== 'string' || typeof v.tool_name !== 'string' || !isPlainObject(ti)) {
    throw new Error('hook input is missing session_id, tool_name or tool_input');
  }
  const out: HookInput = {
    ...(v as Record<string, unknown>),
    client: 'claude',
  } as unknown as HookInput;
  if (typeof v.cwd === 'string' && v.cwd.length > 0) out.cwd = v.cwd;
  return out;
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function readHookInput(): Promise<HookInput> {
  return parseHookInput(await readStdin());
}

export function emit(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
