import { mkdirSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { UsageLedger } from '../../agent/usage-ledger.ts';
import { buildDispatcherFromConfig } from '../../brain/llm/build-dispatcher.ts';
import type { LLMDispatcher } from '../../brain/llm/dispatcher.ts';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { QueryEmbedCache } from '../../brain/memory/query-embed-cache.ts';
import { RecallLogQueue } from '../../brain/memory/recall-log-queue.ts';
import { RecallReadWorker } from '../../brain/memory/recall-worker.ts';
import type { WatcherHandle } from '../../integrations/_runtime/watch.ts';
import { readRole, roleHoldsWork } from '../../lib/cloud/role.ts';
import { createLogger } from '../../lib/logging/logger.ts';
import { dbFilePath, pidFilePath, resolveUserDataDir } from '../../lib/paths.ts';
import { loadEnvFile } from '../../lib/secrets/load-env.ts';
import { refreshScanTermsCache } from '../../lib/secrets/scan-terms.ts';
import { writeTelemetry } from '../../lib/telemetry/write.ts';
import { VERSION } from '../../lib/version.ts';
import { type HttpHandle, startHttpServer } from '../../surfaces/http/server.ts';
import { loadModels, loadPolicies } from '../config/load.ts';
import { recoverDeadWorkerLeases, recoverExpiredLeases } from '../scheduler/claim.ts';
import { type JobHandler, Scheduler } from '../scheduler/runner.ts';
import { recordAlert, resolveAlert } from './alert-store.ts';
import { appendBootEntry, classifyBoot, lastBootAt } from './boot-classification.ts';
import { isProcessAlive, readPidfile, removePidfile, writePidfile } from './pidfile.ts';
import { writeShutdownStamp } from './shutdown-stamp.ts';

const TICK_INTERVAL_MS = 1000;
// Must exceed HANDLER_TIMEOUT_MS (below). The lease exists for crash recovery,
// but the in-process reaper treats any expired lease as abandoned — so a lease
// shorter than a legitimate handler run gets "recovered" mid-flight: the running
// job is reset to pending, retry_count inflates, and last_error fills with
// misleading "lease expired" breadcrumbs (every biographer run 2026-05→06-10
// carried one). With the lease above the handler cap, a live handler can never
// outlive its lease; the only leases that expire are truly orphaned. Restart
// recovery doesn't get slower: the boot-time recoverDeadWorkerLeases sweep
// resets any predecessor's lease immediately, regardless of expiry.
const LEASE_MS = 25 * 60 * 1000; // 25 min — HANDLER_TIMEOUT_MS (20 min) + margin
// Per-handler wall-clock backstop. A handler that blocks past this is abandoned
// and its job marked `errored`, so one over-long or wedged handler can't stall
// the sequential tick loop (the 2026-06-02 ~31h outage). Sized to sit ABOVE a
// realistic heavy cognition tick (a biographer backlog drain runs ~8 min at the
// observed ~16s/chunk × 30 chunks) yet BELOW the heartbeat monitor's hard-exit
// escalation (7-min critical + 30-min sustained ≈ 37 min). That ordering means a
// hung tick now self-heals gracefully here — loop ticks again, cron re-arms —
// instead of hard-exiting the process and respawn-looping on the re-claimed
// overdue job. Cognition handlers are idempotent (cursor/state-based), so a tick
// clipped at this ceiling resumes from its persisted progress on the next cron.
// NOTE: biographer's theoretical worst case (10 chunks/tick × 2-min chunk
// timeout = 20 min) only materializes if every chunk's LLM call hangs to its
// own timeout (i.e. the model is down), in which case clipping the tick is the
// correct outcome.
const HANDLER_TIMEOUT_MS = 20 * 60 * 1000; // 20 min
// Bug B fix — periodic in-process sweep so abandoned leases don't pile up between
// boots. Boot-time `recoverExpiredLeases` only fires on cold start; without this
// interval, a stuck handler that the scheduler eventually times-out would leave its
// row in `leased` indefinitely until the next daemon restart.
const LEASE_REAPER_INTERVAL_MS = 60_000;
// Backoff after a failed scheduler tick (5× TICK_INTERVAL_MS): long enough to
// ride out a transient DB lock, short enough to resume promptly.
const TICK_FAILURE_BACKOFF_MS = 5_000;

/**
 * Jobs that never leave the machine (no integration API, no LLM, no network),
 * so they still run under `network.mode: local-only`. Everything else stays
 * pending until the mode returns to `online`.
 */
export const LOCAL_ONLY_JOBS: readonly string[] = [
  'retention.run',
  'doctor.run',
  'reliability-audit.run',
  // Offline-safe: the Gemini pass is skipped off-network and the local Ollama
  // pass keeps the local index fresh.
  'embedder.run',
];

export interface DaemonRunOptions {
  foreground?: boolean;
  /** Override the HTTP hook/health port. Falls back to ROBIN_DAEMON_HTTP_PORT, then 41273. Use 0 to bind an OS-assigned port (useful in tests). */
  httpPort?: number;
  /** Override SQLite DB path (e.g. ':memory:' in tests). Defaults to `dbFilePath(userData)`. */
  dbPath?: string;
  /** Test seams (cloud role): DB opener, scheduler constructor, process exit. */
  openDb?: typeof openDb;
  schedulerFactory?: (opts: ConstructorParameters<typeof Scheduler>[0]) => Scheduler;
  exit?: (code: number) => void;
}

export class Daemon {
  private db?: RobinDb;
  private scheduler?: Scheduler;
  private log = createLogger({ module: 'daemon' });
  private running = false;
  private startedAt = 0;
  private lastTickAt: Date | null = null;
  private handlers = new Map<string, JobHandler>();
  private llm?: LLMDispatcher;
  private http?: HttpHandle;
  private readWorker?: RecallReadWorker;
  private logQueue?: RecallLogQueue;
  private embedCache?: QueryEmbedCache;
  private integrationWatcher?: WatcherHandle;
  private integrationCleanup?: () => Promise<void>;
  private healthMonitor?: import('./health-monitor.ts').HealthMonitor;
  private loopLag?: import('./loop-lag.ts').LoopLagWatch;
  private powerMonitor?: import('../../lib/power-auto/monitor.ts').PowerAutoMonitor;
  private leaseReaperTimer: NodeJS.Timeout | null = null;
  // Enabled, schedule-bearing integrations (instance name + cron), captured from
  // registerIntegrations and fed to the health monitor's staleness invariant.
  // Re-populated on each integration registration (boot + hot-reload).
  private scheduledIntegrations: Array<{ name: string; cron: string }> = [];

  registerHandler(name: string, handler: JobHandler): void {
    this.handlers.set(name, handler);
  }

  getLLM(): LLMDispatcher | undefined {
    return this.llm;
  }

  async start(opts: DaemonRunOptions = {}): Promise<void> {
    if (this.running) return;
    const userData = resolveUserDataDir();
    const pidPath = pidFilePath(userData);

    // Cloud role (before anything touches the DB, pidfile or secrets): a locked
    // Mac copy exits cleanly; a dry-run VM serves HTTP/health only.
    const cloud = readRole(userData);
    if (cloud?.role === 'mac-locked') {
      this.log.info(
        `Robin runs on ${cloud.host ?? 'the VM'} since ${cloud.at} — this Mac copy is locked (robin cloud rollback to undo)`,
      );
      (opts.exit ?? ((c: number) => process.exit(c)))(0);
      return;
    }
    const held = cloud?.role === 'vm-dry-run';

    // Populate process.env from user-data/config/secrets/.env before any
    // integration or LLM provider tries to read process.env. Shell-provided
    // values win; missing file is fine (launchd/1Password setups inject env
    // a different way).
    const envResult = loadEnvFile(userData);
    if (envResult.loaded > 0) {
      this.log.info(
        { loaded: envResult.loaded, overwritten: envResult.overwritten, path: envResult.path },
        'secrets/.env loaded',
      );
    }

    // Check for an existing live daemon. This read also captures the prior
    // pidfile's pid (before it's overwritten below) so the boot-record block
    // can match it against a shutdown stamp's pid — a stamp from some other
    // process must not launder a crash (spec: restart classification).
    const existing = readPidfile(pidPath);
    if (existing && isProcessAlive(existing)) {
      throw new Error(`Daemon already running with pid ${existing}`);
    }

    writePidfile(pidPath);
    this.log = createLogger({
      module: 'daemon',
      file: join(userData, 'observability', 'logs', 'daemon.log'),
    });

    const dbPath = opts.dbPath ?? dbFilePath(userData);
    this.db = (opts.openDb ?? openDb)(dbPath);
    applyMigrations(this.db, allMigrations);

    // Apply policies
    const policies = loadPolicies(userData);
    this.log.info({ event: 'daemon.start', state: policies.power.state }, 'daemon starting');

    // LLM dispatcher — built from models.yaml, lenient (warn + skip on missing secrets)
    const models = loadModels(userData);
    try {
      this.llm = buildDispatcherFromConfig(models, {
        lenient: true,
        // Pool-billed llm.invoke spend → agent_usage surface='provider'.
        ledger: new UsageLedger(this.db),
        userData,
        onWarn: (msg) => this.log.warn({ msg }, 'llm provider unavailable'),
      });
    } catch (err) {
      this.log.error({ err }, 'failed to build LLM dispatcher');
    }

    // Recovery sweep — two passes:
    //   1. `recoverExpiredLeases` cleans up rows whose lease has already expired
    //      (the "we crashed mid-handler" path).
    //   2. `recoverDeadWorkerLeases` cleans up rows still leased to a predecessor
    //      worker after a controlled restart (`launchctl kickstart -k`). Without
    //      this, the new daemon idles up to LEASE_MS waiting for the predecessor's
    //      lease to expire naturally even though that process is already gone.
    const workerId = `daemon-${process.pid}`;
    const recoveredExpired = recoverExpiredLeases(this.db);
    const recoveredDead = recoverDeadWorkerLeases(this.db, workerId);
    const recovered = recoveredExpired + recoveredDead;
    if (recovered > 0) {
      this.log.warn(
        { count: recovered, expired: recoveredExpired, dead: recoveredDead },
        'recovered expired/dead leases',
      );
    }

    // Record + classify this boot (spec: restart classification). The previous
    // life's end is judged BEFORE we write anything: stamp (single-use) →
    // intentional; OS rebooted since previous boot → system-reboot; else crash.
    // Never throws — a failure here must not abort the daemon start.
    try {
      const runtimeDir = join(userData, 'state', 'runtime');
      mkdirSync(runtimeDir, { recursive: true });
      const bootsPath = join(runtimeDir, 'boots.json');
      const stampPath = join(runtimeDir, 'shutdown-stamp.json');
      const prevBootAt = lastBootAt(bootsPath);
      const bootClass = classifyBoot({
        stampPath,
        prevBootAt,
        systemBootMs: Date.now() - os.uptime() * 1000,
        prevPid: existing,
      });
      appendBootEntry(bootsPath, { at: new Date().toISOString(), class: bootClass });
      this.log.info({ bootClass, prevBootAt }, 'boot classified');
    } catch (err) {
      this.log.warn({ err }, 'failed to record boot timestamp');
    }

    // private-scan's host cache: the daemon runs outside Claude Code's OS
    // sandbox, so it can read the secrets `.env` a sandboxed git hook can't.
    try {
      const r = await refreshScanTermsCache(userData);
      this.log.info({ hosts: r.hosts }, 'private-scan host cache refreshed');
    } catch (err) {
      this.log.warn({ err }, 'private-scan host cache not refreshed');
    }

    writeTelemetry(this.db, 'daemon.start', { version: VERSION }, { source: 'daemon' });

    let tickNetworkMode: string = 'online';
    if (held) this.log.info('cloud dry run: scheduler held');
    const makeScheduler = opts.schedulerFactory ?? ((o) => new Scheduler(o));
    const schedulerOpts: ConstructorParameters<typeof Scheduler>[0] = {
      db: this.db,
      handlers: this.handlers,
      workerId,
      leaseMs: LEASE_MS,
      handlerTimeoutMs: HANDLER_TIMEOUT_MS,
      // Pause the whole scheduler when power isn't active OR the network is
      // offline. Post-cloud-migration (2026-05-24) all cognition + integrations
      // are outbound, so `network: offline` must cleanly halt scheduled work —
      // not let cloud cognition fire and error/circuit-break every tick.
      isPaused: () => {
        const p = loadPolicies(userData);
        tickNetworkMode = p.network.mode;
        // Cloud role is read live: a runtime flip to vm-dry-run pauses every job type.
        return (
          p.power.state !== 'active' || p.network.mode === 'offline' || roleHoldsWork(userData)
        );
      },
      // Called right after isPaused in the same tick, so it reuses that parse
      // instead of reading policies.yaml twice a second.
      claimableNames: () => (tickNetworkMode === 'local-only' ? LOCAL_ONLY_JOBS : null),
      onError: (err, job) => this.log.error({ err, job: job.name }, 'job handler error'),
    };
    // vm-dry-run: no scheduler at all (policies.yaml may say active; irrelevant).
    if (!held) this.scheduler = makeScheduler(schedulerOpts);

    // Bug B fix — periodic in-process lease reaper. The boot-time sweep above
    // catches leases left behind by a crashed daemon, but says nothing about
    // leases that expire while the same daemon is still alive (e.g. a handler
    // that hangs indefinitely on an external call). setInterval runs on its own
    // microtask cycle, so it fires even while `runLoop` is awaiting a wedged
    // handler — keeping the jobs table accurate and enabling lease handoff if
    // a second worker is ever added.
    const db = this.db;
    this.leaseReaperTimer = setInterval(() => {
      try {
        const reaped = recoverExpiredLeases(db);
        if (reaped > 0) this.log.warn({ count: reaped }, 'reaped expired leases (in-process)');
      } catch (err) {
        this.log.warn({ err }, 'lease reaper threw');
      }
    }, LEASE_REAPER_INTERVAL_MS);
    if (typeof this.leaseReaperTimer.unref === 'function') this.leaseReaperTimer.unref();

    // HTTP endpoint for hooks + health probe
    try {
      // Capture db in a local binding so the closure doesn't depend on
      // `this.db` (which TS narrows as possibly-undefined at closure time).
      const db = this.db;
      const envPort = process.env.ROBIN_DAEMON_HTTP_PORT
        ? Number.parseInt(process.env.ROBIN_DAEMON_HTTP_PORT, 10)
        : undefined;
      const httpPort =
        opts.httpPort ?? (envPort != null && envPort >= 0 && envPort <= 65535 ? envPort : 41273);
      this.logQueue = new RecallLogQueue(db);
      this.embedCache = new QueryEmbedCache();
      // A worker thread cannot share an in-memory DB; skip RecallReadWorker when `:memory:`.
      const isMemoryDb = dbPath === ':memory:' || db.memory || db.name === ':memory:';
      if (!isMemoryDb) {
        const workerDbPath = db.name && db.name !== '' ? db.name : dbPath;
        try {
          this.readWorker = new RecallReadWorker(workerDbPath);
        } catch (err) {
          this.log.warn({ err }, 'recall read worker failed to start; using main-thread db');
        }
      }
      this.http = await startHttpServer({
        db,
        llm: this.llm ?? null,
        userData,
        port: httpPort,
        isHealthy: () => this.running,
        readWorker: this.readWorker,
        logQueue: this.logQueue,
        embedCache: this.embedCache,
        onHook: async (kind, payload) => {
          // Hook receipts are operational acks, not memories. We log them (pino) but do
          // NOT persist them as events — the previous `writeTelemetry('invariant.check',
          // …)` here appended one row per hook call, accumulating 27k mislabeled rows in
          // the events table (a single day's session_end loop added 13k). The real record
          // of a session_end is the session.captured event written by the pipeline below.
          this.log.info({ kind, payload }, 'hook received');

          // session_end is the wire for Claude Code → Robin capture. The hook posts the
          // JSON Claude Code sends on stdin (session_id + transcript_path); we read the
          // .jsonl, project it into SessionTurn[], and run it through captureSession's
          // skip-rules + dedup. Without this branch the hook was silently no-op'ing the
          // entire session-capture pipeline — every Claude Code session was being logged
          // as "hook received" and then forgotten.
          if (kind === 'session_end') {
            try {
              const p = payload as {
                session_id?: string;
                transcript_path?: string;
                cwd?: string;
              };
              if (p.session_id && p.transcript_path) {
                const { captureSession, checkHookTranscript, transcriptFileToCapture } =
                  await import('../../brain/cognition/capture.ts');
                const gate = checkHookTranscript(p.transcript_path, os.homedir());
                if (!gate.ok) {
                  this.log.warn(
                    { sessionId: p.session_id, reason: gate.reason },
                    'session_end transcript refused',
                  );
                  return;
                }
                const cap = transcriptFileToCapture(
                  p.session_id,
                  p.transcript_path,
                  p.cwd,
                  os.homedir(),
                );
                const r = await captureSession(db, this.llm ?? null, cap);
                this.log.info(
                  {
                    sessionId: p.session_id,
                    cwd: p.cwd,
                    captured: r.captured,
                    skipReason: r.skipReason,
                  },
                  'session_end processed',
                );
              }
            } catch (err) {
              this.log.warn({ err }, 'session_end capture failed');
            }
          }
        },
      });
      this.log.info({ port: this.http.port }, 'http server listening');
    } catch (err) {
      this.logQueue?.close();
      this.logQueue = undefined;
      if (this.readWorker) {
        await this.readWorker.close().catch(() => {});
        this.readWorker = undefined;
      }
      this.embedCache?.clear();
      this.embedCache = undefined;
      this.log.warn({ err }, 'http server start failed; continuing without hooks');
    }

    // Health monitor for invariant checks. Notifications gate is re-read each tick
    // via the closure, so flipping policies.yaml takes effect without a daemon restart.
    if (!held)
      try {
        const { HealthMonitor } = await import('./health-monitor.ts');
        this.healthMonitor = new HealthMonitor({
          db: this.db,
          getLLM: () => this.llm,
          getLastTickAt: () => this.lastTickAt,
          enableNotifications: () => loadPolicies(userData).notifications.health,
          // Re-evaluated per tick: the monitor starts before integrations register,
          // and hot-reload can change the set later, so always read the live field.
          getIntegrations: () => this.scheduledIntegrations,
          getStartedAt: () => this.startedAt,
          // Backstop for a CPU-blocked handler — when heartbeating goes critical
          // the scheduler is stuck awaiting a handler. The HANDLER_TIMEOUT_MS cap
          // (above) gracefully unblocks the loop for *async* wedges (a hung await)
          // without ever reaching here, but a *synchronously* blocked handler
          // freezes the event loop so the timeout's timer can't fire. For that case
          // there is no graceful path (`await tickOnce()` never returns), so exit
          // hard and let launchd respawn; the boot-time lease sweep + cron re-arm
          // resume work on the next boot.
          onHeartbeatCritical: () => {
            writeShutdownStamp(
              join(userData, 'state', 'runtime', 'shutdown-stamp.json'),
              'heartbeat-escalation',
            );
            this.log.error('heartbeat-recovery: exit(1) for launchd respawn');
            // Force-exit on next tick so the error log line flushes first.
            setImmediate(() => process.exit(1));
          },
        });
        this.healthMonitor.start();
      } catch (err) {
        this.log.warn({ err }, 'health monitor failed to start');
      }
    try {
      const { LoopLagWatch } = await import('./loop-lag.ts');
      this.loopLag = new LoopLagWatch(this.db);
      this.loopLag.start();
    } catch (err) {
      this.log.warn({ err }, 'loop-lag watch failed to start');
    }

    // Power auto-monitor for battery threshold
    if (!held)
      try {
        const { PowerAutoMonitor } = await import('../../lib/power-auto/monitor.ts');
        this.powerMonitor = new PowerAutoMonitor();
        this.powerMonitor.start();
      } catch (err) {
        this.log.warn({ err }, 'power auto-monitor failed to start');
      }

    // Register cognition + integration job handlers + seed cron schedules
    // (held on a dry-run VM: no integrations, jobs or watcher in this process).
    if (!held)
      try {
        const { registerCognitionJobs } = await import('../../brain/cognition/jobs.ts');
        registerCognitionJobs(
          this,
          this.db,
          () => this.llm,
          () => loadPolicies(userData).biographer.draftClaims,
          () => loadPolicies(userData).biographer.domainGating,
          () => loadPolicies(userData).behavior,
          () => loadPolicies(userData).recommendations,
          () => loadPolicies(userData).recommendationScan,
        );

        // Boot-drain disabled 2026-05-21 Turn 4. The original boot-drain ran
        // `runBiographer(25)` in a parallel async task, intending to chew through
        // backlog faster than the */15 cron. In practice it duplicated the cron's work
        // and serialized through single-flight Ollama, so the parallel task starved the
        // scheduler runLoop's tickOnce → `lastTickAt` stopped updating → Bug A's
        // sustained-CRITICAL gate fired and restarted the daemon in a loop. Now the
        // cron handler (batch=1, ~11 min per session) is the only biographer driver.
        // Backlog drain is steady at ~4/hr; not fast, but recovery-loop-free.

        const { registerIntegrations } = await import(
          '../../integrations/_runtime/scheduler-glue.ts'
        );
        const r = await registerIntegrations(this, this.db, () => this.llm);
        this.integrationCleanup = r.cleanup;
        this.scheduledIntegrations = r.scheduledIntegrations;
        this.log.info(
          { registered: r.registered, scheduled: r.scheduled, initialized: r.initialized },
          'integrations wired into scheduler',
        );

        // User-extension jobs (daily-brief, etc.)
        try {
          const { registerJobs } = await import('../../jobs/_runtime/scheduler-glue.ts');
          const jr = await registerJobs(this, this.db, () => this.llm);
          this.log.info(
            { registered: jr.registered, scheduled: jr.scheduled },
            'jobs wired into scheduler',
          );
        } catch (err) {
          this.log.warn({ err }, 'jobs registration failed');
        }

        // Hot-reload watcher (integrations + jobs)
        try {
          const { watchIntegrations } = await import('../../integrations/_runtime/watch.ts');
          const sysIntegrationsPath = join(process.cwd(), 'system/integrations/builtin');
          const userIntegrationsPath = join(userData, 'extensions/integrations');
          const userJobsPath = join(userData, 'extensions/jobs');
          this.integrationWatcher = watchIntegrations(this, this.db, () => this.llm, [
            sysIntegrationsPath,
            userIntegrationsPath,
            userJobsPath,
          ]);
        } catch (err) {
          this.log.warn({ err }, 'integration watcher failed to start');
        }
      } catch (err) {
        this.log.error({ err }, 'failed to wire cognition/integrations into scheduler');
      }

    this.running = true;
    this.startedAt = Date.now();
    this.setupSignals();

    if (opts.foreground) {
      this.log.info('running in foreground; Ctrl-C to stop');
    }
    await this.runLoop();
  }

  private setupSignals(): void {
    const shutdown = async (sig: NodeJS.Signals) => {
      writeShutdownStamp(
        join(resolveUserDataDir(), 'state', 'runtime', 'shutdown-stamp.json'),
        'shutdown',
      );
      this.log.info({ signal: sig }, 'shutdown signal received');
      try {
        await this.stop(`signal:${sig}`);
      } catch (err) {
        this.log.error({ err, signal: sig }, 'shutdown failed');
      }
      process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        await this.scheduler?.tickOnce();
        this.lastTickAt = new Date();
        // Tick succeeded — clear any open 'daemon/tick.failed' alert. Cheap
        // indexed no-op when nothing is open. Never let alerting break the loop.
        if (this.db) {
          try {
            resolveAlert(this.db, 'daemon', 'tick.failed');
          } catch {
            /* alerting must never break the run loop */
          }
        }
      } catch (err) {
        this.log.error({ err }, 'tick failed');
        // Surface the wedge as a warning alert so the operator sees it via
        // `robin alerts` / the brief. Backoff below avoids hot-looping the same
        // exception. Wrapped: a failed alert write must not mask the tick error.
        if (this.db) {
          try {
            recordAlert(this.db, {
              severity: 'warning',
              source: 'daemon',
              key: 'tick.failed',
              message: err instanceof Error ? err.message : String(err),
            });
          } catch {
            /* alerting must never break the run loop */
          }
        }
        // 5s backoff on a throwing tick — a tick that throws synchronously every
        // iteration would otherwise spin the loop and flood the log.
        await sleep(TICK_FAILURE_BACKOFF_MS);
        continue;
      }
      await sleep(TICK_INTERVAL_MS);
    }
  }

  async stop(reason: string): Promise<void> {
    if (!this.running) return;
    this.running = false;
    const uptime = Date.now() - this.startedAt;
    if (this.http) {
      await this.http.close();
    }
    if (this.logQueue) {
      this.logQueue.close();
      this.logQueue = undefined;
    }
    if (this.readWorker) {
      await this.readWorker.close();
      this.readWorker = undefined;
    }
    if (this.embedCache) {
      this.embedCache.clear();
      this.embedCache = undefined;
    }
    if (this.integrationWatcher) {
      await this.integrationWatcher.close();
    }
    if (this.integrationCleanup) {
      await this.integrationCleanup();
    }
    if (this.healthMonitor) this.healthMonitor.stop();
    if (this.loopLag) this.loopLag.stop();
    if (this.powerMonitor) this.powerMonitor.stop();
    if (this.leaseReaperTimer) {
      clearInterval(this.leaseReaperTimer);
      this.leaseReaperTimer = null;
    }
    if (this.db) {
      writeTelemetry(
        this.db,
        'daemon.shutdown',
        { reason, uptime_ms: uptime },
        { source: 'daemon' },
      );
      closeDb(this.db);
    }
    const userData = resolveUserDataDir();
    removePidfile(pidFilePath(userData));
    this.log.info({ reason, uptime_ms: uptime }, 'daemon stopped');
  }

  getLastTickAt(): Date | null {
    return this.lastTickAt;
  }

  getHttpPort(): number | undefined {
    return this.http?.port;
  }

  getRecallReadWorker(): RecallReadWorker | undefined {
    return this.readWorker;
  }
}
