import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { actionsPolicy, isOperatorSession, OperatorOnlyError, requireOperator } from './guard.ts';

test('requireOperator throws for undefined, agent and remote', () => {
  assert.throws(() => requireOperator({}), OperatorOnlyError);
  assert.throws(() => requireOperator({ origin: undefined }), OperatorOnlyError);
  assert.throws(() => requireOperator({ origin: 'agent' }), OperatorOnlyError);
  assert.throws(() => requireOperator({ origin: 'remote' }), OperatorOnlyError);
});

test('requireOperator passes for local', () => {
  assert.doesNotThrow(() => requireOperator({ origin: 'local' }));
});

test('actionsPolicy returns the override when given', () => {
  const o = { enabled: true, approvalTtlHours: 2, notifyOnApproval: false };
  assert.deepEqual(actionsPolicy(o), o);
});

test('actionsPolicy fails closed when the policies file is unreadable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(join(dir, 'config', 'policies.yaml'), 'actions: [not, a, map');
  const prev = process.env.ROBIN_USER_DATA_DIR;
  process.env.ROBIN_USER_DATA_DIR = dir;
  try {
    assert.deepEqual(actionsPolicy(), {
      enabled: false,
      approvalTtlHours: 24,
      notifyOnApproval: true,
    });
  } finally {
    if (prev === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = prev;
  }
});

function policyWith(yaml: string | null) {
  const dir = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  if (yaml !== null) {
    mkdirSync(join(dir, 'config'), { recursive: true });
    writeFileSync(join(dir, 'config', 'policies.yaml'), yaml);
  }
  const prev = process.env.ROBIN_USER_DATA_DIR;
  process.env.ROBIN_USER_DATA_DIR = dir;
  try {
    return actionsPolicy();
  } finally {
    if (prev === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = prev;
  }
}

test('actionsPolicy fails closed on a schema-invalid file', () => {
  assert.deepEqual(policyWith('actions:\n  approvalTtlHours: -1\n'), {
    enabled: false,
    approvalTtlHours: 24,
    notifyOnApproval: true,
  });
});

test('actionsPolicy with no policies file returns the disabled schema defaults', () => {
  assert.deepEqual(policyWith(null), {
    enabled: false,
    approvalTtlHours: 24,
    notifyOnApproval: true,
  });
});

test('isOperatorSession: only the marker 1 without an agent-run flag', () => {
  assert.equal(isOperatorSession({}), false);
  assert.equal(isOperatorSession({ ROBIN_OPERATOR_SESSION: '1' }), true);
  assert.equal(isOperatorSession({ ROBIN_OPERATOR_SESSION: '1', ROBIN_AGENT_RUN: '1' }), false);
  assert.equal(isOperatorSession({ ROBIN_OPERATOR_SESSION: 'true' }), false);
  assert.equal(isOperatorSession({ ROBIN_OPERATOR_SESSION: '0' }), false);
});
