/**
 * Typed LLM provider outage, auth, and offline errors.
 *
 * Message prefixes are load-bearing across the dispatcher and cognition
 * outage classifiers (e.g. biographer):
 * - `ProviderLimitError` / `SubscriptionLimitError`: starts with `subscription limit: `
 * - `ProviderAuthError`: starts with `provider auth error: `
 * - `OfflineError`: includes `offline (network unavailable)`
 */

export class ProviderLimitError extends Error {
  readonly provider: string;
  readonly retryAfterMs?: number;

  constructor(provider: string, detail: string, retryAfterMs?: number) {
    super(`subscription limit: ${provider}: ${detail}`);
    this.name = 'ProviderLimitError';
    this.provider = provider;
    this.retryAfterMs = retryAfterMs;
  }
}

export class SubscriptionLimitError extends ProviderLimitError {
  constructor(banner: string) {
    super('claude-agent', banner);
    this.name = 'SubscriptionLimitError';
    this.message = `subscription limit: ${banner}`;
    Error.captureStackTrace?.(this, SubscriptionLimitError);
  }
}

export class ProviderAuthError extends Error {
  readonly provider: string;

  constructor(provider: string, detail: string) {
    super(`provider auth error: ${provider}: ${detail}`);
    this.name = 'ProviderAuthError';
    this.provider = provider;
  }
}

export class OfflineError extends Error {
  readonly role: string;

  constructor(role: string) {
    super(`offline (network unavailable): role '${role}' has no local offline provider`);
    this.name = 'OfflineError';
    this.role = role;
  }
}

/**
 * True when an error represents a rate/subscription limit that should trigger
 * provider fallback rather than aborting immediately. Auth and offline errors
 * intentionally return false.
 */
export function isFallbackTriggerError(err: unknown): boolean {
  if (err instanceof ProviderLimitError) return true;
  if (err instanceof ProviderAuthError || err instanceof OfflineError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /subscription limit/i.test(msg);
}
