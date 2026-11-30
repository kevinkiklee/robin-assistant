import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RunAgentDeps, RunAgentInput, RunAgentResult } from '../../../agent/run-agent.ts';
import type { RobinDb } from '../../../brain/memory/db.ts';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import { runAgentAction } from './agent-action.ts';

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-agent-action-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

/** A user-data dir with a policies.yaml so loadPolicies yields the default cap. */
function tmpUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'robin-agent-action-ud-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(
    join(dir, 'config', 'policies.yaml'),
    'agent:\n  caps:\n    agentic_on_demand_daily_usd: 50\n',
  );
  return dir;
}

const okResult: RunAgentResult = {
  status: 'success',
  summary: 'sent the email',
  compactions: 0,
  turns: 4,
  usage: { inputTokens: 50, outputTokens: 10 },
  costUsd: 0.08,
  backend: 'claude',
};

/**
 * Fake MCP-server resolver injected so tests never resolve the real CLI binary
 * (no `pnpm build` needed). Mirrors the real shape: returns the robin-extension
 * config when the handler allows an `mcp__robin-extension__*` tool, else {}.
 */
const fakeMcpServers: typeof import('../../../agent/mcp-servers.ts')['mcpServersForRun'] = (
  allowedTools,
) => {
  const out: Record<string, { type: 'stdio'; command: string; args: string[] }> = {};
  if (allowedTools.some((t) => t.startsWith('mcp__robin__'))) {
    out.robin = { type: 'stdio', command: '/r', args: ['mcp', 'core'] };
  }
  if (allowedTools.some((t) => t.startsWith('mcp__robin-extension__'))) {
    out['robin-extension'] = { type: 'stdio', command: '/r', args: ['mcp', 'extension'] };
  }
  return out;
};

test('agent action: rejects an unknown handler', async () => {
  const db = freshDb();
  const out = await runAgentAction(
    { handler: 'Z', goal: 'x' },
    { db, userDataDir: tmpUserData(), runAgent: async () => okResult },
  );
  assert.ok('error' in out);
  assert.match(out.error, /unknown handler/);
  closeDb(db);
});

test('agent action: rejects an autonomous handler (K)', async () => {
  const db = freshDb();
  let called = false;
  const out = await runAgentAction(
    { handler: 'K', goal: 'remediate' },
    {
      db,
      userDataDir: tmpUserData(),
      runAgent: async () => {
        called = true;
        return okResult;
      },
    },
  );
  assert.ok('error' in out);
  assert.match(out.error, /autonomous/);
  assert.equal(called, false);
  closeDb(db);
});

test('agent action: handler I requires confirm:true', async () => {
  const db = freshDb();
  let called = false;
  const out = await runAgentAction(
    { handler: 'I', goal: 'book dinner' },
    {
      db,
      userDataDir: tmpUserData(),
      repoRoot: '/repo',
      runAgent: async () => {
        called = true;
        return okResult;
      },
    },
  );
  assert.ok('error' in out);
  assert.match(out.error, /confirm: true/);
  assert.equal(called, false, 'must not run an unconfirmed life action');
  closeDb(db);
});

test('agent action: handler I runs with confirm:true', async () => {
  const db = freshDb();
  let seenInput: RunAgentInput | undefined;
  const out = await runAgentAction(
    { handler: 'I', goal: 'book dinner', confirm: true },
    {
      db,
      userDataDir: tmpUserData(),
      repoRoot: '/repo',
      mcpServers: fakeMcpServers,
      runAgent: async (input) => {
        seenInput = input;
        return okResult;
      },
    },
  );
  assert.ok(!('error' in out));
  assert.equal(out.status, 'success');
  assert.equal(out.summary, 'sent the email');
  assert.equal(seenInput?.surface, 'agentic-on-demand');
  closeDb(db);
});

test('agent action: on-demand handler C runs through runAgent', async () => {
  const db = freshDb();
  let seenInput: RunAgentInput | undefined;
  let seenDeps: RunAgentDeps | undefined;
  const out = await runAgentAction(
    { handler: 'c', goal: 'triage inbox' },
    {
      db,
      userDataDir: tmpUserData(),
      repoRoot: '/repo',
      mcpServers: fakeMcpServers,
      runAgent: async (input, deps) => {
        seenInput = input;
        seenDeps = deps;
        return okResult;
      },
    },
  );
  assert.ok(!('error' in out));
  assert.equal(out.turns, 4);
  assert.equal(out.costUsd, 0.08);
  assert.equal(seenInput?.surface, 'agentic-on-demand');
  assert.equal(seenInput?.mcpServers, undefined, 'MCP servers are resolved lazily by the backend');
  assert.equal(seenDeps?.mcpServersForRun, fakeMcpServers);
  // C's allowlist is all mcp__robin-extension__* tools → resolver wires that server on demand.
  assert.deepEqual(
    Object.keys(
      seenDeps?.mcpServersForRun?.(seenInput?.allowedTools ?? [], {
        repoRoot: '/repo',
        userDataDir: '/ud',
      }) ?? {},
    ),
    ['robin-extension'],
  );
  closeDb(db);
});

test('agent action: forwards label, backend, model, policies, paths, lazy mcpServersForRun, and returns backend', async () => {
  const db = freshDb();
  const ud = tmpUserData();
  let mcpCalls = 0;
  let seenInput: RunAgentInput | undefined;
  let seenDeps: RunAgentDeps | undefined;
  const trackingMcp: typeof fakeMcpServers = (...args) => {
    mcpCalls++;
    return fakeMcpServers(...args);
  };
  const out = await runAgentAction(
    { handler: 'c', goal: 'triage inbox', backend: 'agy', model: 'gemini-4-argon-high' },
    {
      db,
      userDataDir: ud,
      repoRoot: '/repo',
      mcpServers: trackingMcp,
      runAgent: async (input, deps) => {
        seenInput = input;
        seenDeps = deps;
        return { ...okResult, backend: 'agy' };
      },
    },
  );
  assert.ok(!('error' in out));
  assert.equal(out.backend, 'agy');
  assert.equal(mcpCalls, 0, 'mcpServersForRun must not be called eagerly before runAgent');
  assert.equal(seenInput?.label, 'C');
  assert.equal(seenInput?.backend, 'agy');
  assert.equal(seenInput?.model, 'gemini-4-argon-high');
  assert.equal(seenInput?.mcpServers, undefined);
  assert.equal(seenDeps?.userDataDir, ud);
  assert.equal(seenDeps?.repoRoot, '/repo');
  assert.equal(seenDeps?.policies?.agent.caps.agentic_on_demand_daily_usd, 50);
  assert.equal(seenDeps?.mcpServersForRun, trackingMcp);
  closeDb(db);
});

test('agent action: rejects unknown backend with error without calling runAgent', async () => {
  const db = freshDb();
  let called = false;
  const out = await runAgentAction(
    {
      handler: 'C',
      goal: 'triage inbox',
      backend: 'bogus' as unknown as 'claude',
    },
    {
      db,
      userDataDir: tmpUserData(),
      repoRoot: '/repo',
      mcpServers: fakeMcpServers,
      runAgent: async () => {
        called = true;
        return okResult;
      },
    },
  );
  assert.ok('error' in out);
  assert.match(out.error, /backend/i);
  assert.equal(called, false);
  closeDb(db);
});
