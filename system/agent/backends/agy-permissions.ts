import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  ALWAYS_KNOWN_MCP_SERVERS,
  BUILTIN_ROBIN_MCP_TOOLS,
  normalizeAgyMcpPrefix,
  readAgyCachedMcpTools,
  readAgyGlobalMcpPrefixes,
} from '../../brain/llm/agy.ts';
import type { BackendRunInput } from '../backend.ts';

export interface AgySettingsPayload {
  agentMode: '';
  toolPermission: 'request-review';
  allowNonWorkspaceAccess: false;
  permissions: {
    allow: string[];
    deny: string[];
  };
}

export interface TranslateAgyPermissionsOptions {
  realpath?: (p: string) => string;
  globalAllowedMcpPrefixes?: string[];
  mcpToolsByServer?: Record<string, string[]>;
  home?: string;
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const SHELL_DENY_RULES = [
  'command(git commit)',
  'command(git push)',
  'command(rm -rf)',
  'command(regex:.*git\\s+commit.*)',
  'command(regex:.*git\\s+push.*)',
  'command(regex:.*rm\\s+-rf.*)',
] as const;

/**
 * Canonicalize a workspace path so macOS `/var/...` -> `/private/var/...`
 * symlinks match `agy`'s internal path checks. Walks up to the nearest existing
 * ancestor when the leaf directory has not been created yet.
 */
export function canonicalizeCwd(p: string, realpath?: (path: string) => string): string {
  if (realpath) return realpath(p);
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parts: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...parts);
      } catch {
        // Keep walking up to an existing ancestor.
      }
    }
  }
}

function mapMcpTool(tool: string): { server: string; rule: string } | undefined {
  if (tool.startsWith('mcp__robin__')) {
    const name = tool.slice('mcp__robin__'.length);
    if (!name) return undefined;
    return { server: 'robin_core', rule: `mcp(robin_core/${name})` };
  }
  if (tool.startsWith('mcp__robin-extension__')) {
    const name = tool.slice('mcp__robin-extension__'.length);
    if (!name) return undefined;
    return { server: 'robin_extension', rule: `mcp(robin_extension/${name})` };
  }
  if (tool.startsWith('mcp__')) {
    const rest = tool.slice('mcp__'.length);
    const sep = rest.indexOf('__');
    if (sep > 0 && sep + 2 < rest.length) {
      const server = rest.slice(0, sep);
      const name = rest.slice(sep + 2);
      return { server, rule: `mcp(${server}/${name})` };
    }
  }
  return undefined;
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) target.push(value);
}

/**
 * Translate a Robin handler's Claude-style tool list + `permissionMode` into a
 * strict, default-deny `agy --settings` payload. Every ungranted category and
 * every unallowed MCP server/tool is explicitly denied so global
 * `~/.gemini/antigravity-cli/settings.json` allows cannot leak in and unallowed
 * MCP calls return recoverable deny errors instead of aborting the run.
 */
export function translateAgyPermissions(
  input: Pick<BackendRunInput, 'cwd' | 'allowedTools' | 'disallowedTools' | 'permissionMode'>,
  opts?: TranslateAgyPermissionsOptions,
): AgySettingsPayload {
  const realCwd = canonicalizeCwd(input.cwd, opts?.realpath);
  const disallowed = new Set(input.disallowedTools ?? []);
  const effectiveTools = input.allowedTools.filter((t) => !disallowed.has(t));
  const effectiveSet = new Set(effectiveTools);
  const isPlan = input.permissionMode === 'plan';

  const allow: string[] = [];
  const deny: string[] = [];

  // Read-only filesystem primitives (Read/Glob/Grep).
  const canRead = effectiveTools.some((t) => READ_TOOLS.has(t));
  if (canRead) {
    pushUnique(allow, `read_file(${realCwd})`);
  } else {
    pushUnique(deny, 'read_file(*)');
  }

  // Write/Edit primitives: in `agy`, denying `write_file(*)` also blocks `edit_file`,
  // so allowing either Write or Edit must allow BOTH on `realCwd` and deny NEITHER.
  const canWriteOrEdit = !isPlan && effectiveTools.some((t) => WRITE_TOOLS.has(t));
  if (canWriteOrEdit) {
    pushUnique(allow, `write_file(${realCwd})`);
    pushUnique(allow, `edit_file(${realCwd})`);
  } else {
    pushUnique(deny, 'write_file(*)');
    pushUnique(deny, 'edit_file(*)');
  }

  // Shell execution: paired with dual literal + regex deny rules for destructive/git ops.
  const canBash = !isPlan && effectiveSet.has('Bash');
  if (canBash) {
    pushUnique(allow, 'command(*)');
    for (const rule of SHELL_DENY_RULES) {
      pushUnique(deny, rule);
    }
  } else {
    pushUnique(deny, 'command(*)');
  }

  // Web URL access (`WebSearch` uses built-in `search_web`, which works under `--sandbox`;
  // note that on agy 1.5.18 `search_web` is server-side and cannot be blocked by permissions.deny).
  const canWebFetch = effectiveSet.has('WebFetch');
  if (canWebFetch) {
    pushUnique(allow, 'read_url(*)');
    pushUnique(deny, 'execute_url(*)');
  } else {
    pushUnique(deny, 'read_url(*)');
    pushUnique(deny, 'execute_url(*)');
  }

  // MCP tools: map `mcp__robin__*` / `mcp__robin-extension__*`, explicitly deny
  // every unused server (including unused Robin servers — `agy` does not match
  // `mcp(*/*)` and aborts the whole run on unlisted MCP tools), and deny every
  // known unallowed sibling tool on partially-allowed servers.
  const allowedMcpRules: string[] = [];
  const allowedMcpRuleSet = new Set<string>();
  const allowedMcpServers = new Set<string>();
  for (const tool of effectiveTools) {
    const mapped = mapMcpTool(tool);
    if (!mapped) continue;
    pushUnique(allowedMcpRules, mapped.rule);
    allowedMcpRuleSet.add(mapped.rule);
    allowedMcpServers.add(mapped.server);
  }

  const globalPrefixes = opts?.globalAllowedMcpPrefixes ?? readAgyGlobalMcpPrefixes(opts?.home);
  const cachedTools =
    opts?.mcpToolsByServer ??
    (opts?.globalAllowedMcpPrefixes !== undefined && opts?.home === undefined
      ? {}
      : readAgyCachedMcpTools(opts?.home));

  const knownServers: string[] = [];
  for (const raw of [...ALWAYS_KNOWN_MCP_SERVERS, ...globalPrefixes, ...Object.keys(cachedTools)]) {
    const prefix = normalizeAgyMcpPrefix(raw);
    if (!prefix || prefix === '*') continue;
    pushUnique(knownServers, prefix);
  }

  if (allowedMcpRules.length === 0) {
    pushUnique(deny, 'mcp(*/*)');
    for (const server of knownServers) {
      pushUnique(deny, `mcp(${server}/*)`);
    }
  } else {
    for (const rule of allowedMcpRules) {
      pushUnique(allow, rule);
    }
    for (const server of knownServers) {
      if (!allowedMcpServers.has(server)) {
        pushUnique(deny, `mcp(${server}/*)`);
        continue;
      }
      if (allowedMcpRuleSet.has(`mcp(${server}/*)`)) continue;
      const siblingTools = new Set<string>([
        ...(BUILTIN_ROBIN_MCP_TOOLS[server] ?? []),
        ...(cachedTools[server] ?? []),
      ]);
      for (const toolName of siblingTools) {
        const rule = `mcp(${server}/${toolName})`;
        if (!allowedMcpRuleSet.has(rule)) {
          pushUnique(deny, rule);
        }
      }
    }
    // Always honor explicit MCP entries in `disallowedTools` (e.g. when a wildcard
    // `mcp__robin__*` is allowed alongside `disallowedTools: ['mcp__robin__remember']`).
    for (const tool of disallowed) {
      const mapped = mapMcpTool(tool);
      if (mapped) pushUnique(deny, mapped.rule);
    }
  }

  return {
    agentMode: '',
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    permissions: { allow, deny },
  };
}
