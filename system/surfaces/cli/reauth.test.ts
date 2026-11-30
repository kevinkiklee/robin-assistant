import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import {
  BUILTIN_PRESETS,
  clearGoogleTokenCache,
  clearShadowingTokenRows,
  loadPresets,
  reauthCacheTarget,
  resolveRedirect,
  seedFreshTokenState,
  upsertEnvKey,
} from './reauth.ts';

function freshEnv(initial = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'robin-reauth-env-'));
  const path = join(dir, '.env');
  writeFileSync(path, initial, 'utf8');
  return path;
}

test('upsertEnvKey: replaces an existing key in place', () => {
  const path = freshEnv(
    [
      '# comment line stays',
      'GMAIL_CLIENT_ID=cid',
      'GMAIL_REFRESH_TOKEN=old-token-here',
      'GMAIL_CLIENT_SECRET=csec',
      '',
    ].join('\n'),
  );
  upsertEnvKey(path, 'GMAIL_REFRESH_TOKEN', 'new-token-12345');
  const out = readFileSync(path, 'utf8');
  assert.match(out, /GMAIL_REFRESH_TOKEN=new-token-12345/);
  assert.equal(out.match(/GMAIL_REFRESH_TOKEN=/g)?.length, 1, 'no duplicate keys');
  assert.match(out, /# comment line stays/);
  assert.match(out, /GMAIL_CLIENT_ID=cid/);
  assert.match(out, /GMAIL_CLIENT_SECRET=csec/);
});

test('upsertEnvKey: appends when the key is absent', () => {
  const path = freshEnv('FOO=bar\n');
  upsertEnvKey(path, 'BAZ', 'qux');
  const out = readFileSync(path, 'utf8');
  assert.match(out, /FOO=bar/);
  assert.match(out, /BAZ=qux/);
});

test('upsertEnvKey: respects export-prefixed lines', () => {
  const path = freshEnv('export GMAIL_REFRESH_TOKEN=stale\n');
  upsertEnvKey(path, 'GMAIL_REFRESH_TOKEN', 'fresh');
  const out = readFileSync(path, 'utf8');
  // We don't preserve the `export ` prefix, but we must replace the line, not
  // append a duplicate.
  assert.equal(out.match(/GMAIL_REFRESH_TOKEN=/g)?.length, 1);
  assert.match(out, /GMAIL_REFRESH_TOKEN=fresh/);
});

test('upsertEnvKey: only quotes values that need it', () => {
  const path = freshEnv('');
  upsertEnvKey(path, 'SAFE', 'abc123-_.~/');
  upsertEnvKey(path, 'WHITESPACEY', 'has spaces');
  const out = readFileSync(path, 'utf8');
  assert.match(out, /^SAFE=abc123-_\.~\/$/m);
  assert.match(out, /^WHITESPACEY="has spaces"$/m);
});

test('upsertEnvKey: creates file if missing-but-parent-exists case is OK', () => {
  // We only set up `existsSync` fallthrough; the parent dir must exist already
  // (the CLI guarantees this via paths.ts). This test just confirms an empty
  // initial file is handled.
  const path = freshEnv('');
  upsertEnvKey(path, 'X', '1');
  assert.match(readFileSync(path, 'utf8'), /X=1/);
});

test('resolveRedirect: falls back to localhost + preset path + default port', () => {
  const r = resolveRedirect(undefined, undefined, { callbackPath: '/callback' });
  assert.equal(r.redirectUri, 'http://localhost:8089/callback');
  assert.equal(r.port, 8089);
  assert.equal(r.callbackPath, '/callback');
});

test('resolveRedirect: honors the --port flag when no override', () => {
  const r = resolveRedirect(undefined, 9000, { callbackPath: '/oauth/callback' });
  assert.equal(r.redirectUri, 'http://localhost:9000/oauth/callback');
  assert.equal(r.port, 9000);
  assert.equal(r.callbackPath, '/oauth/callback');
});

test('resolveRedirect: override wins and drives port + path verbatim', () => {
  // A registered redirect on a different port AND path — both must be honored,
  // and the override URI is used exactly (it must byte-match the registration).
  const r = resolveRedirect('http://localhost:1234/acme_fit/cb', 8089, {
    callbackPath: '/callback',
  });
  assert.equal(r.redirectUri, 'http://localhost:1234/acme_fit/cb');
  assert.equal(r.port, 1234);
  assert.equal(r.callbackPath, '/acme_fit/cb');
});

test('loadPresets: falls back to built-in presets when reauth.yaml is absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-reauth-cfg-'));
  const presets = loadPresets(dir);
  assert.deepEqual(Object.keys(presets).sort(), Object.keys(BUILTIN_PRESETS).sort());
});

test('loadPresets: merges custom presets from user-data/config/reauth.yaml', () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-reauth-cfg-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(
    join(dir, 'config', 'reauth.yaml'),
    [
      'acme_fit:',
      '  envPrefix: ACME_FIT',
      '  scopes:',
      '    - offline',
      '    - read:activity',
      '  label: Acme Fit (activity)',
      '  authUrl: https://auth.acme.example/oauth/authorize',
      '  tokenUrl: https://auth.acme.example/oauth/token',
      '  callbackPath: /callback',
      '  extraAuthParams: {}',
      '  clearStateFor: acme_fit',
      '',
    ].join('\n'),
    'utf8',
  );
  const presets = loadPresets(dir);
  assert.ok(presets.gmail, 'built-in gmail preserved');
  assert.ok(presets.google_calendar, 'built-in google_calendar preserved');
  assert.deepEqual(presets.acme_fit, {
    envPrefix: 'ACME_FIT',
    scopes: ['offline', 'read:activity'],
    label: 'Acme Fit (activity)',
    authUrl: 'https://auth.acme.example/oauth/authorize',
    tokenUrl: 'https://auth.acme.example/oauth/token',
    callbackPath: '/callback',
    extraAuthParams: {},
    clearStateFor: 'acme_fit',
  });
  assert.equal(reauthCacheTarget('acme_fit', presets), null);
});

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-reauth-db-'));
  const db = openDb(join(dir, 'robin.sqlite'));
  db.exec(
    `CREATE TABLE integration_state (
       integration_name TEXT NOT NULL,
       key TEXT NOT NULL,
       value TEXT,
       updated_at TEXT,
       PRIMARY KEY (integration_name, key)
     )`,
  );
  return db;
}

function seedAcmeFit(db: RobinDb): void {
  const rows: Array<[string, string, string]> = [
    ['acme_fit', 'acme_fit_refresh_token', 'dead-rotated-token'],
    ['acme_fit', 'acme_fit_access_token', 'cached-access'],
    ['acme_fit', 'acme_fit_access_token_expiry', '1753000000000'],
    ['acme_fit', 'cursor_activity', '2026-07-20T20:00:16Z'],
    ['acme_fit', 'last_sync', '2026-07-20T20:00:16Z'],
    ['acme_fit', 'consecutive_errors', '1'],
    // A different integration that must be left untouched.
    ['gmail', 'google_access_token', 'gmail-cached'],
  ];
  const stmt = db.prepare(
    'INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)',
  );
  for (const [name, key, value] of rows) stmt.run(name, key, value);
}

function keysFor(db: RobinDb, integrationName: string): string[] {
  return (
    db
      .prepare('SELECT key FROM integration_state WHERE integration_name = ? ORDER BY key')
      .all(integrationName) as Array<{ key: string }>
  ).map((r) => r.key);
}

test('clearShadowingTokenRows: deletes only the cached token rows', () => {
  const db = freshDb();
  try {
    seedAcmeFit(db);
    const deleted = clearShadowingTokenRows(db, 'acme_fit');
    assert.equal(deleted, 3, 'refresh_token + access_token + access_token_expiry');
    // Cursors, last_sync, and the error counter survive — only tokens are cleared.
    assert.deepEqual(keysFor(db, 'acme_fit'), [
      'consecutive_errors',
      'cursor_activity',
      'last_sync',
    ]);
  } finally {
    closeDb(db);
  }
});

test('clearShadowingTokenRows: is scoped to the named integration', () => {
  const db = freshDb();
  try {
    seedAcmeFit(db);
    clearShadowingTokenRows(db, 'acme_fit');
    // gmail's cached token must be untouched — reauth of one provider must not
    // clear another's state.
    assert.deepEqual(keysFor(db, 'gmail'), ['google_access_token']);
  } finally {
    closeDb(db);
  }
});

test('clearGoogleTokenCache: drops the cached access token and a revoked mark, keeps cursors', () => {
  const db = freshDb();
  try {
    const stmt = db.prepare(
      'INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)',
    );
    for (const [name, key, value] of [
      ['gmail', 'google_access_token', 'old-scope-token'],
      ['gmail', 'google_access_token_expiry', '1753000000000'],
      ['gmail', 'auth_status', 'revoked'],
      ['gmail', 'last_sync_ts', '1753000000000'],
      ['google_calendar', 'google_access_token', 'calendar-cached'],
    ]) {
      stmt.run(name, key, value);
    }
    assert.equal(clearGoogleTokenCache(db, 'gmail'), 3);
    // The next call mints a token with the newly granted scopes; the sync cursor survives,
    // and another Google integration's cache is untouched.
    assert.deepEqual(keysFor(db, 'gmail'), ['last_sync_ts']);
    assert.deepEqual(keysFor(db, 'google_calendar'), ['google_access_token']);
  } finally {
    closeDb(db);
  }
});

test('reauthCacheTarget: Google presets clear their own access-token cache; rotating providers seed instead', () => {
  assert.equal(reauthCacheTarget('gmail'), 'gmail');
  assert.equal(reauthCacheTarget('google_calendar'), 'google_calendar');
  assert.equal(reauthCacheTarget('nonesuch'), null);
});

test('clearShadowingTokenRows: no matching rows returns 0', () => {
  const db = freshDb();
  try {
    const deleted = clearShadowingTokenRows(db, 'acme_fit');
    assert.equal(deleted, 0);
  } finally {
    closeDb(db);
  }
});

function stateValue(db: RobinDb, integrationName: string, key: string): string | null {
  const row = db
    .prepare('SELECT value FROM integration_state WHERE integration_name = ? AND key = ?')
    .get(integrationName, key) as { value: string } | undefined;
  return row?.value ?? null;
}

test('seedFreshTokenState: replaces stale token rows with the exchanged tokens', () => {
  const db = freshDb();
  try {
    seedAcmeFit(db);
    seedFreshTokenState(
      db,
      'acme_fit',
      { access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_in: 3600 },
      1_800_000_000_000,
    );
    assert.equal(stateValue(db, 'acme_fit', 'acme_fit_refresh_token'), 'fresh-refresh');
    assert.equal(stateValue(db, 'acme_fit', 'acme_fit_access_token'), 'fresh-access');
    assert.equal(stateValue(db, 'acme_fit', 'acme_fit_access_token_expiry'), '1800003600000');
    // Cursors and counters survive; gmail is untouched.
    assert.equal(stateValue(db, 'acme_fit', 'cursor_activity'), '2026-07-20T20:00:16Z');
    assert.equal(stateValue(db, 'gmail', 'google_access_token'), 'gmail-cached');
  } finally {
    closeDb(db);
  }
});

test('seedFreshTokenState: clears the auth-death latch and refresh cooloff', () => {
  const db = freshDb();
  try {
    seedAcmeFit(db);
    const stmt = db.prepare(
      'INSERT INTO integration_state (integration_name, key, value) VALUES (?, ?, ?)',
    );
    stmt.run('acme_fit', 'acme_fit_auth_dead_at', '2026-07-24T08:00:19.000Z');
    stmt.run('acme_fit', 'acme_fit_auth_dead_reason', 'refresh 400: invalid_request');
    stmt.run('acme_fit', 'acme_fit_refresh_cooloff_until', '1753500000000');
    seedFreshTokenState(db, 'acme_fit', {
      access_token: 'a',
      refresh_token: 'r',
      expires_in: 60,
    });
    assert.equal(stateValue(db, 'acme_fit', 'acme_fit_auth_dead_at'), null);
    assert.equal(stateValue(db, 'acme_fit', 'acme_fit_auth_dead_reason'), null);
    assert.equal(stateValue(db, 'acme_fit', 'acme_fit_refresh_cooloff_until'), null);
    assert.equal(stateValue(db, 'acme_fit', 'acme_fit_refresh_token'), 'r');
  } finally {
    closeDb(db);
  }
});

test('bounceDaemonIfRunning: maps restartDaemon outcomes to a boolean', async () => {
  const { bounceDaemonIfRunning } = await import('./reauth.ts');
  assert.equal(await bounceDaemonIfRunning('/x', async () => 'not-running'), false);
  assert.equal(await bounceDaemonIfRunning('/x', async () => 'supervisor'), true);
  assert.equal(await bounceDaemonIfRunning('/x', async () => 'sigterm'), true);
});
