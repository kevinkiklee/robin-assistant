import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { clockNow } from '../../lib/clock.ts';
import { type AutoSlicesParams, type AutoSlicesResult, executeAutoSlices } from './auto-recall.ts';
import { openReadOnlyDb } from './db.ts';
import { executeRecallRead, type RecallReadParams, type RecallReadResult } from './recall.ts';

export type WorkerRecallRequest = RecallReadParams;
export type WorkerRecallResponse = RecallReadResult;
export type WorkerAutoSlicesRequest = AutoSlicesParams;
export type WorkerAutoSlicesResponse = AutoSlicesResult;

type WorkerMessageIn =
  | { id: number; type: 'recall'; req: WorkerRecallRequest }
  | { id: number; type: 'auto_slices'; req: WorkerAutoSlicesRequest };

type WorkerMessageOut =
  | { type: 'ready' }
  | { id: number; ok: true; result: WorkerRecallResponse | WorkerAutoSlicesResponse }
  | { id: number; ok: false; error: string };

interface PendingRequest {
  resolve: (value: never) => void;
  reject: (err: unknown) => void;
}

const DEFAULT_MAX_RESTARTS = 3;
const BASE_BACKOFF_MS = 50;
const MAX_BACKOFF_MS = 2000;
const RESTART_RESET_UPTIME_MS = 30_000;

/**
 * Omit `execArgv` in normal/test runs so Node applies its internal worker-safe filter
 * (avoiding `ERR_WORKER_INVALID_EXEC_ARGV` from `node --test` child flags), and keep
 * only loader flags (`--require`/`--import`/`--loader`) when invoked from `-e`/`--eval`.
 */
function workerOptions(dbPath: string): { workerData: { dbPath: string }; execArgv?: string[] } {
  const argv = process.execArgv;
  const hasEval = argv.some(
    (a) =>
      a === '-e' ||
      a === '--eval' ||
      a === '-p' ||
      a === '--print' ||
      a === '-pe' ||
      a === '-ep' ||
      a === '--input-type' ||
      a.startsWith('--eval=') ||
      a.startsWith('--print=') ||
      a.startsWith('--input-type='),
  );
  if (!hasEval) {
    return { workerData: { dbPath } };
  }
  const execArgv: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (
      (arg === '-r' || arg === '--require' || arg === '--import' || arg === '--loader') &&
      i + 1 < argv.length
    ) {
      execArgv.push(arg, argv[++i]);
    } else if (
      arg.startsWith('--require=') ||
      arg.startsWith('--import=') ||
      arg.startsWith('--loader=')
    ) {
      execArgv.push(arg);
    }
  }
  return { workerData: { dbPath }, execArgv };
}

/**
 * Persistent off-thread SQLite read worker (`worker_threads`) for recall and auto-recall.
 * Opens the database `{ readonly: true }` with `query_only = ON` and `busy_timeout = 1000`
 * so reads proceed concurrently via WAL snapshots without blocking on or stalling the main
 * thread's writer handle, while keeping `WeakMap<RobinDb, ...>` embedding caches warm.
 */
export class RecallReadWorker {
  private readonly dbPath: string;
  private readonly maxRestarts: number;
  private worker: Worker | null = null;
  private ready = false;
  private closed = false;
  private exhausted = false;
  private restartCount = 0;
  private lastSpawnAt = 0;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private respawnTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dbPath: string, opts: { maxRestarts?: number } = {}) {
    this.dbPath = dbPath;
    this.maxRestarts = Math.max(0, opts.maxRestarts ?? DEFAULT_MAX_RESTARTS);
    this.spawnWorker();
  }

  get isReady(): boolean {
    return this.ready && !this.closed && !this.exhausted && this.worker !== null;
  }

  runRecall(req: WorkerRecallRequest): Promise<WorkerRecallResponse> {
    const normalized: WorkerRecallRequest = {
      ...req,
      kinds: req.kinds ? [...req.kinds] : undefined,
      nowMs: req.nowMs ?? clockNow(),
    };
    return this.dispatch<WorkerRecallResponse>((id) => ({
      id,
      type: 'recall',
      req: normalized,
    }));
  }

  runAutoSlices(req: WorkerAutoSlicesRequest): Promise<WorkerAutoSlicesResponse> {
    const normalized: WorkerAutoSlicesRequest = {
      ...req,
      nowMs: req.nowMs ?? clockNow(),
    };
    return this.dispatch<WorkerAutoSlicesResponse>((id) => ({
      id,
      type: 'auto_slices',
      req: normalized,
    }));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.ready = false;
    this.clearRespawnTimer();
    this.rejectPending(new Error('RecallReadWorker closed'));
    const w = this.worker;
    this.worker = null;
    if (w) {
      await w.terminate();
    }
  }

  /** Test-only: force-terminate the underlying worker thread to exercise crash recovery. */
  async __terminateWorkerForTest(): Promise<void> {
    const w = this.worker;
    if (w) {
      await w.terminate();
    }
  }

  private dispatch<T>(buildMsg: (id: number) => WorkerMessageIn): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.closed) {
        reject(new Error('RecallReadWorker closed'));
        return;
      }
      if (this.exhausted) {
        reject(new Error('RecallReadWorker exceeded maxRestarts'));
        return;
      }
      const w = this.ensureWorker();
      const id = this.nextId++;
      this.pending.set(id, {
        resolve: resolve as (value: never) => void,
        reject,
      });
      w.ref();
      try {
        w.postMessage(buildMsg(id));
      } catch (err) {
        this.pending.delete(id);
        if (this.pending.size === 0) w.unref();
        reject(err);
      }
    });
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.clearRespawnTimer();
      return this.spawnWorker();
    }
    return this.worker;
  }

  private spawnWorker(): Worker {
    const w = new Worker(new URL(import.meta.url), workerOptions(this.dbPath));
    w.unref();
    this.worker = w;
    this.ready = false;
    this.lastSpawnAt = Date.now();

    w.on('message', (msg: WorkerMessageOut) => {
      if (this.worker !== w) return;
      if ('type' in msg && msg.type === 'ready') {
        this.ready = true;
        return;
      }
      if (!('id' in msg)) return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (this.pending.size === 0) w.unref();
      if (msg.ok) {
        if (Date.now() - this.lastSpawnAt >= RESTART_RESET_UPTIME_MS) {
          this.restartCount = 0;
        }
        entry.resolve(msg.result as never);
      } else {
        entry.reject(new Error(msg.error));
      }
    });

    w.on('error', (err) => {
      this.handleWorkerDown(w, err instanceof Error ? err : new Error(String(err)));
    });

    w.on('exit', (code) => {
      this.handleWorkerDown(w, new Error(`RecallReadWorker exited with code ${code}`));
    });

    return w;
  }

  private handleWorkerDown(w: Worker, err: Error): void {
    if (this.worker !== w) return;
    this.worker = null;
    this.ready = false;
    this.rejectPending(err);
    if (this.closed) return;

    this.restartCount++;
    if (this.restartCount > this.maxRestarts) {
      this.exhausted = true;
      return;
    }

    const backoffMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (this.restartCount - 1));
    this.clearRespawnTimer();
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null;
      if (!this.closed && !this.exhausted && !this.worker) {
        this.spawnWorker();
      }
    }, backoffMs);
    this.respawnTimer.unref?.();
  }

  private rejectPending(err: Error): void {
    if (this.pending.size === 0) return;
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  private clearRespawnTimer(): void {
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
  }
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  const data = workerData as { dbPath?: string } | undefined;
  if (!data?.dbPath) {
    throw new Error('RecallReadWorker worker thread requires dbPath in workerData');
  }
  const db = openReadOnlyDb(data.dbPath, { busyTimeoutMs: 1000 });

  port.on('message', (msg: WorkerMessageIn) => {
    try {
      if (msg.type === 'recall') {
        const result = executeRecallRead(db, msg.req);
        port.postMessage({ id: msg.id, ok: true, result } satisfies WorkerMessageOut);
      } else if (msg.type === 'auto_slices') {
        const result = executeAutoSlices(db, msg.req);
        port.postMessage({ id: msg.id, ok: true, result } satisfies WorkerMessageOut);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      port.postMessage({ id: msg.id, ok: false, error } satisfies WorkerMessageOut);
    }
  });

  port.postMessage({ type: 'ready' } satisfies WorkerMessageOut);
}
