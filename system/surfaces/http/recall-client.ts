import { request as httpRequest } from 'node:http';
import type { EmbedSpace } from '../../brain/memory/query-embed.ts';
import type { RecallHit } from '../../brain/memory/recall.ts';

export const DEFAULT_DAEMON_HTTP_PORT = 41273;
const DEFAULT_CONNECT_TIMEOUT_MS = 200;
const DEFAULT_TOTAL_TIMEOUT_MS = 4000;

export interface DaemonRecallRequest {
  query: string;
  limit?: number;
  mode?: 'lex' | 'vec' | 'hybrid';
  curated?: boolean;
  kinds?: string[];
  space?: EmbedSpace;
  preferLocal?: boolean;
}

export interface DaemonRecallResponse {
  hits: RecallHit[];
  space: string;
  latencyMs: number;
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const port = Number.parseInt(trimmed, 10);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/**
 * Resolve the daemon's loopback HTTP port from `ROBIN_DAEMON_HTTP_PORT`,
 * falling back to `ROBIN_HTTP_PORT` and then `41273`.
 */
export function resolveDaemonHttpPort(env: NodeJS.ProcessEnv = process.env): number {
  return (
    parsePort(env.ROBIN_DAEMON_HTTP_PORT) ??
    parsePort(env.ROBIN_HTTP_PORT) ??
    DEFAULT_DAEMON_HTTP_PORT
  );
}

/**
 * Post a manual recall query to the local daemon's `POST /recall` endpoint,
 * returning `null` cleanly on connection refusal, timeout, or HTTP/parse errors
 * so CLI and MCP callers can fall back to direct-DB recall without throwing.
 */
export async function tryDaemonRecall(
  req: DaemonRecallRequest,
  opts: { port?: number; timeoutMs?: number } = {},
): Promise<DaemonRecallResponse | null> {
  if (!req.query || req.query.trim().length === 0) return null;
  const port = opts.port ?? resolveDaemonHttpPort();
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const totalTimeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);
  const connectTimeoutMs = Math.min(DEFAULT_CONNECT_TIMEOUT_MS, totalTimeoutMs);
  const payload = JSON.stringify(req);

  return await new Promise<DaemonRecallResponse | null>((resolve) => {
    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    let clientReq: ReturnType<typeof httpRequest> | null = null;

    const finish = (value: DaemonRecallResponse | null): void => {
      if (settled) return;
      settled = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (value === null && clientReq && !clientReq.destroyed) {
        clientReq.destroy();
      }
      resolve(value);
    };

    totalTimer = setTimeout(() => finish(null), totalTimeoutMs);
    totalTimer.unref?.();

    clientReq = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/recall',
        method: 'POST',
        agent: false,
        headers: {
          host: `127.0.0.1:${port}`,
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
          connection: 'close',
        },
      },
      (res) => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (res.statusCode !== 200) {
          res.resume();
          finish(null);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('error', () => finish(null));
        res.once('close', () => {
          if (!settled && !res.complete) finish(null);
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              !Array.isArray((parsed as DaemonRecallResponse).hits) ||
              typeof (parsed as DaemonRecallResponse).space !== 'string' ||
              typeof (parsed as DaemonRecallResponse).latencyMs !== 'number'
            ) {
              finish(null);
              return;
            }
            finish(parsed as DaemonRecallResponse);
          } catch {
            finish(null);
          }
        });
      },
    );

    clientReq.on('socket', (socket) => {
      if (!socket.connecting) return;
      connectTimer = setTimeout(() => finish(null), connectTimeoutMs);
      connectTimer.unref?.();
      socket.once('connect', () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      });
    });

    clientReq.on('error', () => finish(null));
    clientReq.end(payload);
  });
}
