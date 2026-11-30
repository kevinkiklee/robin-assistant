import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import type { WriteOrigin } from '../../../brain/memory/origin.ts';
import { actions as gmailActions } from '../../../integrations/builtin/gmail/index.ts';
import { actions as gcalActions } from '../../../integrations/builtin/google_calendar/index.ts';
import {
  buildExtensionServer,
  isWriteAction,
  makeIntegrationTool,
  resolveExtensionDeps,
  WRITE_ACTIONS,
} from './server.ts';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-mcp-ext-origin-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

type Res = { content: Array<{ text: string }> };

function withEnv(value: string | undefined, fn: () => void) {
  const prev = process.env.ROBIN_AGENT_RUN;
  if (value === undefined) delete process.env.ROBIN_AGENT_RUN;
  else process.env.ROBIN_AGENT_RUN = value;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env.ROBIN_AGENT_RUN;
    else process.env.ROBIN_AGENT_RUN = prev;
  }
}

const OPERATOR_ENV: NodeJS.ProcessEnv = { ROBIN_OPERATOR_SESSION: '1' };

async function callFake(origin: WriteOrigin, action: string, integration = 'gmail') {
  return callFakeWith(origin, integration, action, OPERATOR_ENV);
}

async function callFakeWith(
  origin: WriteOrigin,
  integration: string,
  action: string,
  env: NodeJS.ProcessEnv = OPERATOR_ENV,
) {
  const db = freshDb();
  const calls: Array<{ origin?: WriteOrigin }> = [];
  const handler = async (_p: Record<string, unknown>, ctx: { origin?: WriteOrigin }) => {
    calls.push({ origin: ctx.origin });
    return { ok: true };
  };
  const server = new McpServer({ name: 'fake', version: '0.0.0' });
  makeIntegrationTool(
    server,
    { db, llm: null, origin, env },
    integration,
    { [action]: handler, search: handler } as never,
    [...new Set(['search', action])],
    'fake',
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'robin-test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const res = (await client.callTool({ name: integration, arguments: { action } })) as Res;
  await client.close();
  closeDb(db);
  return { text: res.content[0].text, calls };
}

test('WRITE_ACTIONS lists the planned operator-only writes', () => {
  assert.deepEqual(WRITE_ACTIONS.gmail, ['create_draft', 'request_send', 'undo']);
  assert.deepEqual(WRITE_ACTIONS.google_calendar, ['create_event', 'undo']);
});

test('agent and remote servers refuse every WRITE_ACTIONS entry; handler never called', async () => {
  for (const [integration, names] of Object.entries(WRITE_ACTIONS)) {
    for (const action of names) {
      for (const origin of ['agent', 'remote'] as const) {
        const r = await callFakeWith(origin, integration, action);
        assert.match(r.text, /operator-only action/, `${integration}.${action} from ${origin}`);
        assert.equal(r.calls.length, 0, `${integration}.${action} from ${origin}`);
      }
    }
  }
});

test('WRITE_ACTIONS and its arrays are frozen', () => {
  assert.ok(Object.isFrozen(WRITE_ACTIONS));
  for (const names of Object.values(WRITE_ACTIONS)) assert.ok(Object.isFrozen(names));
});

test('isWriteAction is safe for names that collide with Object.prototype keys', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(isWriteAction(name, 'search'), false, name);
    assert.equal(isWriteAction(name, 'create_draft'), false, name);
  }
  assert.equal(isWriteAction('gmail', 'create_draft'), true);
  assert.equal(isWriteAction('gmail', 'search'), false);
});

test('resolveExtensionDeps: ROBIN_AGENT_RUN=1 and no option gives agent', () => {
  const db = freshDb();
  withEnv('1', () => assert.equal(resolveExtensionDeps({ db, llm: null }).origin, 'agent'));
  closeDb(db);
});

test('resolveExtensionDeps: no flag and no option gives local', () => {
  const db = freshDb();
  withEnv(undefined, () => assert.equal(resolveExtensionDeps({ db, llm: null }).origin, 'local'));
  closeDb(db);
});

test('resolveExtensionDeps: explicit option wins over the env', () => {
  const db = freshDb();
  withEnv('1', () =>
    assert.equal(resolveExtensionDeps({ db, llm: null, origin: 'local' }).origin, 'local'),
  );
  withEnv(undefined, () =>
    assert.equal(resolveExtensionDeps({ db, llm: null, origin: 'remote' }).origin, 'remote'),
  );
  closeDb(db);
});

test('local-origin server calls the write action; ctx carries the origin', async () => {
  const r = await callFake('local', 'create_draft');
  assert.doesNotMatch(r.text, /operator-only/);
  assert.deepEqual(r.calls, [{ origin: 'local' }]);
});

test('local origin without the operator marker: every write action refused, handler never called', async () => {
  for (const [integration, names] of Object.entries(WRITE_ACTIONS)) {
    for (const action of names) {
      for (const env of [{}, { ROBIN_OPERATOR_SESSION: '1', ROBIN_AGENT_RUN: '1' }]) {
        const r = await callFakeWith('local', integration, action, env);
        assert.match(r.text, /operator-only action/, `${integration}.${action}`);
        assert.equal(r.calls.length, 0, `${integration}.${action}`);
      }
    }
  }
});

test('the operator flag is decided once: a later env change cannot flip it', async () => {
  const db = freshDb();
  const env: NodeJS.ProcessEnv = {};
  const server = buildExtensionServer({ db, llm: null, origin: 'local', env });
  env.ROBIN_OPERATOR_SESSION = '1'; // as if loadEnvFile filled it in after startup
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'robin-test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const res = (await client.callTool({
    name: 'gmail',
    arguments: { action: 'create_draft', params: {} },
  })) as Res;
  await client.close();
  closeDb(db);
  assert.match(res.content[0].text, /operator-only action/);
});

test('resolveExtensionDeps freezes the operator flag from the given env', () => {
  const db = freshDb();
  const env: NodeJS.ProcessEnv = { ROBIN_OPERATOR_SESSION: '1' };
  const deps = resolveExtensionDeps({ db, llm: null, env });
  delete env.ROBIN_OPERATOR_SESSION;
  assert.equal(deps.operator, true);
  closeDb(db);
});

test('read action works without the operator marker', async () => {
  const r = await callFakeWith('local', 'gmail', 'search', {});
  assert.doesNotMatch(r.text, /operator-only/);
  assert.equal(r.calls.length, 1);
});

test('read action works from agent and local', async () => {
  for (const o of ['agent', 'local'] as const) {
    const r = await callFake(o, 'search');
    assert.doesNotMatch(r.text, /operator-only/);
    assert.deepEqual(r.calls, [{ origin: o }]);
  }
});

test('buildExtensionServer builds with an explicit origin or ROBIN_AGENT_RUN=1', () => {
  const prev = process.env.ROBIN_AGENT_RUN;
  process.env.ROBIN_AGENT_RUN = '1';
  try {
    const db = freshDb();
    assert.ok(buildExtensionServer({ db, llm: null }));
    assert.ok(buildExtensionServer({ db, llm: null, origin: 'local' }));
    closeDb(db);
  } finally {
    if (prev === undefined) delete process.env.ROBIN_AGENT_RUN;
    else process.env.ROBIN_AGENT_RUN = prev;
  }
});

test('gmail create_draft end to end: agent origin refused before the handler, local origin reaches it', async () => {
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('network is stubbed');
  }) as typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), 'robin-mcp-ext-e2e-'));
  const prevDir = process.env.ROBIN_USER_DATA_DIR;
  process.env.ROBIN_USER_DATA_DIR = dir;
  const params = { to: ['rider@example.com'], subject: 'Ride', body: 'Saturday at 8' };
  try {
    const run = async (origin: WriteOrigin, env: NodeJS.ProcessEnv = OPERATOR_ENV) => {
      const db = freshDb();
      const server = buildExtensionServer({ db, llm: null, origin, env });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'robin-test', version: '0.0.0' });
      await Promise.all([server.connect(st), client.connect(ct)]);
      const res = (await client.callTool({
        name: 'gmail',
        arguments: { action: 'create_draft', params },
      })) as Res;
      await client.close();
      const rows = (db.prepare('SELECT COUNT(*) AS n FROM action_ledger').get() as { n: number }).n;
      closeDb(db);
      return { text: res.content[0].text, rows };
    };
    const agent = await run('agent');
    assert.match(agent.text, /operator-only action/);
    assert.equal(agent.rows, 0);
    // Local origin passes the MCP gate and reaches the real handler, which stops at the
    // disabled-by-default actions policy. Nothing touches the network or the ledger.
    const unmarked = await run('local', {});
    assert.match(unmarked.text, /operator-only action/);
    assert.equal(unmarked.rows, 0);
    const local = await run('local');
    assert.doesNotMatch(local.text, /operator-only action/);
    assert.match(local.text, /disabled/);
    assert.equal(local.rows, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
    if (prevDir === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = prevDir;
  }
});

test('closed world: every gmail and google_calendar action that is not a known read is a WRITE_ACTIONS entry', () => {
  // The reads are the actions that existed before the action ledger. A new
  // action added without the gate is not in this list, so it fails here until it is gated.
  const READS: Record<string, readonly string[]> = {
    gmail: ['search', 'get_thread', 'preview'],
    google_calendar: ['list_events', 'get_event'],
  };
  const exported: Record<string, object> = {
    gmail: gmailActions,
    google_calendar: gcalActions,
  };
  for (const [integration, acts] of Object.entries(exported)) {
    const names = Object.keys(acts);
    for (const read of READS[integration])
      assert.ok(names.includes(read), `${integration}.${read}`);
    const writes = names.filter((n) => !READS[integration].includes(n)).sort();
    assert.deepEqual(writes, [...WRITE_ACTIONS[integration]].sort(), integration);
    for (const w of writes)
      assert.equal(isWriteAction(integration, w), true, `${integration}.${w}`);
    for (const r of READS[integration]) {
      assert.equal(isWriteAction(integration, r), false, `${integration}.${r}`);
    }
  }
});
