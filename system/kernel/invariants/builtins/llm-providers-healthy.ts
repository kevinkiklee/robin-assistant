import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { isConflictingAgyEffort, resolveAgyBin } from '../../../brain/llm/agy.ts';
import {
  getProviderRegistration,
  isEmbedRole,
  resolveConfiguredLocality,
} from '../../../brain/llm/registry.ts';
import { loadModels } from '../../config/load.ts';
import type { ProviderBaseConfig } from '../../config/schema.ts';
import type { Invariant } from '../types.ts';

export interface LlmProvidersHealthyOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  isExecutable?: (p: string) => boolean;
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
 * Validates configured LLM roles (`primary`, `fallback`, `offline`) in
 * `config/models.yaml`: registered provider names, offline locality rules,
 * `agy` CLI binary executability, and required API key env vars.
 */
export function llmProvidersHealthyInvariant(
  userData: string,
  opts: LlmProvidersHealthyOptions = {},
): Invariant {
  return {
    name: 'llm.providers_healthy',
    severity: 'warning',
    symptom:
      'One or more LLM roles in config/models.yaml are misconfigured or missing prerequisites.',
    cause:
      'config/models.yaml references an unknown provider, a non-local or embed offline target, a non-executable agy binary, or an unset API key env var.',
    fix: 'Fix provider entries in config/models.yaml, install agy (or set ROBIN_AGY_BIN / binaryPath), or set missing API keys in config/secrets/.env.',
    check: () => {
      let models: ReturnType<typeof loadModels>;
      try {
        models = loadModels(userData);
      } catch (err) {
        return {
          ok: false,
          message: `models.yaml invalid: ${err instanceof Error ? err.message : String(err)}`,
          remediation: 'Fix syntax/schema errors in config/models.yaml',
        };
      }

      const env = opts.env ?? process.env;
      const isExecutable = opts.isExecutable ?? defaultIsExecutable;
      const configErrors: string[] = [];
      const warnings: string[] = [];
      let missingAgyBin = false;
      const missingApiKeys = new Set<string>();

      const checkTarget = (
        label: string,
        target: ProviderBaseConfig,
        roleIsEmbed: boolean,
        isOfflineTarget: boolean,
      ): void => {
        const reg = getProviderRegistration(target.provider);
        if (!reg) {
          configErrors.push(`role '${label}': unknown provider '${target.provider}'`);
          return;
        }
        if (roleIsEmbed && !reg.supportsEmbed) {
          configErrors.push(
            `role '${label}': provider '${target.provider}' does not support embeddings`,
          );
        }
        if (isOfflineTarget) {
          const locality = resolveConfiguredLocality(target);
          if (locality !== 'local') {
            configErrors.push(
              `role '${label}': offline provider '${target.provider}' must have locality 'local' (got '${locality}')`,
            );
          }
        }
        if (target.provider === 'agy') {
          const effectiveModel = target.model ?? 'gemini-3.8-flash-low';
          if (isConflictingAgyEffort(effectiveModel, target.effort)) {
            configErrors.push(
              `role '${label}' (agy): model '${effectiveModel}' conflicts with effort '${target.effort}'`,
            );
          }
          const bin = resolveAgyBin({
            binaryPath: target.binaryPath,
            env,
            home: opts.home,
            isExecutable,
          });
          if (!isBinaryExecutable(bin, env, isExecutable)) {
            missingAgyBin = true;
            warnings.push(`role '${label}' (agy): binary '${bin}' is not executable`);
          }
        }
        const keyEnv = target.apiKeyEnv ?? reg.defaultApiKeyEnv;
        if (keyEnv && !env[keyEnv]?.trim()) {
          missingApiKeys.add(keyEnv);
          warnings.push(`role '${label}' (${target.provider}): missing ${keyEnv} in environment`);
        }
      };

      for (const [role, cfg] of Object.entries(models.roles)) {
        const embedRole = isEmbedRole(role);
        checkTarget(role, cfg, embedRole, false);
        if (cfg.fallback) {
          checkTarget(`${role}.fallback`, cfg.fallback, embedRole, false);
        }
        if (cfg.offline) {
          if (embedRole) {
            configErrors.push(`role '${role}': offline provider is not allowed on embed roles`);
          } else {
            checkTarget(`${role}.offline`, cfg.offline, false, true);
          }
        }
      }

      if (configErrors.length === 0 && warnings.length === 0) {
        return { ok: true };
      }

      const remediations: string[] = [];
      if (configErrors.length > 0) {
        remediations.push('Fix invalid provider configuration in config/models.yaml');
      }
      if (missingAgyBin) {
        remediations.push('Install agy or set ROBIN_AGY_BIN / binaryPath in config/models.yaml');
      }
      if (missingApiKeys.size > 0) {
        remediations.push(`Set ${[...missingApiKeys].join(', ')} in config/secrets/.env`);
      }

      return {
        ok: false,
        message: [...configErrors, ...warnings].join('; '),
        remediation: remediations.join('; '),
      };
    },
  };
}
