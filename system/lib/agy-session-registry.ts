import type { RobinDb } from '../brain/memory/db.ts';
import { createKvStore } from '../integrations/_runtime/kv.ts';

export const AGY_INTEGRATION_NAME = 'agy_cli';
export const AGY_META_PREFIX = 'meta:';

export interface AgySessionMeta {
  conversationId: string;
  cwd?: string;
  transcriptPath: string;
  startedAt: string;
  lastSeenAt: string;
}

function metaKey(conversationId: string): string {
  return `${AGY_META_PREFIX}${conversationId}`;
}

function parseAgySessionMeta(raw: string): AgySessionMeta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.conversationId !== 'string' ||
    obj.conversationId.length === 0 ||
    typeof obj.transcriptPath !== 'string' ||
    typeof obj.startedAt !== 'string' ||
    typeof obj.lastSeenAt !== 'string'
  ) {
    return null;
  }
  if (obj.cwd !== undefined && typeof obj.cwd !== 'string') return null;

  return {
    conversationId: obj.conversationId,
    ...(obj.cwd !== undefined ? { cwd: obj.cwd } : {}),
    transcriptPath: obj.transcriptPath,
    startedAt: obj.startedAt,
    lastSeenAt: obj.lastSeenAt,
  };
}

/**
 * Insert or update an `agy` CLI session record in `integration_state`.
 * Preserves `startedAt` across updates and keeps an existing `cwd` when `input.cwd` is omitted.
 */
export function upsertAgySession(
  db: RobinDb,
  input: { conversationId: string; cwd?: string; transcriptPath: string; now?: string },
): void {
  const kv = createKvStore(db, AGY_INTEGRATION_NAME);
  const existing = getAgySession(db, input.conversationId);
  const now = input.now ?? new Date().toISOString();
  const cwd = input.cwd ?? existing?.cwd;

  const meta: AgySessionMeta = {
    conversationId: input.conversationId,
    ...(cwd !== undefined ? { cwd } : {}),
    transcriptPath: input.transcriptPath,
    startedAt: existing?.startedAt ?? now,
    lastSeenAt: now,
  };

  kv.set(metaKey(input.conversationId), JSON.stringify(meta));
}

/** Return all valid registered `agy` session metadata records from `integration_state`. */
export function listAgySessions(db: RobinDb): AgySessionMeta[] {
  const rows = db
    .prepare(`SELECT key, value FROM integration_state WHERE integration_name = ?`)
    .all(AGY_INTEGRATION_NAME) as Array<{ key: string; value: string }>;

  const sessions: AgySessionMeta[] = [];
  for (const row of rows) {
    if (!row.key.startsWith(AGY_META_PREFIX)) continue;
    const meta = parseAgySessionMeta(row.value);
    if (meta) sessions.push(meta);
  }
  return sessions;
}

/** Fetch a single registered `agy` session record by `conversationId`, or `null` if missing/corrupt. */
export function getAgySession(db: RobinDb, conversationId: string): AgySessionMeta | null {
  const raw = createKvStore(db, AGY_INTEGRATION_NAME).get(metaKey(conversationId));
  if (raw === null) return null;
  return parseAgySessionMeta(raw);
}
