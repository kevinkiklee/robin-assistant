import type { UsageLedger } from '../../agent/usage-ledger.ts';
import { loadPolicies } from '../../kernel/config/load.ts';
import type { ModelsConfig, ProviderBaseConfig } from '../../kernel/config/schema.ts';
import type { NetworkPolicy } from '../../lib/network-state.ts';
import { LLMDispatcher } from './dispatcher.ts';
import { getProviderRegistration, isEmbedRole, resolveConfiguredLocality } from './registry.ts';
import { type LLMProvider, type LLMRole, providerBilling, providerLocality } from './types.ts';

/**
 * Dedupe key for a provider instance. Roles sharing provider + chat/embed mode +
 * model + per-role tuning knobs share one instance; differing knobs (effort,
 * baseUrl, binaryPath, locality, etc.) get distinct instances so one role's
 * config never leaks onto another.
 */
function providerKey(role: string, cfg: ProviderBaseConfig): string {
  const embedRole = isEmbedRole(role);
  const mode = embedRole ? 'embed' : 'chat';
  const primaryModel = embedRole
    ? (cfg.embedModel ?? cfg.model ?? 'default')
    : (cfg.model ?? cfg.embedModel ?? 'default');
  const parts = [`${cfg.provider}:${mode}:${primaryModel}`];
  if (cfg.embedModel) parts.push(`embedModel=${cfg.embedModel}`);
  if (cfg.effort) parts.push(`effort=${cfg.effort}`);
  if (cfg.baseUrl) parts.push(`baseUrl=${cfg.baseUrl}`);
  if (cfg.binaryPath) parts.push(`bin=${cfg.binaryPath}`);
  if (cfg.locality) parts.push(`locality=${cfg.locality}`);
  if (cfg.embedDims !== undefined) parts.push(`dims=${cfg.embedDims}`);
  if (cfg.maxTokens !== undefined) parts.push(`maxTokens=${cfg.maxTokens}`);
  if (cfg.numCtx !== undefined) parts.push(`numCtx=${cfg.numCtx}`);
  if (cfg.embedNumCtx !== undefined) parts.push(`embedNumCtx=${cfg.embedNumCtx}`);
  if (cfg.think !== undefined) parts.push(`think=${cfg.think}`);
  if (cfg.apiKeyEnv) parts.push(`key=${cfg.apiKeyEnv}`);
  return parts.join(':');
}

function buildProvider(
  roleLabel: string,
  embedRole: boolean,
  cfg: ProviderBaseConfig,
  env: NodeJS.ProcessEnv,
  ledger?: UsageLedger,
): LLMProvider {
  const reg = getProviderRegistration(cfg.provider);
  if (!reg) {
    throw new Error(`Unknown provider '${cfg.provider}' for role '${roleLabel}'`);
  }
  return reg.build(cfg, {
    role: roleLabel,
    isEmbedRole: embedRole,
    env,
    ledger,
  });
}

export interface BuildOptions {
  env?: NodeJS.ProcessEnv;
  lenient?: boolean;
  onWarn?: (msg: string) => void;
  /**
   * Persistent usage ledger. Handed to subscription providers (`claude-agent`,
   * `agy`) for surface `'provider'`, and to `LLMDispatcher` for restart-safe
   * metered tracking under surface `'provider-metered'`. Never handed to metered
   * API adapters directly (the dispatcher is the sole `'provider-metered'` writer).
   */
  ledger?: UsageLedger;
  /**
   * User-data directory for live network policy reads (`loadPolicies(userData).network`).
   * Ignored when `getNetworkPolicy` is supplied explicitly.
   */
  userData?: string;
  /** Optional network policy reader override (takes precedence over `userData`). */
  getNetworkPolicy?: () => NetworkPolicy | null;
}

export function buildDispatcherFromConfig(
  models: ModelsConfig,
  opts: BuildOptions = {},
): LLMDispatcher {
  const env = opts.env ?? process.env;
  const providersByKey = new Map<string, LLMProvider>();
  const primaryAssignments: Array<[LLMRole, string]> = [];
  const fallbackAssignments: Array<[LLMRole, string]> = [];
  const offlineAssignments: Array<[LLMRole, string]> = [];
  let hasMeteredNonEmbed = false;

  for (const [role, cfg] of Object.entries(models.roles)) {
    const embedRole = isEmbedRole(role);
    const key = providerKey(role, cfg);
    let provider = providersByKey.get(key);
    if (!provider) {
      try {
        provider = buildProvider(role, embedRole, cfg, env, opts.ledger);
        providersByKey.set(key, provider);
      } catch (err) {
        const msg = `role '${role}' provider build failed: ${err instanceof Error ? err.message : err}`;
        if (opts.lenient) {
          opts.onWarn?.(msg);
          continue;
        }
        throw new Error(msg);
      }
    }
    primaryAssignments.push([role as LLMRole, key]);
    if (!embedRole && providerBilling(provider) === 'metered') {
      hasMeteredNonEmbed = true;
    }

    // Usage-limit fallback: build + dedupe and wire for rate/subscription limit failover.
    if (cfg.fallback) {
      const fbKey = providerKey(role, cfg.fallback);
      let fb = providersByKey.get(fbKey);
      if (!fb) {
        try {
          fb = buildProvider(`${role}.fallback`, embedRole, cfg.fallback, env, opts.ledger);
          providersByKey.set(fbKey, fb);
        } catch (err) {
          const msg = `role '${role}' fallback provider build failed: ${err instanceof Error ? err.message : err}`;
          if (opts.lenient) {
            opts.onWarn?.(msg);
            fb = undefined;
          } else {
            throw new Error(msg);
          }
        }
      }
      if (fb) {
        fallbackAssignments.push([role as LLMRole, fbKey]);
        if (!embedRole && providerBilling(fb) === 'metered') {
          hasMeteredNonEmbed = true;
        }
      }
    }

    // Offline diversion target: must be local and is forbidden on embed roles.
    if (cfg.offline) {
      if (embedRole) {
        const msg = `role '${role}' offline provider is not allowed on embed roles`;
        if (opts.lenient) {
          opts.onWarn?.(msg);
        } else {
          throw new Error(msg);
        }
      } else {
        try {
          if (!getProviderRegistration(cfg.offline.provider)) {
            throw new Error(
              `Unknown provider '${cfg.offline.provider}' for role '${role}.offline'`,
            );
          }
          const configuredLocality = resolveConfiguredLocality(cfg.offline);
          if (configuredLocality !== 'local') {
            throw new Error(
              `offline provider '${cfg.offline.provider}' must have locality 'local' (got '${configuredLocality}')`,
            );
          }
          const offKey = providerKey(role, cfg.offline);
          let off = providersByKey.get(offKey);
          const isNew = !off;
          if (!off) {
            off = buildProvider(`${role}.offline`, false, cfg.offline, env, opts.ledger);
          }
          if (providerLocality(off) !== 'local') {
            throw new Error(
              `offline provider '${cfg.offline.provider}' must have locality 'local' (got '${providerLocality(off)}')`,
            );
          }
          if (isNew) {
            providersByKey.set(offKey, off);
          }
          offlineAssignments.push([role as LLMRole, offKey]);
        } catch (err) {
          const msg = `role '${role}' offline provider build failed: ${err instanceof Error ? err.message : err}`;
          if (opts.lenient) {
            opts.onWarn?.(msg);
          } else {
            throw new Error(msg);
          }
        }
      }
    }
  }

  // Daily metered spend cap (USD). Disabled (0) unless ROBIN_LLM_DAILY_USD_CAP is
  // set; defaults to $10/day when any built non-embed role (primary or fallback) is
  // metered (so embed-only google no longer activates the chat spend cap).
  const defaultDailyCap = hasMeteredNonEmbed ? 10 : 0;
  const capRaw = env.ROBIN_LLM_DAILY_USD_CAP;
  let dailyCostCapUsd = defaultDailyCap;
  if (capRaw !== undefined) {
    const trimmed = capRaw.trim();
    const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      const msg = `Invalid ROBIN_LLM_DAILY_USD_CAP=${JSON.stringify(capRaw)}: must be a finite non-negative number`;
      if (opts.lenient) {
        opts.onWarn?.(msg);
      } else {
        throw new Error(msg);
      }
    } else {
      dailyCostCapUsd = parsed;
    }
  }

  const userData = opts.userData;
  const getNetworkPolicy: (() => NetworkPolicy | null) | undefined =
    opts.getNetworkPolicy ??
    (userData
      ? () => {
          try {
            return loadPolicies(userData).network;
          } catch {
            return null;
          }
        }
      : undefined);

  const d = new LLMDispatcher({
    dailyCostCapUsd,
    ...(opts.ledger ? { ledger: opts.ledger } : {}),
    ...(getNetworkPolicy ? { getNetworkPolicy } : {}),
  });

  for (const [key, provider] of providersByKey) {
    d.register(key, provider);
  }
  for (const [role, key] of primaryAssignments) {
    d.assign(role, key);
  }
  for (const [role, key] of fallbackAssignments) {
    d.assignFallback(role, key);
  }
  for (const [role, key] of offlineAssignments) {
    d.assignOffline(role, key);
  }

  return d;
}
