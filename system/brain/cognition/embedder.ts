import type { NetworkMode } from '../../kernel/config/schema.ts';
import { isOnBattery } from '../../lib/power-source.ts';
import {
  countPendingLocal,
  LOCAL_EMBED_WINDOW,
  LOCAL_MODEL_CHANGED_MSG,
  localEmbedRole,
  type ReindexReport,
  runReindexCore,
} from '../../surfaces/cli/reindex.ts';
import type { LLMDispatcher } from '../llm/dispatcher.ts';
import { embedPendingCorrections } from '../memory/correction-recall.ts';
import type { RobinDb } from '../memory/db.ts';
import { isNoSuchTable } from '../memory/vec-local.ts';
import { embedPendingHabitsLocal } from './behavior/habit-recall.ts';

/**
 * Cognition job: pick up events_content rows whose embedding is NULL and embed them
 * in a bounded batch. Runs on cron from the scheduler (registerCognitionJobs).
 *
 * Why a batch ceiling: the daemon is meant to stay responsive — one cron tick should
 * not spin Ollama for an hour. 200 rows × ~600ms ≈ 2 minutes per tick on a recent Apple
 * Silicon Mac with qwen3-embedding:8b. Backlogs drain over multiple ticks; the cron is idempotent
 * (only one pending row per name) so ticks never overlap.
 *
 * Skips cleanly with `embedder: no-embed-role` when models.yaml lacks an `embed`
 * role — same behavior as `robin reindex` would have on the CLI.
 */
export interface EmbedderResult {
  status: 'ok' | 'skipped' | 'no-embed';
  embedded: number;
  failed: number;
  total_eligible: number;
  message?: string;
  /** Corrections (re)embedded into correction_embeddings this tick. */
  corrections_embedded?: number;
  /** Rows embedded into the local index (events_vec_local) this tick. */
  local_embedded: number;
  local_failed: number;
  /** True when the Gemini pass was skipped because the network mode is not online. */
  gemini_skipped_offline: boolean;
  /** True when the local pass ran this tick (an embed-local role is configured). */
  local_pass?: boolean;
  /** True when on battery with >50 pending local rows (bulk backfill paused; capped <=10 new rows). */
  local_battery_paused?: boolean;
  /** Total eligible pending local rows observed when battery pause engaged. */
  local_pending?: number;
}

export interface EmbedderOptions {
  /** policies.yaml network.mode; anything but 'online' skips the Gemini pass. Default 'online'. */
  networkMode?: NetworkMode;
  /** Override battery check for testing (default: `isOnBattery` from `lib/power-source`). */
  isOnBattery?: () => boolean;
}

export const EMBEDDER_BATCH = 200;
export const EMBEDDER_LOCAL_WINDOW = LOCAL_EMBED_WINDOW;
export const BATTERY_PENDING_THRESHOLD = 50;
export const BATTERY_LIVE_CAP = 10;

function hasBatteryPauseCursor(db: RobinDb): boolean {
  try {
    return (
      db.prepare(`SELECT 1 FROM local_embed_meta WHERE key = 'local_battery_cursor'`).get() !==
      undefined
    );
  } catch (err) {
    if (isNoSuchTable(err)) return false;
    throw err;
  }
}

export async function runEmbedder(
  db: RobinDb,
  llm: LLMDispatcher | null,
  batch: number = EMBEDDER_BATCH,
  opts: EmbedderOptions = {},
): Promise<EmbedderResult> {
  const base = { local_embedded: 0, local_failed: 0, gemini_skipped_offline: false };
  if (!llm) {
    return {
      status: 'no-embed',
      embedded: 0,
      failed: 0,
      total_eligible: 0,
      message: 'no LLM',
      ...base,
    };
  }
  const online = (opts.networkMode ?? 'online') === 'online';
  const hasLocal = localEmbedRole(llm) !== null;

  // Gemini pass: unchanged behavior online; skipped (not failed) off-network.
  let report: ReindexReport = {
    ts: new Date().toISOString(),
    total_eligible: 0,
    embedded: 0,
    failed: 0,
    errors: [],
    duration_ms: 0,
  };
  let correctionsEmbedded = 0;
  let geminiError: string | undefined;
  if (online) {
    try {
      report = await runReindexCore(db, llm, { limit: batch });
    } catch (err) {
      // A Gemini-side throw must not stop the local pass: record it and fall through.
      geminiError = err instanceof Error ? err.message : String(err);
      if (!hasLocal) {
        return {
          status: 'skipped',
          embedded: 0,
          failed: 0,
          total_eligible: 0,
          message: geminiError,
          ...base,
        };
      }
    }
    if (
      !geminiError &&
      report.errors.some((e) => e.includes('no embed role configured')) &&
      !hasLocal
    ) {
      return {
        status: 'no-embed',
        embedded: 0,
        failed: 0,
        total_eligible: report.total_eligible,
        message: 'no embed role configured in models.yaml',
        ...base,
      };
    }
    // Corrections live outside events_content, so they get their own small embed pass
    // (correction_embeddings, migration 040) on the same tick. Best-effort: a failure
    // here never fails the content embedder — the rows just stay pending.
    if (!geminiError) {
      try {
        correctionsEmbedded = (await embedPendingCorrections(db, llm)).embedded;
      } catch {
        correctionsEmbedded = 0;
      }
    }
  } else if (!hasLocal) {
    return {
      status: 'no-embed',
      embedded: 0,
      failed: 0,
      total_eligible: 0,
      message: `network mode ${opts.networkMode}: Gemini pass skipped and no embed-local role configured`,
      gemini_skipped_offline: true,
      local_embedded: 0,
      local_failed: 0,
    };
  }

  // Local pass: independent of Gemini state; fills events_vec_local (and the local
  // correction + habit caches) so offline/local recall stays fresh. Never throws.
  let localEmbedded = 0;
  let localFailed = 0;
  let localBatteryPaused = false;
  let localPending: number | undefined;
  let message: string | undefined = geminiError;
  if (hasLocal) {
    try {
      const onBattery = (opts.isOnBattery ?? isOnBattery)();
      let batteryCap: number | undefined;
      if (onBattery) {
        const pending = countPendingLocal(db);
        if (pending > BATTERY_PENDING_THRESHOLD || (pending > 0 && hasBatteryPauseCursor(db))) {
          batteryCap = Math.min(batch, BATTERY_LIVE_CAP);
          localBatteryPaused = true;
          localPending = pending;
        }
      }
      const local = await runReindexCore(db, llm, {
        limit: batch,
        space: 'local',
        embedWindow: EMBEDDER_LOCAL_WINDOW,
        ...(batteryCap !== undefined ? { batteryCap } : {}),
      });
      localEmbedded = local.embedded;
      localFailed = local.failed;
      const localMsg = local.errors.includes(LOCAL_MODEL_CHANGED_MSG)
        ? LOCAL_MODEL_CHANGED_MSG
        : local.errors.length > 0 && local.embedded === 0
          ? local.errors[0]
          : undefined;
      if (localMsg) message = message ? `${message}; ${localMsg}` : localMsg;
      if (!localMsg) {
        try {
          await embedPendingCorrections(db, llm, { space: 'local' });
        } catch {
          // best-effort, rows stay pending
        }
        try {
          await embedPendingHabitsLocal(db, llm);
        } catch {
          // best-effort, rows stay pending
        }
      }
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    status: geminiError ? 'skipped' : 'ok',
    local_pass: hasLocal,
    ...(hasLocal ? { local_battery_paused: localBatteryPaused } : {}),
    ...(localPending !== undefined ? { local_pending: localPending } : {}),
    embedded: report.embedded,
    failed: report.failed,
    total_eligible: report.total_eligible,
    corrections_embedded: correctionsEmbedded,
    local_embedded: localEmbedded,
    local_failed: localFailed,
    gemini_skipped_offline: !online,
    ...(message ? { message } : {}),
  };
}

/** Re-warn about "off-network and no embed-local role" at most this often. */
export const OFFLINE_NO_LOCAL_WARN_MS = 60 * 60_000;
/** Re-log info about battery-paused bulk backfill at most this often. */
export const BATTERY_PAUSE_INFO_MS = 60 * 60_000;

export interface EmbedderWarning {
  level?: 'warn' | 'info';
  fields: Record<string, unknown>;
  msg: string;
}

/**
 * What the `embedder.run` job logs for one result. A healthy idle tick logs
 * nothing. A non-ok status with the local pass run says only the Gemini side is
 * stuck (not "not running"). Off-network without an `embed-local` role is a
 * steady state, not news every minute: logged once per OFFLINE_NO_LOCAL_WARN_MS
 * (`throttle` is the caller's per-process memory).
 */
export function embedderWarnings(
  r: EmbedderResult,
  throttle: { offlineNoLocalAt?: number; batteryPausedAt?: number },
  now: number = Date.now(),
): EmbedderWarning[] {
  const out: EmbedderWarning[] = [];
  if (r.status !== 'ok') {
    if (r.local_pass) {
      out.push({
        fields: {
          status: r.status,
          reason: r.message,
          local_embedded: r.local_embedded,
          local_failed: r.local_failed,
        },
        msg: 'embedder: Gemini pass failed — the local pass ran; the Gemini backlog will not drain',
      });
    } else if (r.gemini_skipped_offline) {
      const last = throttle.offlineNoLocalAt;
      if (last === undefined || now - last >= OFFLINE_NO_LOCAL_WARN_MS) {
        throttle.offlineNoLocalAt = now;
        out.push({
          fields: { status: r.status, reason: r.message },
          msg: 'embedder: off-network with no embed-local role — nothing embeds until online (logged hourly)',
        });
      }
    } else {
      out.push({
        fields: { status: r.status, reason: r.message, eligible: r.total_eligible },
        msg: 'embedder: not running — backlog will not drain',
      });
    }
    return out;
  }
  if (r.message || r.local_failed > 0) {
    // Local-pass trouble (model mismatch, Ollama outage, failing rows) would otherwise
    // be silent and quietly break offline recall.
    out.push({
      fields: { reason: r.message, local_embedded: r.local_embedded, local_failed: r.local_failed },
      msg: 'embedder: local pass had problems — offline index may be stale',
    });
  }
  if (r.failed > 0) {
    out.push({
      fields: { embedded: r.embedded, failed: r.failed, eligible: r.total_eligible },
      msg: 'embedder: some rows failed to embed',
    });
  }
  if (r.local_battery_paused && !r.message) {
    const last = throttle.batteryPausedAt;
    if (last === undefined || now - last >= BATTERY_PAUSE_INFO_MS) {
      throttle.batteryPausedAt = now;
      out.push({
        level: 'info',
        fields: {
          local_pending: r.local_pending,
          local_embedded: r.local_embedded,
        },
        msg: 'embedder: on battery power — bulk local backfill paused (>50 pending; capping to <=10 new rows/tick, logged hourly)',
      });
    }
  }
  return out;
}
