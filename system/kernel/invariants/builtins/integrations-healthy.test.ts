import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import { policiesSchema } from '../../config/schema.ts';
import { integrationsHealthyInvariant } from './integrations-healthy.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-inv-integ-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

test('integrations.healthy: ok when no integrations have errors', async () => {
  const db = freshDb();
  const inv = integrationsHealthyInvariant(db);
  const r = await inv.check();
  assert.equal(r.ok, true);
  closeDb(db);
});

test('integrations.healthy: ok when consecutive_errors is below threshold (5)', async () => {
  const db = freshDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO integration_state (integration_name, key, value, updated_at) VALUES (?, ?, ?, ?)`,
  ).run('flaky', 'consecutive_errors', '3', now);

  const r = await integrationsHealthyInvariant(db).check();
  assert.equal(r.ok, true);
  closeDb(db);
});

test('integrations.healthy: fails when an integration crosses the 5-error threshold', async () => {
  const db = freshDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO integration_state (integration_name, key, value, updated_at) VALUES (?, ?, ?, ?)`,
  ).run('dead', 'consecutive_errors', '7', now);

  const r = await integrationsHealthyInvariant(db).check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /dead\(7\)/);
  closeDb(db);
});

test('integrations.healthy: reports every broken integration in the message', async () => {
  const db = freshDb();
  const now = new Date().toISOString();
  const ins = db.prepare(
    `INSERT INTO integration_state (integration_name, key, value, updated_at) VALUES (?, ?, ?, ?)`,
  );
  ins.run('google_drive', 'consecutive_errors', '12', now);
  ins.run('youtube', 'consecutive_errors', '8', now);
  ins.run('acme_sync', 'consecutive_errors', '1', now); // below threshold, should NOT appear

  const r = await integrationsHealthyInvariant(db).check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /google_drive\(12\)/);
  assert.match(r.message ?? '', /youtube\(8\)/);
  assert.doesNotMatch(r.message ?? '', /acme_sync/);
  closeDb(db);
});

test('integrations.healthy: invariant metadata is set for runbook generation', () => {
  const db = freshDb();
  const inv = integrationsHealthyInvariant(db);
  assert.equal(inv.name, 'integrations.healthy');
  assert.equal(inv.severity, 'warning');
  assert.ok(inv.symptom.length > 0);
  assert.ok(inv.cause.length > 0);
  assert.ok(inv.fix.length > 0);
  closeDb(db);
});

test('integrations.healthy: platform-skipped integration is exempt, others still fire', async () => {
  const db = freshDb();
  const now = new Date().toISOString();
  const ins = db.prepare(
    `INSERT INTO integration_state (integration_name, key, value, updated_at) VALUES (?, ?, ?, ?)`,
  );
  ins.run('macthing', 'consecutive_errors', '9', now);
  const exempt = await integrationsHealthyInvariant(db, () => new Set(['macthing'])).check();
  assert.equal(exempt.ok, true);
  ins.run('dead', 'consecutive_errors', '7', now);
  const r = await integrationsHealthyInvariant(db, () => new Set(['macthing'])).check();
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.message ?? '', /macthing/);
  closeDb(db);
});

// --- unreachable rule + reconnect grace (offline Robin) ---

const GRACE_NOW = new Date('2030-03-15T12:00:00.000Z');
const minsAgo = (m: number) => new Date(GRACE_NOW.getTime() - m * 60_000).toISOString();
const withNet = (network: Record<string, unknown>) => ({
  policies: () => policiesSchema.parse({ network }),
  now: () => GRACE_NOW,
});

function brokenDb() {
  const db = freshDb();
  db.prepare(
    `INSERT INTO integration_state (integration_name, key, value, updated_at) VALUES (?, ?, ?, ?)`,
  ).run('dead', 'consecutive_errors', '7', GRACE_NOW.toISOString());
  return db;
}

test('integrations.healthy: quiet while mode is local-only', async () => {
  const db = brokenDb();
  const held = withNet({ mode: 'local-only', set_by: 'auto', reason: 'unreachable' });
  assert.equal((await integrationsHealthyInvariant(db, undefined, held).check()).ok, true);
  closeDb(db);
});

test('integrations.healthy: quiet inside reconnect grace, alerts after it', async () => {
  const db = brokenDb();
  const inside = withNet({ mode: 'online', unreachable_cleared_at: minsAgo(10) });
  assert.equal((await integrationsHealthyInvariant(db, undefined, inside).check()).ok, true);
  const after = withNet({ mode: 'online', unreachable_cleared_at: minsAgo(31) });
  const r = await integrationsHealthyInvariant(db, undefined, after).check();
  assert.equal(r.ok, false);
  assert.match(r.message ?? '', /dead\(7\)/);
  closeDb(db);
});

test('integrations.healthy: an unreadable policy never hides a broken integration', async () => {
  const db = brokenDb();
  const r = await integrationsHealthyInvariant(db, undefined, {
    policies: () => {
      throw new Error('no policies.yaml');
    },
  }).check();
  assert.equal(r.ok, false);
  closeDb(db);
});
