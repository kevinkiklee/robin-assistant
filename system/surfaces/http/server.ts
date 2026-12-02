import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { getAllowedCwds, isCwdAllowed } from '../../brain/cognition/capture.ts';
import { buildPrimer } from '../../brain/cognition/primer.ts';
import type { LLMDispatcher } from '../../brain/llm/dispatcher.ts';
import { composeAutoRecall } from '../../brain/memory/auto-recall.ts';
import type { RobinDb } from '../../brain/memory/db.ts';
import {
  type EmbedSpace,
  recallIsOffline,
  recallPrefersLocal,
} from '../../brain/memory/query-embed.ts';
import {
  type QueryEmbedCache,
  startCachedQueryEmbed,
} from '../../brain/memory/query-embed-cache.ts';
import {
  buildRecallLogEntry,
  CURATED_RECALL_KINDS,
  MAX_EMBED_QUERY_CHARS,
  type RecallHit,
  type RecallLogEntry,
  type RecallOptions,
  recall,
  writeRecallLog,
} from '../../brain/memory/recall.ts';
import type { RecallLogQueue } from '../../brain/memory/recall-log-queue.ts';
import type { RecallReadWorker } from '../../brain/memory/recall-worker.ts';
import { getAgySession, upsertAgySession } from '../../lib/agy-session-registry.ts';
import { createLogger } from '../../lib/logging/logger.ts';
import {
  handleNoteLifecycle,
  handleNotePrompt,
  type NoteHookResult,
} from '../../lib/notes/note-session.ts';
import { DEFAULT_DAEMON_HTTP_PORT } from './recall-client.ts';

export interface HttpServerDeps {
  db: RobinDb;
  /** LLM dispatcher for auto-recall's vector layer. Null/absent → lex-only recall. */
  llm?: LLMDispatcher | null;
  /** User-data dir — required for the auto-recall route (topic map + canonical docs). */
  userData?: string;
  port?: number;
  onHook?: (kind: string, payload: unknown) => Promise<void> | void;
  isHealthy: () => boolean;
  /** Off-thread SQLite read worker for non-blocking recall / auto-recall queries. */
  readWorker?: RecallReadWorker;
  /** Deferred batched writer for `recall_log`. */
  logQueue?: RecallLogQueue;
  /** Bounded LRU/TTL cache for query embeddings. */
  embedCache?: QueryEmbedCache;
}

export interface HttpHandle {
  server: Server;
  port: number;
  host: string;
  close: () => Promise<void>;
}

/** Max request body size (1 MB). Prevents DoS from oversized payloads. */
const MAX_BODY_BYTES = 1024 * 1024;

/** Bounded per-turn prompt dedup cache for `agy` `PreInvocation` hooks. */
const MAX_AGY_DEDUP_ENTRIES = 500;

/** Note-capture diagnostics. Logs `err` only — never a prompt. */
const noteLog = createLogger({ module: 'note-session' });

interface AgyHookFields {
  conversationId?: string;
  transcriptPath?: string;
  effectiveCwd?: string;
  lastUserInput: string;
  invocationNum?: number;
}

function parseJsonObject(body: string): Record<string, unknown> {
  if (!body) return {};
  try {
    const parsed = JSON.parse(body) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function extractAgyHookFields(body: string): AgyHookFields {
  const payload = parseJsonObject(body);
  const firstWorkspacePath =
    Array.isArray(payload.workspacePaths) &&
    typeof payload.workspacePaths[0] === 'string' &&
    payload.workspacePaths[0]
      ? payload.workspacePaths[0]
      : undefined;
  const effectiveCwd =
    typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : firstWorkspacePath;
  const conversationId =
    typeof payload.conversationId === 'string' && payload.conversationId
      ? payload.conversationId
      : undefined;
  const transcriptPath =
    typeof payload.transcriptPath === 'string' && payload.transcriptPath
      ? payload.transcriptPath
      : undefined;
  const lastUserInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  const invocationNum =
    typeof payload.invocationNum === 'number' && Number.isFinite(payload.invocationNum)
      ? payload.invocationNum
      : undefined;
  return { conversationId, transcriptPath, effectiveCwd, lastUserInput, invocationNum };
}

function sendJson(res: ServerResponse, data: unknown, statusCode = 200): void {
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(data));
}

function isAgyCwdAllowed(effectiveCwd: string | undefined): boolean {
  if (!effectiveCwd) return false;
  return isCwdAllowed(effectiveCwd, getAllowedCwds());
}

function tryUpsertAgySession(db: RobinDb, fields: AgyHookFields): void {
  if (!fields.conversationId || !fields.transcriptPath) return;
  try {
    upsertAgySession(db, {
      conversationId: fields.conversationId,
      cwd: fields.effectiveCwd,
      transcriptPath: fields.transcriptPath,
    });
  } catch {
    // Best-effort session registration; hook routes fail open to {}.
  }
}

export interface AgyHookHandlers {
  sessionStart: (body: string) => Record<string, unknown>;
  preInvocation: (body: string) => Promise<Record<string, unknown>>;
  stop: (body: string) => Record<string, unknown>;
}

/**
 * Pure request-body handlers for `/hooks/agy/{session_start,pre_invocation,stop}`.
 * Separated from the HTTP socket listener for readability and in-process unit testing.
 */
export function createAgyHookHandlers(
  deps: Pick<HttpServerDeps, 'db' | 'llm' | 'userData' | 'readWorker' | 'logQueue' | 'embedCache'>,
): AgyHookHandlers {
  const lastPromptHash = new Map<string, string>();

  const setPromptHash = (conversationId: string, promptHash: string): void => {
    if (lastPromptHash.has(conversationId)) {
      lastPromptHash.delete(conversationId);
    } else if (lastPromptHash.size >= MAX_AGY_DEDUP_ENTRIES) {
      const oldest = lastPromptHash.keys().next().value;
      if (oldest !== undefined) lastPromptHash.delete(oldest);
    }
    lastPromptHash.set(conversationId, promptHash);
  };

  return {
    sessionStart(body: string): Record<string, unknown> {
      const fields = extractAgyHookFields(body);
      if (!isAgyCwdAllowed(fields.effectiveCwd)) return {};
      tryUpsertAgySession(deps.db, fields);
      let primer = '';
      try {
        primer = buildPrimer(deps.db);
      } catch {
        primer = '';
      }
      return primer ? { injectSteps: [{ systemMessage: { systemMessage: primer } }] } : {};
    },

    async preInvocation(body: string): Promise<Record<string, unknown>> {
      const fields = extractAgyHookFields(body);
      if (!isAgyCwdAllowed(fields.effectiveCwd)) return {};
      tryUpsertAgySession(deps.db, fields);
      if (!fields.lastUserInput) return {};

      if (fields.conversationId) {
        const promptHash = createHash('sha256').update(fields.lastUserInput).digest('hex');
        // invocationNum === 1 always marks a fresh user turn (recovers cleanly if a prior
        // turn terminated via `terminate` or Ctrl-C without firing `/hooks/agy/stop`).
        if (
          fields.invocationNum !== 1 &&
          lastPromptHash.get(fields.conversationId) === promptHash
        ) {
          return {};
        }
        setPromptHash(fields.conversationId, promptHash);
      }

      let note: NoteHookResult = { kind: 'passthrough' };
      if (deps.userData) {
        try {
          note = handleNotePrompt({
            prompt: fields.lastUserInput,
            sessionId: fields.conversationId,
            cwd: fields.effectiveCwd,
            userData: deps.userData,
          });
        } catch (err) {
          noteLog.warn({ err }, 'note-session failed (agy pre_invocation); passing prompt through');
        }
      }
      if (note.kind === 'block') {
        return {
          injectSteps: [{ errorMessage: { userMessage: note.reason } }],
          terminationBehavior: 'terminate',
        };
      }

      let recalled = '';
      if (deps.userData) {
        try {
          recalled =
            (await composeAutoRecall({
              db: deps.db,
              llm: deps.llm ?? null,
              prompt: fields.lastUserInput,
              sessionId: fields.conversationId,
              cwd: fields.effectiveCwd,
              userData: deps.userData,
              readWorker: deps.readWorker,
              logQueue: deps.logQueue,
              embedCache: deps.embedCache,
            })) ?? '';
        } catch {
          recalled = '';
        }
      }
      return recalled ? { injectSteps: [{ systemMessage: { systemMessage: recalled } }] } : {};
    },

    stop(body: string): Record<string, unknown> {
      const fields = extractAgyHookFields(body);
      if (fields.conversationId) lastPromptHash.delete(fields.conversationId);
      if (isAgyCwdAllowed(fields.effectiveCwd)) {
        tryUpsertAgySession(deps.db, fields);
      } else if (!fields.effectiveCwd && fields.conversationId) {
        let existing: ReturnType<typeof getAgySession> = null;
        try {
          existing = getAgySession(deps.db, fields.conversationId);
        } catch {
          existing = null;
        }
        if (existing && isAgyCwdAllowed(existing.cwd)) {
          tryUpsertAgySession(deps.db, {
            ...fields,
            transcriptPath: fields.transcriptPath ?? existing.transcriptPath,
          });
        }
      }
      return {};
    },
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  let bytes = 0;
  for await (const chunk of req) {
    const str = typeof chunk === 'string' ? chunk : (chunk as Buffer).toString();
    bytes += Buffer.byteLength(str);
    if (bytes > MAX_BODY_BYTES) throw new Error('request body too large');
    body += str;
  }
  return body;
}

/**
 * Loopback binding stops remote hosts, not the browser on this machine. A page
 * can POST to 127.0.0.1 (it carries an Origin), and with DNS rebinding its own
 * hostname resolves here so it can READ responses — the auto-recall and primer
 * routes return memory. Clients that belong here (curl hooks, the CLI) send a
 * loopback Host and no Origin.
 */
export function isLocalClientRequest(req: IncomingMessage, port: number): boolean {
  if (req.headers.origin !== undefined) return false;
  // Browsers stamp every request, even a no-cors GET without Origin; curl and Node don't.
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'none') return false;
  const host = req.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

async function handleRecallRequest(
  deps: HttpServerDeps,
  body: string,
): Promise<
  | { status: 400; body: { error: string } }
  | { status: 200; body: { hits: RecallHit[]; space: string; latencyMs: number } }
> {
  const startedAt = performance.now();
  const payload = parseJsonObject(body);
  const query = typeof payload.query === 'string' ? payload.query.trim() : '';
  if (!query) {
    return { status: 400, body: { error: 'query is required' } };
  }

  const limit =
    typeof payload.limit === 'number' && Number.isFinite(payload.limit) && payload.limit > 0
      ? Math.max(1, Math.min(200, Math.floor(payload.limit)))
      : 10;
  const mode: RecallOptions['mode'] =
    payload.mode === 'lex' || payload.mode === 'vec' || payload.mode === 'hybrid'
      ? payload.mode
      : undefined;
  const rawKinds = Array.isArray(payload.kinds)
    ? payload.kinds.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    : undefined;
  const kinds =
    rawKinds && rawKinds.length > 0
      ? rawKinds
      : payload.curated === true
        ? [...CURATED_RECALL_KINDS]
        : undefined;
  const space: EmbedSpace | undefined =
    payload.space === 'gemini' || payload.space === 'local' ? payload.space : undefined;
  const offline = deps.userData ? recallIsOffline(deps.userData) : false;
  const preferLocal =
    typeof payload.preferLocal === 'boolean'
      ? payload.preferLocal
      : deps.userData
        ? recallPrefersLocal(deps.userData, 'manual')
        : false;

  const llm = deps.llm ?? null;
  const effectiveMode = mode ?? (llm ? 'hybrid' : 'lex');

  const recordLog = (entry: RecallLogEntry): void => {
    if (deps.logQueue) {
      try {
        deps.logQueue.enqueue(entry);
      } catch {
        // Logging is best-effort; never disrupt recall response.
      }
      return;
    }
    writeRecallLog(deps.db, entry);
  };

  let hits: RecallHit[];
  let resultSpace = 'lex';

  if (deps.readWorker) {
    const embedHandle =
      effectiveMode !== 'lex' && llm
        ? startCachedQueryEmbed(
            llm,
            query.slice(0, MAX_EMBED_QUERY_CHARS),
            { preferLocal, offline, ...(space ? { only: space } : {}) },
            deps.embedCache,
          )
        : undefined;
    const queryEmbedding = embedHandle
      ? (embedHandle.hit ?? (embedHandle.promise ? await embedHandle.promise : null))
      : null;

    try {
      const workerResult = await deps.readWorker.runRecall({
        query,
        limit,
        mode: effectiveMode,
        source: 'manual',
        kinds,
        queryEmbedding,
        space,
      });
      hits = workerResult.hits;
      resultSpace = workerResult.space;
      recordLog(buildRecallLogEntry(query, hits, 'manual', undefined, workerResult.space));
    } catch {
      hits = await recall(deps.db, llm, query, {
        limit,
        mode: effectiveMode,
        kinds,
        source: 'manual',
        preferLocal,
        offline,
        space,
        ...(effectiveMode !== 'lex' && llm ? { query: queryEmbedding } : {}),
        embedCache: deps.embedCache,
        deferLog: (entry) => {
          resultSpace = entry.space;
          recordLog(entry);
        },
      });
    }
  } else {
    hits = await recall(deps.db, llm, query, {
      limit,
      mode: effectiveMode,
      kinds,
      source: 'manual',
      preferLocal,
      offline,
      space,
      embedCache: deps.embedCache,
      deferLog: (entry) => {
        resultSpace = entry.space;
        recordLog(entry);
      },
    });
  }

  const latencyMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);
  return { status: 200, body: { hits, space: resultSpace, latencyMs } };
}

export async function startHttpServer(deps: HttpServerDeps): Promise<HttpHandle> {
  const agyHooks = createAgyHookHandlers(deps);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Security headers — this is a localhost-only daemon, but defense in depth.
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    const address = server.address();
    const port = address && typeof address !== 'string' ? address.port : -1;
    if (!isLocalClientRequest(req, port)) {
      req.resume();
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    (async () => {
      try {
        if (req.method === 'GET' && req.url === '/health') {
          res.statusCode = deps.isHealthy() ? 200 : 503;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: deps.isHealthy(), ts: new Date().toISOString() }));
          return;
        }
        // SessionStart: build the LLM-free primer and return it as Claude Code's
        // `additionalContext` so the hook's stdout becomes injected session context.
        // buildPrimer is cheap (SQL + small file reads) and must never throw on the
        // hot path — an empty primer degrades gracefully to no injected context.
        if (req.method === 'POST' && req.url === '/hooks/session_start') {
          // Body is parsed best-effort for the note-session lifecycle, and drained
          // regardless (Claude Code posts session metadata) so the socket never wedges.
          const body = await readBody(req);
          // The note session survives /clear by pairing SessionEnd{clear} with the next
          // SessionStart{clear}. Parsing is best-effort; the primer path is unchanged.
          if (deps.userData) {
            try {
              const payload = body ? (JSON.parse(body) as Record<string, unknown>) : {};
              handleNoteLifecycle({ kind: 'session_start', payload, userData: deps.userData });
            } catch (err) {
              noteLog.warn({ err }, 'note-session lifecycle failed (session_start)');
            }
          }
          let additionalContext = '';
          try {
            additionalContext = buildPrimer(deps.db);
          } catch {
            additionalContext = '';
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              hookSpecificOutput: {
                hookEventName: 'SessionStart',
                additionalContext,
              },
            }),
          );
          return;
        }
        // UserPromptSubmit: run auto-recall (keyword topic→canonical-doc map + recall
        // snippets) and return it as `additionalContext`, injected before Claude answers.
        // This route MUST precede the generic /hooks/ catch-all below. It never throws on
        // the hot path: any failure degrades to an empty additionalContext (no injection).
        if (req.method === 'POST' && req.url === '/hooks/user_prompt_submit') {
          const body = await readBody(req);
          let payload: Record<string, unknown> = {};
          try {
            payload = body ? (JSON.parse(body) as Record<string, unknown>) : {};
          } catch {
            payload = {};
          }
          const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
          const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined;
          const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;

          // Event-notes capture runs BEFORE auto-recall: a captured line is blocked (never
          // reaches the model), so recall would be wasted work. Own try/catch: a failure here
          // must fall through to the normal recall path, not swallow it.
          let note: NoteHookResult = { kind: 'passthrough' };
          if (prompt && deps.userData) {
            try {
              note = handleNotePrompt({ prompt, sessionId, cwd, userData: deps.userData });
            } catch (err) {
              noteLog.warn({ err }, 'note-session failed; passing prompt through');
            }
          }
          if (note.kind === 'block') {
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json');
            res.end(
              JSON.stringify({
                decision: 'block',
                reason: note.reason,
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  ...(note.sessionTitle ? { sessionTitle: note.sessionTitle } : {}),
                },
              }),
            );
            return;
          }

          let additionalContext = '';
          try {
            if (prompt && deps.userData) {
              const ctx = await composeAutoRecall({
                db: deps.db,
                llm: deps.llm ?? null,
                prompt,
                sessionId,
                cwd,
                userData: deps.userData,
                readWorker: deps.readWorker,
                logQueue: deps.logQueue,
                embedCache: deps.embedCache,
              });
              additionalContext = ctx ?? '';
            }
          } catch {
            additionalContext = '';
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              hookSpecificOutput: {
                hookEventName: 'UserPromptSubmit',
                additionalContext,
              },
            }),
          );
          return;
        }
        // Antigravity (`agy`) CLI lifecycle hooks — MUST precede the generic /hooks/ catch-all.
        if (req.method === 'POST' && req.url === '/hooks/agy/session_start') {
          sendJson(res, agyHooks.sessionStart(await readBody(req)));
          return;
        }
        if (req.method === 'POST' && req.url === '/hooks/agy/pre_invocation') {
          sendJson(res, await agyHooks.preInvocation(await readBody(req)));
          return;
        }
        if (req.method === 'POST' && req.url === '/hooks/agy/stop') {
          sendJson(res, agyHooks.stop(await readBody(req)));
          return;
        }
        if (req.method === 'POST' && req.url === '/recall') {
          const result = await handleRecallRequest(deps, await readBody(req));
          sendJson(res, result.body, result.status);
          return;
        }
        if (req.method === 'POST' && req.url?.startsWith('/hooks/')) {
          const kind = req.url.slice('/hooks/'.length);
          const body = await readBody(req);
          let payload: unknown = {};
          if (body) {
            try {
              payload = JSON.parse(body);
            } catch {
              payload = { raw: body };
            }
          }
          if (kind === 'session_end' && deps.userData && payload && typeof payload === 'object') {
            try {
              handleNoteLifecycle({
                kind: 'session_end',
                payload: payload as Record<string, unknown>,
                userData: deps.userData,
              });
            } catch (err) {
              noteLog.warn({ err }, 'note-session lifecycle failed (session_end)');
            }
          }
          if (deps.onHook) await deps.onHook(kind, payload);
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ accepted: true, kind }));
          return;
        }
        res.statusCode = 404;
        res.end('not found');
      } catch (err) {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      }
    })().catch(() => {
      // Guard: if the try/catch block itself throws (shouldn't happen, but
      // defensive), prevent an unhandled promise rejection from crashing the
      // daemon. The inner catch already handles all known error paths.
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end('internal error');
      }
    });
  });

  const requestedPort = deps.port ?? DEFAULT_DAEMON_HTTP_PORT;
  // Bind explicitly to IPv4 loopback. `localhost` resolves dual-stack but Node's HTTP
  // server binds to whatever the OS returns first — on macOS that's `::1` (IPv6-only),
  // which silently breaks any client that connects via 127.0.0.1 with no IPv6 fallback
  // (curl, simple POSTs from shell hooks, etc.). The daemon only ever receives
  // localhost traffic, so 127.0.0.1 is sufficient and predictable.
  const host = '127.0.0.1';

  return await new Promise<HttpHandle>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      const address = server.address();
      if (typeof address === 'string' || !address) {
        reject(new Error('Server address is not available'));
        return;
      }
      const actualPort = address.port;
      resolve({
        server,
        port: actualPort,
        host,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
      });
    });
  });
}
