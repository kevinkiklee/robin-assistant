import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import { dbFilePath, resolveUserDataDir } from '../../lib/paths.ts';
import { writeEnvKey } from '../../lib/secrets/env-file.ts';
import { loadEnvFile } from '../../lib/secrets/load-env.ts';
import { restartDaemon } from '../../lib/service/manager.ts';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const DEFAULT_PORT = 8089;

// `access_type=offline` + `prompt=consent` together are what guarantee Google
// returns a *new* refresh_token. Without `prompt=consent` Google returns the old
// one (or nothing if the cached consent is fresh) — silently leaving us with the
// same revoked token we started with. Providers using an `offline` scope need
// neither extra query param.
const GOOGLE_CONSENT_PARAMS = { access_type: 'offline', prompt: 'consent' };

export interface OAuthPreset {
  /** Env-var prefix for CLIENT_ID / CLIENT_SECRET / REFRESH_TOKEN. */
  envPrefix: string;
  scopes: string[];
  label: string;
  authUrl: string;
  tokenUrl: string;
  /** Local redirect path; MUST match a Redirect URI registered with the provider. */
  callbackPath: string;
  /** Extra authorize-URL query params (provider-specific consent flags). */
  extraAuthParams: Record<string, string>;
  /**
   * When set, seed the integration's `integration_state` rows with the tokens
   * from the code exchange (refresh + access + expiry) and clear the
   * auth-death latch / refresh cooloff written by the shared OAuth helper.
   * Required for providers whose integration reads
   *   ctx.state.get('<x>_refresh_token') ?? process.env.<X>_REFRESH_TOKEN
   * (providers that rotate single-use refresh tokens and cache the latest in
   * state) — a stale cached row would otherwise SHADOW the fresh .env value,
   * and a process with a stale env would replay a dead token the moment state
   * is empty. Seeding state directly means every process (daemon, MCP servers,
   * scripts) reads the fresh token immediately, no restart choreography.
   * Assumes the integration's state-key prefix equals its integration name.
   * Google integrations read the refresh token from env only → leave unset.
   */
  clearStateFor?: string;
}

/**
 * Built-in OAuth presets. Each entry names the env-var prefix the integration
 * already uses and the provider endpoints / scopes to request.
 *
 * Per-user custom presets live in `user-data/config/reauth.yaml` and are merged
 * by `loadPresets()`. Keep scopes minimal — broader scopes flip Google into
 * "sensitive" review even though we're not publishing.
 */
export const BUILTIN_PRESETS: Record<string, OAuthPreset> = {
  gmail: {
    envPrefix: 'GMAIL',
    scopes: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.compose',
    ],
    label: 'Gmail (read + drafts)',
    authUrl: GOOGLE_AUTH_URL,
    tokenUrl: GOOGLE_TOKEN_URL,
    callbackPath: '/oauth/callback',
    extraAuthParams: GOOGLE_CONSENT_PARAMS,
  },
  google_calendar: {
    envPrefix: 'GOOGLE_CALENDAR',
    // calendar.events grants read + write on event data without ACL/calendar-
    // list management. To also create/delete calendars (rare), upgrade to
    // the broader `calendar` scope.
    scopes: ['https://www.googleapis.com/auth/calendar.events'],
    label: 'Google Calendar (read + write)',
    authUrl: GOOGLE_AUTH_URL,
    tokenUrl: GOOGLE_TOKEN_URL,
    callbackPath: '/oauth/callback',
    extraAuthParams: GOOGLE_CONSENT_PARAMS,
  },
};

/**
 * Load built-in OAuth presets merged with any operator-defined presets in
 * `user-data/config/reauth.yaml`. Missing or empty YAML degrades cleanly to
 * the built-in presets.
 */
export function loadPresets(userDataDir?: string): Record<string, OAuthPreset> {
  const dir = userDataDir ?? resolveUserDataDir();
  const path = join(dir, 'config', 'reauth.yaml');
  if (!existsSync(path)) return { ...BUILTIN_PRESETS };
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(path, 'utf8'));
  } catch {
    return { ...BUILTIN_PRESETS };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...BUILTIN_PRESETS };
  }
  const merged: Record<string, OAuthPreset> = { ...BUILTIN_PRESETS };
  for (const [name, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const p = raw as Partial<OAuthPreset>;
    if (!p.envPrefix || !p.authUrl || !p.tokenUrl || !p.callbackPath) continue;
    merged[name] = {
      envPrefix: String(p.envPrefix),
      scopes: Array.isArray(p.scopes) ? p.scopes.map(String) : [],
      label: p.label ? String(p.label) : name,
      authUrl: String(p.authUrl),
      tokenUrl: String(p.tokenUrl),
      callbackPath: String(p.callbackPath),
      extraAuthParams:
        p.extraAuthParams &&
        typeof p.extraAuthParams === 'object' &&
        !Array.isArray(p.extraAuthParams)
          ? Object.fromEntries(Object.entries(p.extraAuthParams).map(([k, v]) => [k, String(v)]))
          : {},
      ...(p.clearStateFor ? { clearStateFor: String(p.clearStateFor) } : {}),
    };
  }
  return merged;
}

export interface ReauthOptions {
  integration: string;
  port?: number;
}

/**
 * Resolve the redirect URI plus the local port/path to listen on. An explicit
 * `<PREFIX>_REDIRECT_URI` override wins and is honored verbatim (its port and
 * path drive the local capture server), so a user can match whatever their
 * provider app has registered — a different port OR a different path — without
 * editing code. Absent an override, we build `http://localhost:<port><path>`
 * from the `--port` flag (or DEFAULT_PORT) and the preset's callback path.
 */
export function resolveRedirect(
  override: string | undefined,
  portOpt: number | undefined,
  preset: Pick<OAuthPreset, 'callbackPath'>,
): { redirectUri: string; port: number; callbackPath: string } {
  if (override) {
    const u = new URL(override);
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    return { redirectUri: override, port, callbackPath: u.pathname };
  }
  const port = portOpt ?? DEFAULT_PORT;
  return {
    redirectUri: `http://localhost:${port}${preset.callbackPath}`,
    port,
    callbackPath: preset.callbackPath,
  };
}

export async function runReauth(opts: ReauthOptions): Promise<void> {
  const userData = resolveUserDataDir();
  const presets = loadPresets(userData);
  const preset = presets[opts.integration];
  if (!preset) {
    const known = Object.keys(presets).join(', ');
    throw new Error(`unknown integration '${opts.integration}'. known: ${known}`);
  }

  loadEnvFile(userData);

  const clientId = process.env[`${preset.envPrefix}_CLIENT_ID`];
  const clientSecret = process.env[`${preset.envPrefix}_CLIENT_SECRET`];
  if (!clientId || !clientSecret) {
    throw new Error(
      `${preset.envPrefix}_CLIENT_ID / _CLIENT_SECRET must be set in user-data/config/secrets/.env before reauth.`,
    );
  }

  // The redirect URI must match one the provider has pre-registered EXACTLY.
  // A `<PREFIX>_REDIRECT_URI` env override wins so the user can point at
  // whatever is registered (different port OR path) without a code change;
  // otherwise fall back to localhost + the preset's default path.
  const { redirectUri, port, callbackPath } = resolveRedirect(
    process.env[`${preset.envPrefix}_REDIRECT_URI`],
    opts.port,
    preset,
  );
  const state = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  const consentUrl = new URL(preset.authUrl);
  consentUrl.searchParams.set('client_id', clientId);
  consentUrl.searchParams.set('redirect_uri', redirectUri);
  consentUrl.searchParams.set('response_type', 'code');
  consentUrl.searchParams.set('scope', preset.scopes.join(' '));
  consentUrl.searchParams.set('state', state);
  for (const [key, value] of Object.entries(preset.extraAuthParams)) {
    consentUrl.searchParams.set(key, value);
  }

  console.log(`\nReauthorizing ${preset.label}.`);
  console.log(
    `Listening on ${redirectUri} (this redirect URI must be registered with the provider)\n`,
  );
  console.log("If the browser doesn't open, paste this URL manually:\n");
  console.log(`  ${consentUrl.toString()}\n`);

  const code = await captureCodeViaLocalServer({
    port,
    callbackPath,
    expectedState: state,
    openUrl: consentUrl.toString(),
  });
  console.log('\nGot consent code. Exchanging for refresh token...');

  const tokens = await exchangeCodeForTokens({
    code,
    clientId,
    clientSecret,
    redirectUri,
    tokenUrl: preset.tokenUrl,
  });
  if (!tokens.refresh_token) {
    throw new Error(
      'Provider returned no refresh_token. Google: usually a stale consent — retry and confirm the consent screen showed all requested permissions. Other providers: ensure the required offline/refresh scope was granted.',
    );
  }

  const envPath = join(userData, 'config', 'secrets', '.env');
  upsertEnvKey(envPath, `${preset.envPrefix}_REFRESH_TOKEN`, tokens.refresh_token);

  console.log(`\n✓ Wrote new ${preset.envPrefix}_REFRESH_TOKEN to ${envPath}`);

  // Seed the fresh tokens straight into integration_state (and clear the
  // auth-death latch + cooloff) so every process — daemon, MCP servers,
  // standalone scripts — reads the new token immediately. Writing only .env
  // and clearing state used to leave a window where a process with a stale
  // env replayed a dead token against a rotating-token provider.
  if (preset.clearStateFor) {
    const db = openDb(dbFilePath(userData));
    try {
      seedFreshTokenState(db, preset.clearStateFor, {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_in: tokens.expires_in,
      });
      console.log(
        '✓ Seeded fresh access + refresh tokens into integration_state (stale cache and auth-death latch cleared)',
      );
    } finally {
      closeDb(db);
    }
  }

  // Google: drop the cached access token (minted for the old scopes) and any
  // revoked mark, so the next call refreshes with the new grant.
  const cacheTarget = reauthCacheTarget(opts.integration, presets);
  if (cacheTarget) {
    const db = openDb(dbFilePath(userData));
    try {
      const n = clearGoogleTokenCache(db, cacheTarget);
      console.log(
        `✓ Cleared ${n} cached access-token row(s); the next call uses the new permissions`,
      );
    } finally {
      closeDb(db);
    }
  }

  // Try to nudge the daemon so the new token is picked up. The daemon reads
  // process.env at start, so we have to bounce it. If launchd is supervising
  // it'll respawn automatically; otherwise the user needs to restart by hand.
  const restarted = await bounceDaemonIfRunning(userData);
  console.log(
    restarted
      ? 'Sent SIGTERM to running daemon (launchd should respawn it). Verify with `robin doctor`.'
      : 'No running daemon detected. Restart the daemon manually (`robin daemon --foreground` or via launchd) to pick up the new token.',
  );
}

interface CaptureOpts {
  port: number;
  callbackPath: string;
  expectedState: string;
  openUrl: string;
}

function captureCodeViaLocalServer(opts: CaptureOpts): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (!req.url) {
        res.statusCode = 400;
        res.end('missing url');
        return;
      }
      const url = new URL(req.url, `http://localhost:${opts.port}`);
      if (url.pathname !== opts.callbackPath) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      const error = url.searchParams.get('error');
      if (error) {
        // Surface error_description too — OAuth errors like `request_unauthorized`
        // are opaque without it.
        const desc = url.searchParams.get('error_description');
        const detail = desc ? `${error}: ${desc}` : error;
        res.statusCode = 400;
        res.end(`The provider returned an OAuth error: ${detail}. You can close this tab.`);
        server.close();
        reject(new Error(`oauth consent returned error: ${detail}`));
        return;
      }
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      if (!code) {
        res.statusCode = 400;
        res.end('missing code');
        server.close();
        reject(new Error('callback missing code parameter'));
        return;
      }
      // State check guards against the (unlikely but cheap) case where a
      // different process triggered a parallel consent flow on the same port.
      if (state !== opts.expectedState) {
        res.statusCode = 400;
        res.end('state mismatch');
        server.close();
        reject(new Error('oauth state mismatch — possible cross-flow callback'));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><meta charset=utf-8><title>robin reauth</title>' +
          '<style>body{font:14px/1.5 -apple-system,system-ui,sans-serif;color:#1a1a1a;background:#f5f4ee;padding:48px;max-width:520px;margin:auto}h1{font-size:18px;color:#d44715}</style>' +
          '<h1>Robin: reauth complete</h1>' +
          '<p>You can close this tab and return to the terminal.</p>',
      );
      server.close();
      resolve(code);
    });
    server.on('error', (err) => reject(err));
    server.listen(opts.port, '127.0.0.1', () => {
      // Best-effort browser launch (macOS only here; the URL is already printed
      // for non-macOS or when `open` is missing).
      execFile('open', [opts.openUrl], () => {
        // ignore errors — we already told the user how to paste the URL
      });
    });
  });
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope: string;
  token_type: string;
}

async function exchangeCodeForTokens(args: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tokenUrl: string;
}): Promise<TokenResponse> {
  const body = new URLSearchParams({
    code: args.code,
    client_id: args.clientId,
    client_secret: args.clientSecret,
    redirect_uri: args.redirectUri,
    grant_type: 'authorization_code',
  });
  const res = await fetch(args.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`token exchange returned ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as TokenResponse;
}

/**
 * Delete an integration's cached OAuth token rows (`*_refresh_token`,
 * `*_access_token`, `*_access_token_expiry`) from `integration_state`, leaving
 * cursors, `last_sync`, and everything else intact. Returns the number of rows
 * deleted. Used after a reauth for providers whose integration prefers the
 * state-cached refresh token over the .env value (see `clearStateFor`).
 */
export function clearShadowingTokenRows(db: RobinDb, integrationName: string): number {
  const res = db
    .prepare(
      `DELETE FROM integration_state
       WHERE integration_name = ?
         AND (key LIKE '%\\_refresh\\_token' ESCAPE '\\'
           OR key LIKE '%\\_access\\_token' ESCAPE '\\'
           OR key LIKE '%\\_access\\_token\\_expiry' ESCAPE '\\')`,
    )
    .run(integrationName);
  return res.changes;
}

/**
 * Google integrations keep a short-lived access token in `integration_state`
 * (`google_access_token` + expiry, see `_auth/oauth-google.ts`) and mark
 * `auth_status = revoked` after a failed refresh. A reauth that adds a scope
 * must drop both, or the next call reuses a token minted for the OLD scopes for
 * up to an hour (a send then fails 403). Returns the number of rows deleted.
 */
export function clearGoogleTokenCache(db: RobinDb, integrationName: string): number {
  return db
    .prepare(
      `DELETE FROM integration_state
       WHERE integration_name = ?
         AND (key IN ('google_access_token', 'google_access_token_expiry')
           OR (key = 'auth_status' AND value = 'revoked'))`,
    )
    .run(integrationName).changes;
}

/** The integration whose Google access-token cache a reauth must clear, or null when none applies. */
export function reauthCacheTarget(
  integration: string,
  presets: Record<string, OAuthPreset> = BUILTIN_PRESETS,
): string | null {
  const preset = presets[integration];
  return preset && !preset.clearStateFor && preset.authUrl === GOOGLE_AUTH_URL ? integration : null;
}

/**
 * Seed an integration's `integration_state` with the tokens just obtained from
 * a code exchange, replacing any stale cached rows, and clear the auth-death
 * latch (`<name>_auth_dead_at/_reason`) and refresh cooloff
 * (`<name>_refresh_cooloff_until`) written by the shared OAuth refresh helper.
 * Assumes the integration's state-key prefix equals its integration name.
 * Cursors, last_sync, and counters are left intact.
 */
export function seedFreshTokenState(
  db: RobinDb,
  integrationName: string,
  tokens: { access_token: string; refresh_token: string; expires_in: number },
  nowMs: number = Date.now(),
): void {
  clearShadowingTokenRows(db, integrationName);
  const del = db.prepare('DELETE FROM integration_state WHERE integration_name = ? AND key = ?');
  for (const suffix of ['auth_dead_at', 'auth_dead_reason', 'refresh_cooloff_until']) {
    del.run(integrationName, `${integrationName}_${suffix}`);
  }
  const ins = db.prepare(`
    INSERT INTO integration_state (integration_name, key, value, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT (integration_name, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  ins.run(integrationName, `${integrationName}_refresh_token`, tokens.refresh_token);
  ins.run(integrationName, `${integrationName}_access_token`, tokens.access_token);
  ins.run(
    integrationName,
    `${integrationName}_access_token_expiry`,
    String(nowMs + tokens.expires_in * 1000),
  );
}

/**
 * Atomically replace (or append) a `KEY=value` line in a .env file.
 * Preserves all other lines, including comments and blank lines. The value
 * is double-quoted only if it contains whitespace or `=`; OAuth refresh
 * tokens never need quoting in practice but the check is defensive.
 */
export function upsertEnvKey(path: string, key: string, value: string): void {
  writeEnvKey(path, key, value, { backups: false });
}

export async function bounceDaemonIfRunning(
  userData: string,
  restart: (opts: {
    userData: string;
  }) => Promise<'supervisor' | 'sigterm' | 'not-running'> = restartDaemon,
): Promise<boolean> {
  // Supervisor restart (launchctl kickstart -k / systemctl --user restart) when
  // supervised — a clean recycle even when the old process is wedged in
  // shutdown — else SIGTERM to the pidfile's process.
  return (await restart({ userData })) !== 'not-running';
}
