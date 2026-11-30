import type { UsageLedger } from '../../agent/usage-ledger.ts';
import { isOfflineNetwork, type NetworkPolicy } from '../../lib/network-state.ts';
import { withTimeout } from '../../lib/with-timeout.ts';
import { isFallbackTriggerError, OfflineError } from './errors.ts';
import {
  type EmbedOptions,
  type InvokeRequest,
  type InvokeResult,
  type LLMProvider,
  type LLMRole,
  providerBilling,
  providerLocality,
} from './types.ts';

/**
 * Default ceiling for any LLM invocation (5 min). Bug F mitigation: every
 * provider call now passes through `withTimeout` so a hung Ollama (or any
 * provider) request cannot block the caller indefinitely. The dispatcher is
 * the single chokepoint — adding a new caller anywhere in the codebase
 * automatically picks up the ceiling. Handlers wanting tighter bounds
 * override per-call via `req.timeoutMs`.
 *
 * 5 min picked well above legitimate worst-case (qwen3:14b reasoning runs at
 * ~30-60s, with rare cold-start outliers around 2 min). Tighter risks
 * flagging real work as failures; looser leaves Scheduler.tickOnce blocked
 * past the lease TTL.
 */
const DEFAULT_INVOKE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_EMBED_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_METERED_SURFACE = 'provider-metered';

/**
 * Thrown when the daily LLM spend cap is reached. Its message contains
 * "spend cap exceeded" so callers' LLM-unavailable detection (e.g. the
 * biographer circuit breaker) treats it like a transient outage — aborting
 * the tick WITHOUT advancing the cursor or writing empty results — rather
 * than a per-chunk failure that would silently lose extraction. This is the
 * load-bearing safety property when moving from $0 local to per-token cloud:
 * a runaway loop (cf. the biographer restart-loop) trips the cap and stops,
 * instead of burning money.
 */
export class SpendCapError extends Error {
  constructor(
    public readonly spentUsd: number,
    public readonly capUsd: number,
  ) {
    super(`LLM daily spend cap exceeded: $${spentUsd.toFixed(2)} ≥ $${capUsd.toFixed(2)}`);
    this.name = 'SpendCapError';
  }
}

export interface LLMDispatcherOptions {
  /** Override the default invoke ceiling. Used by tests; production should use the default. */
  defaultInvokeTimeoutMs?: number;
  /** Override the default embed ceiling. Used by tests; production should use the default. */
  defaultEmbedTimeoutMs?: number;
  /**
   * Daily spend ceiling (USD) across metered `invoke` calls. When the rolling
   * UTC-day total reaches this, further metered invokes throw `SpendCapError`
   * until the day rolls over. `undefined`/`0` disables the cap (e.g. local
   * Ollama or subscription-only setups). Embeddings are negligible + interactive
   * (recall), so they are never blocked.
   */
  dailyCostCapUsd?: number;
  /**
   * Persistent SQLite-backed ledger for restart-safe metered spend tracking.
   * When supplied, `LLMDispatcher` records metered invokes under `meteredSurface`
   * (default `'provider-metered'`) and reads daily totals from SQLite instead of
   * process memory.
   */
  ledger?: UsageLedger;
  /** Surface name for metered provider rows in `UsageLedger` (default `'provider-metered'`). */
  meteredSurface?: string;
  /** Live network policy reader for offline / local-only diversion. */
  getNetworkPolicy?: () => NetworkPolicy | null;
}

export class LLMDispatcher {
  private providers = new Map<string, LLMProvider>();
  private roleAssignments = new Map<LLMRole, string>();
  private fallbackAssignments = new Map<LLMRole, string>();
  private offlineAssignments = new Map<LLMRole, string>();
  private defaultInvokeTimeoutMs: number;
  private defaultEmbedTimeoutMs: number;
  private dailyCostCapUsd: number;
  private ledger?: UsageLedger;
  private meteredSurface: string;
  private getNetworkPolicy?: () => NetworkPolicy | null;
  private spentUsd = 0;
  private spendDay = '';

  constructor(opts: LLMDispatcherOptions = {}) {
    this.defaultInvokeTimeoutMs = opts.defaultInvokeTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS;
    this.defaultEmbedTimeoutMs = opts.defaultEmbedTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
    this.dailyCostCapUsd = opts.dailyCostCapUsd ?? 0;
    this.ledger = opts.ledger;
    this.meteredSurface = opts.meteredSurface ?? DEFAULT_METERED_SURFACE;
    this.getNetworkPolicy = opts.getNetworkPolicy;
  }

  /** Configured daily metered spend ceiling (USD). `0` = disabled. */
  getDailyCostCapUsd(): number {
    return this.dailyCostCapUsd;
  }

  /** Today's accumulated metered invoke spend (USD), for telemetry/health surfacing. */
  getDailySpendUsd(): number {
    if (this.ledger) {
      return this.ledger.dailyTotalUsd(this.meteredSurface);
    }
    this.rollDay();
    return this.spentUsd;
  }

  private rollDay(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.spendDay) {
      this.spendDay = today;
      this.spentUsd = 0;
    }
  }

  private checkMeteredCap(target: LLMProvider): void {
    if (this.dailyCostCapUsd <= 0) return;
    if (providerBilling(target) !== 'metered') return;
    const spent = this.getDailySpendUsd();
    if (spent >= this.dailyCostCapUsd) {
      throw new SpendCapError(spent, this.dailyCostCapUsd);
    }
  }

  register(name: string, provider: LLMProvider): void {
    this.providers.set(name, provider);
  }

  assign(role: LLMRole, providerName: string): void {
    if (!this.providers.has(providerName)) {
      throw new Error(`Provider '${providerName}' not registered`);
    }
    this.roleAssignments.set(role, providerName);
  }

  /**
   * Register a usage-limit fallback for a role: when the primary provider throws
   * a usage-limit outage (ProviderLimitError / SubscriptionLimitError), `invoke`
   * retries the same request once against `providerName`. No-op unless the primary
   * actually hits a usage limit — a healthy primary never touches the fallback.
   */
  assignFallback(role: LLMRole, providerName: string): void {
    if (!this.providers.has(providerName)) {
      throw new Error(`Fallback provider '${providerName}' not registered`);
    }
    this.fallbackAssignments.set(role, providerName);
  }

  /**
   * Register a local offline diversion provider for a non-embed role: when network
   * policy is `offline`/`unreachable` (or `local-only` such as quiet hours), a cloud
   * primary diverts to this local provider instead of failing or hitting the network.
   */
  assignOffline(role: LLMRole, providerName: string): void {
    if (role === 'embed' || role === 'embed-local') {
      throw new Error(`Role '${role}' cannot have an offline provider (embed roles never divert)`);
    }
    const provider = this.providers.get(providerName);
    if (!provider) {
      throw new Error(`Offline provider '${providerName}' not registered`);
    }
    const locality = providerLocality(provider);
    if (locality !== 'local') {
      throw new Error(
        `Offline provider '${providerName}' for role '${role}' must have locality 'local' (got '${locality}')`,
      );
    }
    this.offlineAssignments.set(role, providerName);
  }

  getProvider(role: LLMRole): LLMProvider {
    const name = this.roleAssignments.get(role);
    if (!name) throw new Error(`No provider assigned for role '${role}'`);
    const p = this.providers.get(name);
    if (!p) throw new Error(`Provider '${name}' missing (assigned but not registered)`);
    return p;
  }

  /** The role's usage-limit fallback provider, if one was assigned (else undefined). */
  getFallbackProvider(role: LLMRole): LLMProvider | undefined {
    const name = this.fallbackAssignments.get(role);
    return name ? this.providers.get(name) : undefined;
  }

  /** The role's local offline diversion provider, if one was assigned (else undefined). */
  getOfflineProvider(role: LLMRole): LLMProvider | undefined {
    const name = this.offlineAssignments.get(role);
    return name ? this.providers.get(name) : undefined;
  }

  async invoke(role: LLMRole, req: InvokeRequest): Promise<InvokeResult> {
    const primary = this.getProvider(role);
    const ms = req.timeoutMs ?? this.defaultInvokeTimeoutMs;
    // Stamp effective timeoutMs and role so adapters (e.g. agy --print-timeout)
    // and shared provider instances can honor both.
    req = { ...req, role, timeoutMs: ms };

    const net = this.getNetworkPolicy?.() ?? null;
    const offline = net ? isOfflineNetwork(net) : false;
    const localOnly = net?.mode === 'local-only';

    let target: LLMProvider = primary;
    if (providerLocality(primary) === 'cloud') {
      const offlineProvider = this.getOfflineProvider(role);
      if (offline) {
        if (!offlineProvider) throw new OfflineError(role);
        target = offlineProvider;
      } else if (localOnly && offlineProvider) {
        target = offlineProvider;
      }
    }

    // Metered spend cap (checked per target so local & subscription roles are never
    // blocked by a tripped metered cap, while runaway metered loops stop cleanly).
    this.checkMeteredCap(target);

    let executed: LLMProvider = target;
    let result: InvokeResult;
    try {
      result = await withTimeout(target.invoke(req), ms, `LLMDispatcher.invoke role=${role}`);
    } catch (err) {
      // Usage-limit fallback (e.g. reasoning=Sonnet → Opus, or agy → claude-agent):
      // when the primary is rate/subscription limited, retry the SAME request once on
      // the role's fallback provider. Auth errors, bad output, timeouts, offline errors,
      // and the spend cap propagate immediately.
      const fbName = this.fallbackAssignments.get(role);
      const fb = fbName ? this.providers.get(fbName) : undefined;
      if (!fb || !isFallbackTriggerError(err)) throw err;
      if (
        (offline || (localOnly && providerLocality(target) === 'local')) &&
        providerLocality(fb) === 'cloud'
      ) {
        throw err;
      }
      this.checkMeteredCap(fb);
      executed = fb;
      result = await withTimeout(
        fb.invoke(req),
        ms,
        `LLMDispatcher.invoke role=${role} fallback=${fbName}`,
      );
    }

    const costUsd = result.costUsd ?? 0;
    if (providerBilling(executed) === 'metered' && costUsd > 0) {
      if (this.ledger) {
        this.ledger.record({
          surface: this.meteredSurface,
          label: role,
          subtype: executed.name,
          costUsd,
          inputTokens: result.usage?.inputTokens ?? 0,
          outputTokens: result.usage?.outputTokens ?? 0,
          turns: 1,
          status: 'success',
        });
      } else if (this.dailyCostCapUsd > 0) {
        this.rollDay();
        this.spentUsd += costUsd;
      }
    }
    return result;
  }

  /** Embeddings NEVER divert to `role.offline` (vector spaces are model-specific). */
  embed(role: LLMRole, text: string | string[], opts?: EmbedOptions): Promise<number[][]> {
    const p = this.getProvider(role);
    if (!p.embed) throw new Error(`Provider '${p.name}' does not support embeddings`);
    const ms = opts?.timeoutMs ?? this.defaultEmbedTimeoutMs;
    return withTimeout(
      p.embed(text, { ...opts, timeoutMs: ms }),
      ms,
      `LLMDispatcher.embed role=${role}`,
    );
  }
}
