import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { ingest } from '../../brain/memory/ingest.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { resolveDaemonHttpPort, tryDaemonRecall } from './recall-client.ts';
import { startHttpServer } from './server.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-recall-client-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return { dir, db };
}

async function getUnusedPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('unexpected address')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('resolveDaemonHttpPort: prefers ROBIN_DAEMON_HTTP_PORT, falls back to ROBIN_HTTP_PORT and default 41273', () => {
  assert.equal(resolveDaemonHttpPort({}), 41273);
  assert.equal(resolveDaemonHttpPort({ ROBIN_HTTP_PORT: '41999' }), 41999);
  assert.equal(resolveDaemonHttpPort({ ROBIN_DAEMON_HTTP_PORT: '41888' }), 41888);
  assert.equal(
    resolveDaemonHttpPort({ ROBIN_HTTP_PORT: '41999', ROBIN_DAEMON_HTTP_PORT: '41888' }),
    41888,
  );
  assert.equal(
    resolveDaemonHttpPort({ ROBIN_DAEMON_HTTP_PORT: 'invalid', ROBIN_HTTP_PORT: '41999' }),
    41999,
  );
  assert.equal(resolveDaemonHttpPort({ ROBIN_HTTP_PORT: '' }), 41273);
  assert.equal(resolveDaemonHttpPort({ ROBIN_HTTP_PORT: 'not-a-port' }), 41273);
  assert.equal(resolveDaemonHttpPort({ ROBIN_HTTP_PORT: '0' }), 41273);
  assert.equal(resolveDaemonHttpPort({ ROBIN_DAEMON_HTTP_PORT: '0' }), 41273);
  assert.equal(resolveDaemonHttpPort({ ROBIN_HTTP_PORT: '-5' }), 41273);
  assert.equal(resolveDaemonHttpPort({ ROBIN_HTTP_PORT: '70000' }), 41273);
  assert.equal(resolveDaemonHttpPort({ ROBIN_HTTP_PORT: '41273abc' }), 41273);
});

test('tryDaemonRecall: returns null quickly (<250 ms) when nothing listens on port', async () => {
  const port = await getUnusedPort();
  const started = performance.now();
  const res = await tryDaemonRecall({ query: 'sourdough hydration' }, { port });
  const elapsed = performance.now() - started;
  assert.equal(res, null);
  assert.ok(elapsed < 250, `expected <250 ms fast-fail, took ${elapsed.toFixed(1)} ms`);
});

test('tryDaemonRecall: queries loopback POST /recall and returns hits, space, latencyMs', async () => {
  const { dir, db } = freshDb();
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'ingest-docs',
    content: 'Sourdough country loaf uses 78 percent hydration and 20 percent levain.',
  });
  const h = await startHttpServer({ db, llm: null, port: 0, isHealthy: () => true });
  try {
    const res = await tryDaemonRecall(
      { query: 'sourdough hydration', mode: 'lex', curated: true, limit: 5 },
      { port: h.port },
    );
    assert.ok(res !== null);
    assert.equal(res.space, 'lex');
    assert.equal(typeof res.latencyMs, 'number');
    assert.ok(res.latencyMs >= 0);
    assert.equal(res.hits.length, 1);
    assert.match(res.hits[0].body, /78 percent hydration/);
    assert.equal(res.hits[0].kind, 'knowledge.doc');
  } finally {
    await h.close();
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tryDaemonRecall: returns null on non-200 response, invalid JSON, or timeout', async () => {
  let behavior: 'error' | 'bad-json' | 'hang' = 'error';
  const srv = createHttpServer((req, res) => {
    req.resume();
    if (behavior === 'error') {
      res.statusCode = 500;
      res.end('boom');
      return;
    }
    if (behavior === 'bad-json') {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end('{not valid json');
      return;
    }
    // 'hang': keep connection open past client timeout
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  try {
    assert.equal(await tryDaemonRecall({ query: 'yarn' }, { port: addr.port }), null);
    behavior = 'bad-json';
    assert.equal(await tryDaemonRecall({ query: 'yarn' }, { port: addr.port }), null);
    behavior = 'hang';
    const t0 = performance.now();
    const hung = await tryDaemonRecall({ query: 'yarn' }, { port: addr.port, timeoutMs: 60 });
    const elapsed = performance.now() - t0;
    assert.equal(hung, null);
    assert.ok(elapsed < 250, `timeout should resolve promptly, took ${elapsed.toFixed(1)} ms`);
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
