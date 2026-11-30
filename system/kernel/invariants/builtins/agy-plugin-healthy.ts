import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { resolveAgyBin } from '../../../brain/llm/agy.ts';
import {
  AGY_MCP_CORE_KEY,
  AGY_MCP_EXTENSION_KEY,
  AGY_PLUGIN_NAME,
  agyPluginDir,
} from '../../../lib/agy-plugin/install.ts';
import type { Policies } from '../../config/schema.ts';
import type { Invariant } from '../types.ts';

function defaultIsExecutable(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isBinaryExecutable(
  bin: string,
  env: NodeJS.ProcessEnv,
  isExecutable: (p: string) => boolean,
): boolean {
  if (bin.includes('/') || bin.includes('\\')) {
    return isExecutable(bin);
  }
  const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    if (isExecutable(join(dir, bin))) return true;
  }
  return false;
}

/**
 * Returns true if `agent.backend`, `agent.fallback_backend`, or any
 * `agent.handlers[id].{backend,fallback_backend}` targets the `agy` backend.
 */
export function policiesUsesAgyAgent(policies: Pick<Policies, 'agent'>): boolean {
  const { agent } = policies;
  if (agent.backend === 'agy' || agent.fallback_backend === 'agy') {
    return true;
  }
  return Object.values(agent.handlers).some(
    (h) => h.backend === 'agy' || h.fallback_backend === 'agy',
  );
}

function isUnderDir(filePath: string, dirPath: string): boolean {
  const rel = relative(dirPath, resolve(filePath));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const INVOCATION_RE =
  /ROBIN_USER_DATA_DIR='([^']*)' '([^']+)' '(([^']+)\/lib\/secrets\/hooks\/[^']+)'/;

const LIFECYCLE_EVENTS = ['SessionStart', 'PreInvocation', 'Stop'] as const;

type JsonReadResult =
  | { kind: 'missing' }
  | { kind: 'corrupt' }
  | { kind: 'ok'; data: Record<string, unknown> };

function readJsonObject(path: string): JsonReadResult {
  if (!existsSync(path)) return { kind: 'missing' };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'corrupt' };
    }
    return { kind: 'ok', data: parsed as Record<string, unknown> };
  } catch {
    return { kind: 'corrupt' };
  }
}

function checkPluginManifest(dir: string, problems: string[]): void {
  const manifestPath = join(dir, 'plugin.json');
  const res = readJsonObject(manifestPath);
  if (res.kind === 'missing') {
    problems.push(`${manifestPath} missing`);
    return;
  }
  if (res.kind === 'corrupt') {
    problems.push(`${manifestPath} is not valid JSON`);
    return;
  }
  if (res.data.name !== AGY_PLUGIN_NAME) {
    problems.push(`${manifestPath} has invalid plugin name`);
  }
}

function checkMcpConfig(
  dir: string,
  expectedUserData: string,
  problems: string[],
): { missingDist: boolean } {
  let missingDist = false;
  const mcpPath = join(dir, 'mcp_config.json');
  const res = readJsonObject(mcpPath);
  if (res.kind === 'missing') {
    problems.push(`${mcpPath} missing`);
    return { missingDist };
  }
  if (res.kind === 'corrupt') {
    problems.push(`${mcpPath} is not valid JSON`);
    return { missingDist };
  }

  const servers = res.data.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    problems.push(`${mcpPath} missing mcpServers`);
    return { missingDist };
  }

  for (const legacyName of ['robin', 'robin-extension'] as const) {
    if (legacyName in (servers as Record<string, unknown>)) {
      problems.push(`${mcpPath} has legacy mcpServers.${legacyName} (rename to core/extension)`);
    }
  }

  for (const serverName of [AGY_MCP_CORE_KEY, AGY_MCP_EXTENSION_KEY] as const) {
    const entry = (servers as Record<string, unknown>)[serverName];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${mcpPath} missing mcpServers.${serverName}`);
      continue;
    }
    const rec = entry as {
      command?: unknown;
      args?: unknown;
      env?: Record<string, unknown>;
    };
    if (typeof rec.command !== 'string' || !rec.command) {
      problems.push(`${mcpPath} (${serverName}) missing command`);
    } else if (!existsSync(rec.command)) {
      problems.push(`${rec.command} referenced by ${mcpPath} (${serverName}) does not exist`);
    }

    if (!Array.isArray(rec.args) || typeof rec.args[0] !== 'string' || !rec.args[0]) {
      problems.push(`${mcpPath} (${serverName}) missing CLI path in args[0]`);
    } else if (!existsSync(rec.args[0])) {
      missingDist = true;
      problems.push(`${rec.args[0]} referenced by ${mcpPath} (${serverName}) does not exist`);
    }

    const actualUd = rec.env?.ROBIN_USER_DATA_DIR;
    if (typeof actualUd !== 'string' || !actualUd) {
      problems.push(`${mcpPath} (${serverName}) missing ROBIN_USER_DATA_DIR`);
    } else if (resolve(actualUd) !== expectedUserData) {
      problems.push(
        `ROBIN_USER_DATA_DIR mismatch in ${mcpPath} (${serverName}): expected ${expectedUserData}, got ${actualUd}`,
      );
    }
  }
  return { missingDist };
}

function checkHooksConfig(
  dir: string,
  expectedUserData: string,
  expectedDistRoot: string | undefined,
  problems: string[],
): { missingDist: boolean } {
  let missingDist = false;
  const hooksPath = join(dir, 'hooks.json');
  const res = readJsonObject(hooksPath);
  if (res.kind === 'missing') {
    problems.push(`${hooksPath} missing`);
    return { missingDist };
  }
  if (res.kind === 'corrupt') {
    problems.push(`${hooksPath} is not valid JSON`);
    return { missingDist };
  }

  const lifecycle = res.data['robin-lifecycle'];
  if (!lifecycle || typeof lifecycle !== 'object' || Array.isArray(lifecycle)) {
    problems.push(`${hooksPath} missing robin-lifecycle section`);
  } else {
    const lcRec = lifecycle as Record<string, unknown>;
    for (const event of LIFECYCLE_EVENTS) {
      const entries = lcRec[event];
      if (!Array.isArray(entries) || entries.length === 0) {
        problems.push(`${hooksPath} robin-lifecycle missing ${event}`);
      }
    }
  }

  const secrets = res.data['robin-secrets'];
  if (secrets !== undefined) {
    if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
      problems.push(`${hooksPath} has invalid robin-secrets section`);
      return { missingDist };
    }
    const secRec = secrets as Record<string, unknown>;
    for (const event of ['PreToolUse', 'PostToolUse'] as const) {
      const groups = secRec[event];
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        const hooks =
          g && typeof g === 'object' && Array.isArray((g as { hooks?: unknown }).hooks)
            ? ((g as { hooks: unknown[] }).hooks as Array<{ command?: unknown }>)
            : [];
        for (const h of hooks) {
          if (typeof h?.command !== 'string') continue;
          const m = INVOCATION_RE.exec(h.command);
          if (!m) {
            problems.push(`unrecognized secret hook command in ${hooksPath} (${event})`);
            continue;
          }
          const [, userData, nodeBin, script] = m;
          if (resolve(userData) !== expectedUserData) {
            problems.push(
              `ROBIN_USER_DATA_DIR mismatch in ${hooksPath} (${event}): expected ${expectedUserData}, got ${userData}`,
            );
          }
          if (!existsSync(nodeBin)) {
            problems.push(`${nodeBin} referenced by ${hooksPath} (${event}) does not exist`);
          }
          if (!existsSync(script)) {
            missingDist = true;
            problems.push(`${script} referenced by ${hooksPath} (${event}) does not exist`);
          } else if (expectedDistRoot && !isUnderDir(script, expectedDistRoot)) {
            problems.push(
              `${script} referenced by ${hooksPath} (${event}) is outside distRoot ${expectedDistRoot}`,
            );
          }
        }
      }
    }
  }

  return { missingDist };
}

/**
 * Verifies Robin's global Antigravity (`agy`) plugin installation under
 * `~/.gemini/config/plugins/robin`: manifest, MCP config, hooks, compiled
 * CLI/hook targets, and matching `ROBIN_USER_DATA_DIR`. When `required()` is
 * true (e.g. `policies.agent` routes to `agy`), an absent plugin directory or
 * non-executable `agy` binary also fails readiness.
 */
export function agyPluginHealthyInvariant(opts: {
  userData: string;
  home?: string;
  distRoot?: string;
  required?: () => boolean;
  env?: NodeJS.ProcessEnv;
  isExecutable?: (p: string) => boolean;
}): Invariant {
  return {
    name: 'agy.plugin_healthy',
    severity: 'warning',
    symptom: 'The Antigravity (agy) Robin plugin is missing, corrupt, or points at stale paths.',
    cause:
      'Plugin files under ~/.gemini/config/plugins/robin are missing or corrupt, `dist/` was not built, ROBIN_USER_DATA_DIR points to a different instance, or the `agy` binary is not executable.',
    fix: 'Run `pnpm build` then `robin init --yes --client agy` to regenerate the agy plugin, and ensure `agy` is executable (or set ROBIN_AGY_BIN).',
    check: () => {
      const home = opts.home ?? homedir();
      const dir = agyPluginDir(home);
      const required = opts.required?.() ?? false;
      const pluginExists = existsSync(dir);

      if (!pluginExists && !required) {
        return { ok: true, message: 'agy plugin not installed' };
      }

      const problems: string[] = [];
      let missingDist = false;
      let needsPluginInit = false;
      let missingAgyBin = false;

      if (!pluginExists) {
        needsPluginInit = true;
        problems.push(`${dir} missing (required by agent backend policy)`);
      } else {
        const expectedUserData = resolve(opts.userData);
        const expectedDistRoot = opts.distRoot ? resolve(opts.distRoot) : undefined;
        checkPluginManifest(dir, problems);
        const mcp = checkMcpConfig(dir, expectedUserData, problems);
        const hooks = checkHooksConfig(dir, expectedUserData, expectedDistRoot, problems);
        missingDist = mcp.missingDist || hooks.missingDist;
        if (problems.length > 0) {
          needsPluginInit = true;
        }
      }

      if (required) {
        const env = opts.env ?? process.env;
        const isExecutable = opts.isExecutable ?? defaultIsExecutable;
        const bin = resolveAgyBin({ env, home, isExecutable });
        if (!isBinaryExecutable(bin, env, isExecutable)) {
          missingAgyBin = true;
          problems.push(`agy binary '${bin}' is not executable`);
        }
      }

      if (problems.length === 0) return { ok: true };

      const remediations: string[] = [];
      if (missingDist) {
        remediations.push('Run `pnpm build` then `robin init --yes --client agy`');
      } else if (needsPluginInit) {
        remediations.push('Run `robin init --yes --client agy`');
      }
      if (missingAgyBin) {
        remediations.push('Install agy or set ROBIN_AGY_BIN');
      }

      return {
        ok: false,
        message: problems.join('; '),
        remediation: remediations.join('; '),
      };
    },
  };
}
