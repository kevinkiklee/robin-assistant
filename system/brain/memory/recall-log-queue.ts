import type { Statement } from 'better-sqlite3';
import type { RobinDb } from './db.ts';
import type { RecallLogEntry } from './recall.ts';

const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_MAX_BATCH = 32;

const INSERT_SQL = `INSERT INTO recall_log
  (ts, query_hash, result_count, source, outcome, top_score, session_id, injected_content_ids, space, kept_json)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export interface RecallLogQueueOptions {
  flushIntervalMs?: number;
  maxBatch?: number;
}

/**
 * Deferred batched writer for `recall_log`. Auto-recall and daemon HTTP `/recall`
 * enqueue complete entries (including `kept_json` and final `outcome`) instead of
 * performing synchronous `INSERT` + `UPDATE` writes on the hot path, flushing in
 * a single SQLite transaction on `maxBatch`, `flushIntervalMs`, or `close()`.
 */
export class RecallLogQueue {
  private readonly db: RobinDb;
  private readonly flushIntervalMs: number;
  private readonly maxBatch: number;
  private readonly queue: RecallLogEntry[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stmt: Statement | null = null;
  private closed = false;

  constructor(db: RobinDb, opts: RecallLogQueueOptions = {}) {
    this.db = db;
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBatch = Math.max(1, opts.maxBatch ?? DEFAULT_MAX_BATCH);
  }

  enqueue(entry: RecallLogEntry): void {
    if (this.closed) return;
    this.queue.push(entry);
    if (this.queue.length >= this.maxBatch) {
      this.flush();
      return;
    }
    if (!this.timer && this.flushIntervalMs > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  flush(): number {
    this.clearTimer();
    if (this.queue.length === 0) return 0;
    const batch = this.queue.splice(0);
    if (!this.db.open) return 0;
    try {
      if (!this.stmt) {
        this.stmt = this.db.prepare(INSERT_SQL);
      }
      const stmt = this.stmt;
      this.db.transaction((rows: RecallLogEntry[]) => {
        for (const e of rows) {
          stmt.run(
            e.ts,
            e.queryHash,
            e.resultCount,
            e.source,
            e.outcome,
            e.topScore ?? null,
            e.sessionId ?? null,
            e.injectedContentIds,
            e.space,
            e.keptJson ?? null,
          );
        }
      })(batch);
      return batch.length;
    } catch {
      this.stmt = null;
      return 0;
    }
  }

  close(): void {
    this.closed = true;
    this.clearTimer();
    this.flush();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
