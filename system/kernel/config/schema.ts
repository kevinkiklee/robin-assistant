import { z } from 'zod';

export const networkModeSchema = z.enum(['online', 'local-only', 'offline']);
export type NetworkMode = z.infer<typeof networkModeSchema>;

export const powerSchema = z.object({
  state: z.enum(['active', 'paused', 'off']).default('active'),
  // Provenance of the current state, persisted so it survives daemon restarts.
  // `set_by` lets the power auto-monitor distinguish an auto-applied pause (which
  // it may auto-resume on AC) from a deliberate manual pause (which it must not
  // silently override). `since` is the ISO timestamp the state last changed — used
  // for operator-facing messaging and the scheduler-stall alarm. Both optional so
  // pre-existing policies.yaml files (and tests) parse without them.
  set_by: z.enum(['user', 'auto']).optional(),
  since: z.string().optional(),
  // Why the power monitor applied the current state (`battery`, `low_power_mode`).
  // Only meaningful with `set_by: auto`; cleared on any manual change.
  reason: z.string().optional(),
  auto: z
    .object({
      on_low_power_mode: z.enum(['active', 'paused']).optional(),
      on_battery_below_pct: z.number().int().min(0).max(100).optional(),
      auto_resume_on_ac: z.boolean().default(true),
      quiet_hours: z
        .object({
          start: z.string().regex(/^\d{2}:\d{2}$/),
          end: z.string().regex(/^\d{2}:\d{2}$/),
          mode: networkModeSchema.default('local-only'),
        })
        .optional(),
    })
    .default({ auto_resume_on_ac: true }),
});

export const captureSchema = z.object({
  enabled: z.boolean().default(true),
  expires_at: z.string().datetime().optional(),
  blocked_paths: z.array(z.string()).default([]),
});

// `mode` gates the scheduler: `offline` halts it, `local-only` lets through only
// jobs that never leave the machine (LOCAL_ONLY_JOBS in kernel/runtime/daemon.ts).
// The power monitor switches it for `power.auto.quiet_hours`, `on_metered` and an
// unreachable internet (always `local-only`, reason `unreachable`),
// recording provenance like `power.set_by` so it never overrides a manual choice
// inside the same rule window and can restore the mode it replaced.
export const networkSchema = z.object({
  mode: networkModeSchema.default('online'),
  // Applied when macOS reports the current network path as expensive (Personal
  // Hotspot, cellular) or constrained (Low Data Mode, set per Wi-Fi network in
  // System Settings). SSIDs aren't readable by a background process on current
  // macOS, so there is no SSID list.
  on_metered: networkModeSchema.optional(),
  set_by: z.enum(['user', 'auto']).optional(),
  since: z.string().optional(),
  // Active auto rules when set_by is auto, '+'-joined: 'quiet_hours', 'metered', 'unreachable'.
  reason: z.string().optional(),
  // The mode the monitor replaced; restored when the last rule clears.
  prior_mode: networkModeSchema.optional(),
  // ISO time the auto `unreachable` rule last cleared (internet back). Anchors
  // the reconnect grace (RECONNECT_GRACE_MS in lib/power-auto/rules.ts) so only
  // the end of an outage, not quiet hours or a manual `robin online`, quiets
  // network-dependent invariants while held work drains.
  unreachable_cleared_at: z.string().optional(),
});

// Per-integration staleness alerting overrides for the integration-staleness
// invariant. `exempt` silences an integration entirely (e.g. one that legitimately
// has no fresh data for long stretches). The multipliers scale how many nominal
// cadences must pass with no successful tick before warn / critical fire; the
// invariant applies the defaults (3× / 10×) when a field is absent. Keyed by
// integration instance name. Default {} so existing policies.yaml without an
// alerts block still parses.
export const alertsPolicySchema = z
  .object({
    staleness: z
      .record(
        z.string(),
        z.object({
          exempt: z.boolean().optional(),
          warn_multiplier: z.number().positive().optional(), // default 3 applied in invariant
          critical_multiplier: z.number().positive().optional(), // default 10 applied in invariant
        }),
      )
      .default({}),
  })
  .default({ staleness: {} });

// Notifications surface here are operational, not content — daemon-unhealthy alerts,
// critical invariant failures, things the daemon couldn't recover from on its own.
// User-facing reminders / journal pings live elsewhere (the daily-brief job, etc.).
export const notificationsSchema = z.object({
  health: z.boolean().default(true),
});

export const linearConfigSchema = z.object({
  read_window_days: z.number().int().positive().default(14),
});

// Biographer (entity/relation extraction + claim drafting) tuning.
export const biographerConfigSchema = z.object({
  // Second-pass claim drafting: extract durable declarative facts into the
  // belief_candidates review queue. Separately gated so it can be disabled
  // without touching the hard-won entity/relation extraction stability ceilings.
  draftClaims: z.boolean().default(true),
  // Phase D personal-domain allowlist kill-switch. When true (default), claims
  // and entities outside PERSONAL_DOMAINS are dropped at extraction. Set to
  // false in policies.yaml to restore the old unrestricted ingestion behaviour
  // without a daemon restart.
  domainGating: z.boolean().default(true),
});

// Behavioral Habit Inference (Phase 2) policy. Restart-free config (resolved at
// handler time, same mechanism as biographer.domainGating) for the habit engine's
// master kill-switch and the soft→preference graduation thresholds. Defaults are
// conservative — graduation is rare by design (design §8).
export const behaviorConfigSchema = z.object({
  // Master kill-switch for the habit-inference engine (Tier A + Tier B). Default ON;
  // set false in policies.yaml to halt habit reinforcement/synthesis without a restart.
  enabled: z.boolean().default(true),
  // K: minimum support_count (across ≥2 distinct streams) for a soft habit to graduate.
  graduationSupport: z.number().int().positive().default(4),
  // X: minimum sustained age in weeks before a soft habit may graduate (not a spike).
  graduationWeeks: z.number().int().positive().default(3),
  // Personalization wire (design §9, Goal A). When true (default), the auto-recall
  // UserPromptSubmit hook injects up to 1–2 topically-relevant habits per turn as a
  // SEPARATE, softer-labeled hint block ("inferred tendency — hint, not fact") with its
  // own small budget — it never competes with the factual memory slots. Set false to
  // halt habit injection without a restart; factual recall is unaffected either way.
  injectHabits: z.boolean().default(true),
  // (surfaceInBrief removed 2026-10-31: its only output was the brief's 📝 Learned
  // section, which the operator removed. A stale key in policies.yaml is ignored.)
});

// Recommendation→Action Loop (Phase 1) policy. Restart-free config (resolved at handler
// time, same mechanism as behavior.*) for the linker's master kill-switch, how far back
// it scans behavioral signals, and the default expiry for recs with no explicit expiry.
export const recommendationsConfigSchema = z.object({
  // Master kill-switch for the recommendation→action linker. Default ON; set false in
  // policies.yaml to halt linking/expiry/emission without a restart.
  enabled: z.boolean().default(true),
  // How far back (days) the linker scans behavioral signals when matching open recs.
  linkWindowDays: z.number().int().positive().default(60),
  // Default expiry (days) applied to recs with no explicit `expires_at`.
  defaultExpiryDays: z.number().int().positive().default(90),
  // Render the open-loops section in the daily-brief skeleton (design 2026-08-10 §5).
  // Kill-switch: set false in policies.yaml to drop the section without a rebuild.
  briefOpenLoops: z.boolean().default(true),
  // Inject topic-matched open recommendations into auto-recall (conversation
  // resurfacing, design 2026-08-10 §5). Kill-switch like briefOpenLoops.
  injectOpenLoops: z.boolean().default(true),
  // Attention feedback: the brief gives fewer open-loop slots to a domain whose advice is
  // rarely acted on. Kill-switch like briefOpenLoops.
  attentionFeedback: z.boolean().default(true),
  // A domain needs at least this many resolved recs before its acted-rate can lower its cap.
  feedbackMinResolved: z.number().int().positive().default(20),
  // A domain is "low" when its acted-rate is below this fraction of the overall acted-rate.
  feedbackLowRatio: z.number().positive().default(0.5),
});

// Recommendation session-scan backfill (Phase 1.1) policy. Restart-free config (resolved at
// handler time, same mechanism as recommendations.*) for the weekly LLM job that recovers
// substantive recommendations Robin made but never logged. Separate block from
// `recommendations` because this is the deferred LLM SAFETY NET (a paid weekly call), gated
// independently of the always-on deterministic linker.
export const recommendationScanConfigSchema = z.object({
  // Master kill-switch for the session-scan backfill. Default ON; set false in policies.yaml
  // to halt the weekly LLM backfill without a restart (the deterministic linker is unaffected).
  enabled: z.boolean().default(true),
  // How far back (days) a session counts as "recent" for the backfill to re-read.
  windowDays: z.number().int().positive().default(14),
  // Per-run cost budget (USD) for the single StructuredOutput extraction call. Verified
  // post-call; output is discarded and the cursor is not advanced on overspend.
  budgetUsd: z.number().nonnegative().default(1.0),
});

// Domain scouts (value-loops plan 3) policy. Restart-free config (resolved at handler
// time, same mechanism as recommendations.*) for the weekly per-domain event-stream
// scans that propose gated recommendation candidates. A master kill-switch plus one
// switch per scout, so a single misbehaving domain can be silenced without halting
// the rest — each cron dispatch resolves `enabled && <domain>` before running.
export const scoutsConfigSchema = z.object({
  // Master kill-switch for ALL domain scouts. Default ON; set false in policies.yaml
  // to halt every weekly scout pass (one paid LLM call each) without a restart.
  enabled: z.boolean().default(true),
  // Per-domain kill-switches. Each gates only its own weekly scout pass.
  finance: z.boolean().default(true),
  health: z.boolean().default(true),
  travel: z.boolean().default(true),
  career: z.boolean().default(true),
  social: z.boolean().default(true),
});

export const agentBackendIdSchema = z.enum(['claude', 'agy']);
export type AgentBackendId = z.infer<typeof agentBackendIdSchema>;

export const agentEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

export const agentHandlerOverrideSchema = z.object({
  backend: agentBackendIdSchema.optional(),
  fallback_backend: agentBackendIdSchema.optional(),
  model: z.string().optional(),
  effort: agentEffortSchema.optional(),
});
export type AgentHandlerOverride = z.infer<typeof agentHandlerOverrideSchema>;

// Agent SDK execution policy: master kill-switch, backend routing & per-handler
// overrides, per-surface daily spend caps, default session bounds
// (model/turns/timeout/budget), write-isolation toggle, pool-credit-exhaustion
// notification toggle, and the pool-billing switch. Nested blocks each carry
// per-field defaults so a partial override fills in siblings.
export const agentSchema = z.object({
  // OFF by default: agentic runs make real, paid SDK calls and the feature needs
  // live activation (route a provider role, wire MCP servers, validate pool
  // billing post-2026-06-15). Operators opt in by setting `enabled: true`.
  enabled: z.boolean().default(false),
  backend: agentBackendIdSchema.default('claude'),
  fallback_backend: agentBackendIdSchema.optional(),
  handlers: z.record(z.string(), agentHandlerOverrideSchema).default({}),
  // prefault({}) (not default({})) so a missing or partial nested block still runs
  // the inner per-field defaults — default({}) would store the bare {} verbatim.
  caps: z
    .object({
      agentic_on_demand_daily_usd: z.number().nonnegative().default(50),
      agentic_autonomous_daily_usd: z.number().nonnegative().default(25),
    })
    .prefault({}),
  session: z
    .object({
      default_model: z.string().default('claude-sonnet-5-5'),
      default_max_turns: z.number().int().positive().default(30),
      default_timeout_ms: z.number().int().positive().default(1_800_000),
      default_max_budget_usd: z.number().nonnegative().default(5),
    })
    .prefault({}),
  write: z
    .object({
      file_checkpointing: z.boolean().default(true),
    })
    .prefault({}),
  credit: z
    .object({
      notify_on_exhaustion: z.boolean().default(true),
    })
    .prefault({}),
  bill_to_pool: z.boolean().default(true),
  // Land a verified K (health-remediation) branch on main without review when it
  // clears system/agent/auto-land.ts's gate (scope, size, test, typecheck, lint,
  // tests). false = every K branch waits for review, as before 2026-10-31.
  auto_land: z.boolean().default(true),
  // 'auto' rotates across Claude credentials when one is limited; 'manual' only
  // notifies and waits for the operator to switch (credentials/chain.ts).
  account_rotation: z.enum(['auto', 'manual']).default('auto'),
});

// Memory trust policy. `structuredSources` names the `events.source` values whose
// text is machine-generated structured data (no free text a third party can write),
// so evidence from them can back a belief without operator review. A policy key,
// not a tuning key: widening it widens what can enter long-term memory unreviewed.
export const memoryPolicySchema = z.object({
  structuredSources: z.array(z.string()).default(['weather', 'finance_quote']),
});

// Follow-ups the operator said they would do (stored as recommendations of kind
// 'followup'): master switch, days until an unclosed one expires, and how many
// the daily brief may show.
export const followupsPolicySchema = z.object({
  enabled: z.boolean().default(true),
  expiryDays: z.number().int().positive().default(14),
  briefSlots: z.number().int().nonnegative().default(3),
});

// Check-in nudges about open follow-ups. `log` records what would be sent; `send`
// delivers it. Default is `log`, so nothing notifies until the operator opts in.
export const checkInPolicySchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(['log', 'send']).default('log'),
  maxSendsPerDay: z.number().int().nonnegative().default(2),
  minGapHours: z.number().nonnegative().default(3),
});

// Write actions (Gmail drafts, calendar holds, approved sends). Master switch is
// off by default, so nothing writes until the operator opts in. `approvalTtlHours`
// is how long a send approval stays valid (max one week).
export const actionsPolicySchema = z.object({
  enabled: z.boolean().default(false),
  approvalTtlHours: z.number().positive().max(168).default(24),
  notifyOnApproval: z.boolean().default(true),
});

// Auto-recall locality policy. `preferLocal` routes recall embedding queries to
// `embed-local` (with cloud fallback on failure); `autoPreferLocal` enables the
// Approach-B automatic fallback via config alone when needed.
export const recallPolicySchema = z.object({
  preferLocal: z.boolean().default(false),
  autoPreferLocal: z.boolean().optional(),
});

export const policiesSchema = z
  .object({
    power: powerSchema.optional(),
    capture: captureSchema.optional(),
    network: networkSchema.optional(),
    alerts: alertsPolicySchema.optional(),
    notifications: notificationsSchema.optional(),
    linear: linearConfigSchema.optional(),
    biographer: biographerConfigSchema.optional(),
    behavior: behaviorConfigSchema.optional(),
    recommendations: recommendationsConfigSchema.optional(),
    recommendationScan: recommendationScanConfigSchema.optional(),
    scouts: scoutsConfigSchema.optional(),
    agent: agentSchema.optional(),
    memory: memoryPolicySchema.optional(),
    followups: followupsPolicySchema.optional(),
    checkIn: checkInPolicySchema.optional(),
    actions: actionsPolicySchema.optional(),
    recall: recallPolicySchema.optional(),
  })
  .transform((data) => ({
    power: powerSchema.parse(data.power ?? {}),
    capture: captureSchema.parse(data.capture ?? {}),
    network: networkSchema.parse(data.network ?? {}),
    alerts: alertsPolicySchema.parse(data.alerts ?? {}),
    notifications: notificationsSchema.parse(data.notifications ?? {}),
    linear: linearConfigSchema.parse(data.linear ?? {}),
    biographer: biographerConfigSchema.parse(data.biographer ?? {}),
    behavior: behaviorConfigSchema.parse(data.behavior ?? {}),
    recommendations: recommendationsConfigSchema.parse(data.recommendations ?? {}),
    recommendationScan: recommendationScanConfigSchema.parse(data.recommendationScan ?? {}),
    scouts: scoutsConfigSchema.parse(data.scouts ?? {}),
    agent: agentSchema.parse(data.agent ?? {}),
    memory: memoryPolicySchema.parse(data.memory ?? {}),
    followups: followupsPolicySchema.parse(data.followups ?? {}),
    checkIn: checkInPolicySchema.parse(data.checkIn ?? {}),
    actions: actionsPolicySchema.parse(data.actions ?? {}),
    recall: recallPolicySchema.parse(data.recall ?? {}),
  }));

export type Policies = z.infer<typeof policiesSchema>;

// Shared provider fields (everything except `fallback` and `offline`). Factored out
// so a role's `fallback` and `offline` targets reuse the exact same shape WITHOUT
// recursively nesting another fallback/offline layer.
export const providerBaseSchema = z.object({
  provider: z.string(),
  model: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  // Optional binary path override for CLI-backed providers (e.g. agy).
  binaryPath: z.string().optional(),
  // Optional locality override for providers whose endpoint cannot be inferred from
  // baseUrl alone (e.g. openai-compat on a LAN IP or SSH tunnel).
  locality: z.enum(['local', 'cloud']).optional(),
  // Optional Ollama tuning. numCtx caps the context window (smaller = less KV-cache
  // memory + faster) — extraction/summary chunks are small, so the model's default
  // 256K context just wastes ~10GB of unified memory. embedNumCtx caps /api/embed's
  // num_ctx separately (defaulting to 4096 in OllamaProvider). think toggles qwen3.x
  // thinking mode; false skips the reasoning phase for big speed wins on structured tasks.
  numCtx: z.number().int().positive().optional(),
  embedNumCtx: z.number().int().positive().optional(),
  think: z.boolean().optional(),
  // Cloud-provider tuning. maxTokens bounds output (prevents runaway cost/generation —
  // load-bearing for cloud where output is billed). embedModel/embedDims are used by
  // providers that serve both chat + embeddings (google) when the embed role needs a
  // different model/dimension than the chat model.
  maxTokens: z.number().int().positive().optional(),
  embedModel: z.string().optional(),
  embedDims: z.number().int().positive().optional(),
  // Reasoning effort (`Options.effort` for claude-agent / `--effort` for agy). 'low' =
  // minimal thinking, fastest responses — for high-volume structured judging
  // (classify) where Sonnet's default thinking spent ~60-70s per 25-item batch.
  // Unset = adapter default, i.e. unchanged behavior.
  effort: agentEffortSchema.optional(),
});

export type ProviderBaseConfig = z.infer<typeof providerBaseSchema>;

export const providerConfigSchema = providerBaseSchema.extend({
  // Usage-limit fallback: a SECOND provider used ONLY when the primary reports a
  // usage-limit outage (ProviderLimitError / SubscriptionLimitError — a weekly/daily
  // subscription cap, 429 exhaustion, or an empty completion). The dispatcher retries
  // the SAME request once against it. NOT triggered by bad output, timeouts, auth
  // errors, offline mode, or the spend cap.
  fallback: providerBaseSchema.optional(),
  // Offline diversion target: a local provider (`locality === 'local'`) used when
  // network policy is offline/unreachable (or local-only such as quiet hours).
  // Forbidden on `embed` and `embed-local` roles (separate vector spaces).
  offline: providerBaseSchema.optional(),
});

export const modelsSchema = z.object({
  roles: z.record(z.string(), providerConfigSchema).default({}),
});

export type ProviderConfig = z.infer<typeof providerConfigSchema>;
export type ModelsConfig = z.infer<typeof modelsSchema>;
