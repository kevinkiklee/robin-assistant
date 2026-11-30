import type { IntegrationContext } from './types.ts';

/**
 * Factory for a Google REST GET helper bound to one Google service.
 *
 * Gmail and Google Calendar (and likely any future Google integration: Drive,
 * People, Sheets) all hit JSON REST endpoints with the same shape — Bearer
 * auth, throw-on-non-2xx with status and response body in the error. Keeping
 * one implementation here means a fix to error handling (e.g. structured
 * logging, a retry policy, response body truncation) lands once and reaches
 * every Google integration.
 *
 * Usage:
 *   const gmailGet = makeGoogleGet('gmail', 'https://gmail.googleapis.com/...');
 *   const data = await gmailGet<ListResponse>(ctx, `/messages?q=${q}`, token);
 */
export function makeGoogleGet(serviceName: string, baseUrl: string) {
  return async function googleGet<T>(
    ctx: IntegrationContext,
    path: string,
    token: string,
  ): Promise<T> {
    const res = await ctx.fetch(`${baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`${serviceName} ${path} returned ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  };
}

/** A 2xx response whose body was not valid JSON. The message never carries the body. */
export class GoogleResponseParseError extends Error {
  constructor(serviceName: string, method: string, path: string) {
    super(`${serviceName} ${method} ${path} returned a 2xx response that is not valid JSON`);
    this.name = 'GoogleResponseParseError';
  }
}

/**
 * Factory for a Google REST write helper (POST / DELETE with an optional JSON
 * body) bound to one Google service. Sibling of `makeGoogleGet`.
 *
 * - `Content-Type: application/json` and a JSON body are sent only when `body`
 *   is not undefined.
 * - A 204, or a 2xx with an empty body, resolves to `undefined`. A 2xx body that is
 *   not valid JSON throws `GoogleResponseParseError` (the body is never in the message).
 * - The error message carries service, method, path, status and up to 300
 *   characters of the response body. It never includes the request body, which
 *   may hold an email.
 * - `path` is appended to `baseUrl` as-is; callers encode their own segments.
 */
export function makeGoogleSend(serviceName: string, baseUrl: string) {
  return async function googleSend<T>(
    ctx: IntegrationContext,
    method: 'POST' | 'DELETE',
    path: string,
    token: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await ctx.fetch(`${baseUrl}${path}`, init);
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      throw new Error(`${serviceName} ${method} ${path} returned ${res.status}: ${text}`);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (text === '') return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      // Never echo the body: it may hold an email.
      throw new GoogleResponseParseError(serviceName, method, path);
    }
  };
}

/** The HTTP status a `makeGoogleGet` / `makeGoogleSend` error carries, or undefined for any other error. */
export function googleErrorStatus(err: unknown): number | undefined {
  if (!(err instanceof Error)) return undefined;
  const m = / returned (\d{3}):/.exec(err.message);
  return m ? Number(m[1]) : undefined;
}
