import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { believe } from '../../brain/memory/belief.ts';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { ingest } from '../../brain/memory/ingest.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import type { DaemonRecallRequest } from '../http/recall-client.ts';
import { startHttpServer } from '../http/server.ts';
import { runRecall } from './recall.ts';

function freshInstance() {
  const userData = mkdtempSync(join(tmpdir(), 'robin-cli-recall-'));
  mkdirSync(join(userData, 'state', 'db'), { recursive: true });
  mkdirSync(join(userData, 'config'), { recursive: true });
  const db = openDb(join(userData, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return { userData, db };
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

test('cli recall: routes via daemon POST /recall by default and skips opening local DB', async () => {
  const { userData: daemonUd, db: daemonDb } = freshInstance();
  const emptyUserData = mkdtempSync(join(tmpdir(), 'robin-cli-recall-empty-'));
  believe(daemonDb, null, {
    topic: 'knitting.yarn.weight',
    claim: 'Fingering weight merino knits cleanly on 3.25mm needles',
    confidence: 0.9,
  });

  const h = await startHttpServer({
    db: daemonDb,
    llm: null,
    userData: daemonUd,
    port: 0,
    isHealthy: () => true,
  });
  const out: string[] = [];
  const err: string[] = [];
  try {
    await runRecall(['--debug', '--curated', '--limit=5', '--mode=lex', 'merino'], {
      port: h.port,
      userData: emptyUserData,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    const joined = out.join('\n');
    assert.match(joined, /\[lex belief\.update\]/);
    assert.match(joined, /conf=0\.9/);
    assert.match(joined, /age=[0-9.eE+-]+d/);
    assert.match(joined, /3\.25mm needles/);
    assert.equal(err.length, 0);
    assert.equal(
      existsSync(join(emptyUserData, 'state', 'db', 'robin.sqlite')),
      false,
      'daemon fast path must not create or open local SQLite DB',
    );
  } finally {
    await h.close();
    closeDb(daemonDb);
    rmSync(daemonUd, { recursive: true, force: true });
    rmSync(emptyUserData, { recursive: true, force: true });
  }
});

test('cli recall: --direct skips daemon and queries local DB directly', async () => {
  const { userData: daemonUd, db: daemonDb } = freshInstance();
  const { userData: localUd, db: localDb } = freshInstance();
  ingest(daemonDb, null, {
    kind: 'knowledge.doc',
    source: 'ingest-docs',
    content: 'Daemon-only sourdough baguette formula',
  });
  ingest(localDb, null, {
    kind: 'knowledge.doc',
    source: 'ingest-docs',
    content: 'Direct-DB sourdough ciabatta formula',
  });
  closeDb(localDb);

  const h = await startHttpServer({
    db: daemonDb,
    llm: null,
    userData: daemonUd,
    port: 0,
    isHealthy: () => true,
  });
  let daemonCalled = 0;
  const out: string[] = [];
  try {
    await runRecall(['--direct', '--mode=lex', 'sourdough'], {
      port: h.port,
      userData: localUd,
      tryDaemon: async () => {
        daemonCalled++;
        return null;
      },
      stdout: (line) => out.push(line),
      stderr: () => {},
    });
    assert.equal(daemonCalled, 0);
    const joined = out.join('\n');
    assert.match(joined, /ciabatta formula/);
    assert.doesNotMatch(joined, /baguette formula/);
  } finally {
    await h.close();
    closeDb(daemonDb);
    rmSync(daemonUd, { recursive: true, force: true });
    rmSync(localUd, { recursive: true, force: true });
  }
});

test('cli recall: --gemini passes space:gemini and custom flags to tryDaemonRecall', async () => {
  const emptyUd = mkdtempSync(join(tmpdir(), 'robin-cli-recall-gemini-'));
  const seen: DaemonRecallRequest[] = [];
  const out: string[] = [];
  try {
    await runRecall(['--gemini', '--curated', '--limit=3', '--mode=hybrid', 'gravel', 'tires'], {
      userData: emptyUd,
      tryDaemon: async (req) => {
        seen.push(req);
        return {
          hits: [
            {
              eventId: 1,
              contentId: 1,
              body: 'Run 42mm slicks on hardpack',
              score: 0.9,
              source: 'vec',
              kind: 'knowledge.doc',
            },
          ],
          space: 'gemini',
          latencyMs: 5,
        };
      },
      stdout: (line) => out.push(line),
      stderr: () => {},
    });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], {
      query: 'gravel tires',
      limit: 3,
      mode: 'hybrid',
      curated: true,
      space: 'gemini',
    });
    assert.match(out.join('\n'), /42mm slicks/);
  } finally {
    rmSync(emptyUd, { recursive: true, force: true });
  }
});

test('cli recall: falls back to direct-DB recall() when daemon is unreachable', async () => {
  const { userData, db } = freshInstance();
  ingest(db, null, {
    kind: 'knowledge.doc',
    source: 'ingest-docs',
    content: 'Pour-over coffee blooms at 93C for 45 seconds',
  });
  closeDb(db);

  const unusedPort = await getUnusedPort();
  const out: string[] = [];
  try {
    await runRecall(['--mode=lex', 'blooms'], {
      port: unusedPort,
      userData,
      stdout: (line) => out.push(line),
      stderr: () => {},
    });
    assert.match(out.join('\n'), /93C for 45 seconds/);
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
});

test('cli index.ts: dynamically imports Daemon and heavy command modules; end-to-end recall hits daemon', async () => {
  const cliIndexSrc = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
  const staticImportBlock = cliIndexSrc.slice(0, cliIndexSrc.indexOf('function extractFlag'));
  for (const heavy of [
    'kernel/runtime/daemon.ts',
    'lib/agy-plugin/install.ts',
    './client-install.ts',
    './doctor.ts',
    './power.ts',
  ]) {
    assert.equal(
      staticImportBlock.includes(heavy),
      false,
      `cli/index.ts must lazily import ${heavy}`,
    );
  }

  const { userData: daemonUd, db: daemonDb } = freshInstance();
  const emptyUd = mkdtempSync(join(tmpdir(), 'robin-cli-spawn-empty-'));
  ingest(daemonDb, null, {
    kind: 'knowledge.doc',
    source: 'ingest-docs',
    content: 'Cast iron Dutch oven bakes crusty sourdough at 245C',
  });
  const h = await startHttpServer({
    db: daemonDb,
    llm: null,
    userData: daemonUd,
    port: 0,
    isHealthy: () => true,
  });
  const repoRoot = join(import.meta.dirname, '..', '..', '..');
  const tsxBin = join(repoRoot, 'node_modules', '.bin', 'tsx');
  const cliEntry = join(import.meta.dirname, 'index.ts');
  try {
    const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(tsxBin, [cliEntry, 'recall', '--mode=lex', 'Dutch oven'], {
          env: {
            ...process.env,
            ROBIN_USER_DATA_DIR: emptyUd,
            ROBIN_HTTP_PORT: String(h.port),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr }));
      },
    );
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /crusty sourdough at 245C/);
    assert.equal(existsSync(join(emptyUd, 'state', 'db', 'robin.sqlite')), false);
  } finally {
    await h.close();
    closeDb(daemonDb);
    rmSync(daemonUd, { recursive: true, force: true });
    rmSync(emptyUd, { recursive: true, force: true });
  }
});
