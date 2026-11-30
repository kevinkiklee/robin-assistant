import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveCliOrigin, resolveOrigin } from './origin.ts';

test('resolveCliOrigin: env flag wins, both TTYs → local, anything else → agent', () => {
  const tty = { stdinIsTTY: true, stdoutIsTTY: true };
  assert.equal(resolveCliOrigin({ env: { ROBIN_AGENT_RUN: '1' }, ...tty }), 'agent');
  assert.equal(resolveCliOrigin({ env: {}, ...tty }), 'local');
  assert.equal(resolveCliOrigin({ env: {}, stdinIsTTY: true, stdoutIsTTY: false }), 'agent');
  assert.equal(resolveCliOrigin({ env: {}, stdinIsTTY: false, stdoutIsTTY: true }), 'agent');
  assert.equal(resolveCliOrigin({ env: {}, stdinIsTTY: undefined, stdoutIsTTY: true }), 'agent');
  assert.equal(resolveCliOrigin({ env: {}, stdinIsTTY: true, stdoutIsTTY: undefined }), 'agent');
});

test('resolveOrigin: explicit wins, env flag means agent, default local', () => {
  assert.equal(resolveOrigin('remote', { ROBIN_AGENT_RUN: '1' }), 'remote');
  assert.equal(resolveOrigin('local', { ROBIN_AGENT_RUN: '1' }), 'local');
  assert.equal(resolveOrigin(undefined, { ROBIN_AGENT_RUN: '1' }), 'agent');
  assert.equal(resolveOrigin(undefined, {}), 'local');
  assert.equal(resolveOrigin(undefined, { ROBIN_AGENT_RUN: '0' }), 'local');
});
