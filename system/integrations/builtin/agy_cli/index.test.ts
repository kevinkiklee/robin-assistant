import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TRANSCRIPT_MAX_BYTES } from '../../../brain/cognition/capture.ts';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import { upsertAgySession } from '../../../lib/agy-session-registry.ts';
import type { IntegrationContext } from '../../_runtime/types.ts';
import { integration } from './index.ts';
import { agyBrainRoot } from './parse.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-agy-cap-'));
  const dbPath = join(dir, 'test.sqlite');
  const db = openDb(dbPath);
  applyMigrations(db, allMigrations);
  return { db, dir, dbPath };
}

function fakeCtx(opts: {
  db: ReturnType<typeof freshDb>['db'];
  now?: Date;
  state?: Map<string, string>;
}): IntegrationContext {
  const state = opts.state ?? new Map();
  return {
    db: opts.db,
    llm: null,
    state: {
      get: (k) => state.get(k) ?? null,
      set: (k, v) => state.set(k, v),
      delete: (k) => state.delete(k),
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    fetch: globalThis.fetch,
    now: () => opts.now ?? new Date(),
    ingest: async () => ({ eventId: 0, contentId: undefined, embedded: false }),
    checkOutbound: () => ({ ok: true }),
  };
}

function writeAgyTranscript(
  path: string,
  userPrompt: string,
  assistantReply: string,
  mtime: Date,
): void {
  const lines = [
    JSON.stringify({
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `<USER_REQUEST>${userPrompt}</USER_REQUEST><ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>`,
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: assistantReply,
    }),
  ];
  writeFileSync(path, `${lines.join('\n')}\n`);
  utimesSync(path, mtime, mtime);
}

describe('agy_cli integration', () => {
  let tmpRoot: string;
  let db: ReturnType<typeof freshDb>['db'];
  let dbDir: string;
  let origHome: string | undefined;
  let origAllowedCwds: string | undefined;
  let origUserData: string | undefined;
  let allowedCwd: string;

  beforeEach(() => {
    const fresh = freshDb();
    db = fresh.db;
    dbDir = fresh.dir;
    tmpRoot = mkdtempSync(join(tmpdir(), 'robin-agy-home-'));
    allowedCwd = join(tmpRoot, 'allowed-workspace');
    mkdirSync(allowedCwd, { recursive: true });

    origHome = process.env.HOME;
    origAllowedCwds = process.env.ROBIN_ALLOWED_CWDS;
    origUserData = process.env.ROBIN_USER_DATA_DIR;

    process.env.HOME = tmpRoot;
    process.env.ROBIN_ALLOWED_CWDS = allowedCwd;
    process.env.ROBIN_USER_DATA_DIR = join(tmpRoot, 'robin', 'user-data');
  });

  afterEach(() => {
    closeDb(db);
    rmSync(dbDir, { recursive: true, force: true });
    rmSync(tmpRoot, { recursive: true, force: true });
    if (origHome !== undefined) process.env.HOME = origHome;
    else delete process.env.HOME;
    if (origAllowedCwds !== undefined) process.env.ROBIN_ALLOWED_CWDS = origAllowedCwds;
    else delete process.env.ROBIN_ALLOWED_CWDS;
    if (origUserData !== undefined) process.env.ROBIN_USER_DATA_DIR = origUserData;
    else delete process.env.ROBIN_USER_DATA_DIR;
  });

  it('returns ok with ingested=0 when brain/ is absent or zero sessions are registered', async () => {
    const healthAbsent = await integration.health!(fakeCtx({ db }));
    assert.equal(healthAbsent.ok, true);

    const tickAbsent = await integration.tick!(fakeCtx({ db }));
    assert.equal(tickAbsent.status, 'ok');
    assert.equal(tickAbsent.ingested, 0);

    mkdirSync(agyBrainRoot(tmpRoot), { recursive: true });
    const tickEmpty = await integration.tick!(fakeCtx({ db }));
    assert.equal(tickEmpty.status, 'ok');
    assert.equal(tickEmpty.ingested, 0);
  });

  it('default-deny: never reads or captures an unregistered directory in brain/', async () => {
    const unregisteredDir = join(agyBrainRoot(tmpRoot), 'unregistered-uuid');
    mkdirSync(unregisteredDir, { recursive: true });
    const transcriptPath = join(unregisteredDir, 'transcript.jsonl');
    const old = new Date(Date.now() - 15 * 60_000);
    writeAgyTranscript(
      transcriptPath,
      'This unregistered conversation should never be read by Robin',
      'Substantive assistant response that must not be captured',
      old,
    );

    const result = await integration.tick!(fakeCtx({ db }));
    assert.equal(result.status, 'ok');
    assert.equal(result.ingested, 0);
    const events = db
      .prepare(`SELECT COUNT(*) AS c FROM events WHERE kind = 'session.captured'`)
      .get() as { c: number };
    assert.equal(events.c, 0);
  });

  it('captures a settled registered conversation once and skips on second tick when unchanged', async () => {
    const convId = 'conv-settled-1';
    const convDir = join(agyBrainRoot(tmpRoot), convId);
    mkdirSync(convDir, { recursive: true });
    const transcriptPath = join(convDir, 'transcript.jsonl');
    const fifteenMinAgo = new Date(Date.now() - 15 * 60_000);
    writeAgyTranscript(
      transcriptPath,
      'What espresso roast profile pairs best with oat milk?',
      'A medium-dark roast balances sweetness nicely with oat milk.',
      fifteenMinAgo,
    );

    upsertAgySession(db, {
      conversationId: convId,
      cwd: allowedCwd,
      transcriptPath,
    });

    const state = new Map<string, string>();
    const first = await integration.tick!(fakeCtx({ db, state }));
    assert.equal(first.status, 'ok');
    assert.equal(first.ingested, 1);
    assert.ok(state.has(`session:${convId}`), 'mtime cursor must be recorded');

    const rows = db
      .prepare(`SELECT payload FROM events WHERE kind = 'session.captured'`)
      .all() as Array<{ payload: string }>;
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0].payload).sessionId, `agy:${convId}`);

    const second = await integration.tick!(fakeCtx({ db, state }));
    assert.equal(second.status, 'ok');
    assert.equal(second.ingested, 0);
  });

  it('handles disallowed cwd, out-of-root symlink, oversized, active, historical, and incognito cleanly', async () => {
    const brain = agyBrainRoot(tmpRoot);
    mkdirSync(brain, { recursive: true });
    const fifteenMinAgo = new Date(Date.now() - 15 * 60_000);
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3_600_000);

    // 1. Disallowed cwd
    const badCwdDir = join(brain, 'conv-bad-cwd');
    mkdirSync(badCwdDir, { recursive: true });
    const badCwdPath = join(badCwdDir, 'transcript.jsonl');
    writeAgyTranscript(
      badCwdPath,
      'Substantive question from an unrelated folder outside Robin',
      'Substantive reply that must be skipped by cwd check',
      fifteenMinAgo,
    );
    upsertAgySession(db, {
      conversationId: 'conv-bad-cwd',
      cwd: join(tmpRoot, 'other-repo'),
      transcriptPath: badCwdPath,
    });

    // 1b. Registered session with missing cwd (undefined) must fail closed and be skipped
    const missingCwdDir = join(brain, 'conv-missing-cwd');
    mkdirSync(missingCwdDir, { recursive: true });
    const missingCwdPath = join(missingCwdDir, 'transcript.jsonl');
    writeAgyTranscript(
      missingCwdPath,
      'Substantive question from a session missing cwd metadata',
      'Substantive reply that must never be captured when cwd is absent',
      fifteenMinAgo,
    );
    upsertAgySession(db, {
      conversationId: 'conv-missing-cwd',
      transcriptPath: missingCwdPath,
    });

    // 2. Symlinked out-of-root transcriptPath
    const outsideFile = join(tmpRoot, 'secret-outside.jsonl');
    writeAgyTranscript(
      outsideFile,
      'Substantive question from outside brain root',
      'Substantive reply from outside brain root',
      fifteenMinAgo,
    );
    const symDir = join(brain, 'conv-symlink');
    mkdirSync(symDir, { recursive: true });
    const symPath = join(symDir, 'transcript.jsonl');
    symlinkSync(outsideFile, symPath);
    upsertAgySession(db, {
      conversationId: 'conv-symlink',
      cwd: allowedCwd,
      transcriptPath: symPath,
    });

    // 3. Oversized (> 10 MB)
    const bigDir = join(brain, 'conv-big');
    mkdirSync(bigDir, { recursive: true });
    const bigPath = join(bigDir, 'transcript.jsonl');
    writeFileSync(bigPath, '');
    truncateSync(bigPath, TRANSCRIPT_MAX_BYTES + 1);
    utimesSync(bigPath, fifteenMinAgo, fifteenMinAgo);
    upsertAgySession(db, {
      conversationId: 'conv-big',
      cwd: allowedCwd,
      transcriptPath: bigPath,
    });

    // 4. Active (< 10 min idle)
    const activeDir = join(brain, 'conv-active');
    mkdirSync(activeDir, { recursive: true });
    const activePath = join(activeDir, 'transcript.jsonl');
    writeAgyTranscript(
      activePath,
      'Substantive active question still being typed',
      'Substantive active reply still streaming',
      new Date(),
    );
    upsertAgySession(db, {
      conversationId: 'conv-active',
      cwd: allowedCwd,
      transcriptPath: activePath,
    });

    // 5. Historical (> 48 h with no cursor)
    const histDir = join(brain, 'conv-historical');
    mkdirSync(histDir, { recursive: true });
    const histPath = join(histDir, 'transcript.jsonl');
    writeAgyTranscript(
      histPath,
      'Substantive historical question from three days ago',
      'Substantive historical reply from three days ago',
      threeDaysAgo,
    );
    upsertAgySession(db, {
      conversationId: 'conv-historical',
      cwd: allowedCwd,
      transcriptPath: histPath,
    });

    const state = new Map<string, string>();
    const res = await integration.tick!(fakeCtx({ db, state }));
    assert.equal(res.status, 'ok');
    assert.equal(res.ingested, 0);
    assert.equal(state.has('session:conv-big'), true, 'oversized advances cursor');
    assert.equal(state.has('session:conv-historical'), true, 'historical baselines cursor');
    assert.equal(state.has('session:conv-active'), false, 'active does not advance cursor');

    // 6. Incognito consumes settled session and never captures it after incognito ends
    const userData = join(tmpRoot, 'robin', 'user-data');
    mkdirSync(join(userData, 'config'), { recursive: true });
    const policiesPath = join(userData, 'config', 'policies.yaml');
    process.env.ROBIN_USER_DATA_DIR = userData;

    const privDir = join(brain, 'conv-incognito');
    mkdirSync(privDir, { recursive: true });
    const privPath = join(privDir, 'transcript.jsonl');
    writeAgyTranscript(
      privPath,
      'Substantive private question while incognito is active',
      'Substantive private reply while incognito is active',
      fifteenMinAgo,
    );
    upsertAgySession(db, {
      conversationId: 'conv-incognito',
      cwd: allowedCwd,
      transcriptPath: privPath,
    });

    writeFileSync(policiesPath, 'capture:\n  enabled: false\n');
    const during = await integration.tick!(fakeCtx({ db, state }));
    assert.equal(during.ingested, 0);
    assert.equal(state.has('session:conv-incognito'), true, 'incognito consumes cursor');

    writeFileSync(policiesPath, 'capture:\n  enabled: true\n');
    const after = await integration.tick!(fakeCtx({ db, state }));
    assert.equal(after.ingested, 0, 'incognito session is not captured after incognito ends');
  });

  it('enforces MAX_CAPTURES_PER_TICK = 20 without advancing cursors of deferred sessions', async () => {
    const brain = agyBrainRoot(tmpRoot);
    mkdirSync(brain, { recursive: true });
    const fifteenMinAgo = new Date(Date.now() - 15 * 60_000);
    const total = 25;

    for (let i = 0; i < total; i++) {
      const convId = `conv-cap-${String(i).padStart(2, '0')}`;
      const convDir = join(brain, convId);
      mkdirSync(convDir, { recursive: true });
      const transcriptPath = join(convDir, 'transcript.jsonl');
      writeAgyTranscript(
        transcriptPath,
        `Substantive question number ${i} about espresso extraction`,
        `Substantive answer number ${i} about espresso extraction`,
        fifteenMinAgo,
      );
      upsertAgySession(db, {
        conversationId: convId,
        cwd: allowedCwd,
        transcriptPath,
      });
    }

    const state = new Map<string, string>();
    const first = await integration.tick!(fakeCtx({ db, state }));
    assert.equal(first.status, 'ok');
    assert.equal(first.ingested, 20);

    let cursored = 0;
    for (let i = 0; i < total; i++) {
      if (state.has(`session:conv-cap-${String(i).padStart(2, '0')}`)) cursored++;
    }
    assert.equal(cursored, 20, 'only captured sessions get a cursor; deferred ones are untouched');

    const second = await integration.tick!(fakeCtx({ db, state }));
    assert.equal(second.status, 'ok');
    assert.equal(second.ingested, 5, 'deferred remainder drains on next tick');
  });
});
