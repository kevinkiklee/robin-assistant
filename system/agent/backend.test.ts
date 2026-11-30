import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentBackendId, Policies } from '../kernel/config/schema.ts';
import { agentSchema } from '../kernel/config/schema.ts';
import {
  type AgentBackend,
  getAgentBackend,
  registerAgentBackend,
  resolveAgentRoute,
} from './backend.ts';
import { agyAgentBackend } from './backends/agy.ts';
import { claudeAgentBackend } from './backends/claude.ts';

function agentPolicies(raw: Partial<Policies['agent']> = {}): Pick<Policies, 'agent'> {
  return { agent: agentSchema.parse(raw) };
}

test('resolveAgentRoute: defaults to claude when policies are undefined', () => {
  assert.deepEqual(resolveAgentRoute(undefined, 'B'), { backend: 'claude' });
});

test('resolveAgentRoute: uses global backend and fallback_backend', () => {
  const policies = agentPolicies({ backend: 'agy', fallback_backend: 'claude' });
  assert.deepEqual(resolveAgentRoute(policies, 'B'), {
    backend: 'agy',
    fallbackBackend: 'claude',
  });
});

test('resolveAgentRoute: handler override wins over global backend/model/effort', () => {
  const policies = agentPolicies({
    backend: 'agy',
    fallback_backend: 'agy',
    handlers: {
      B: {
        backend: 'claude',
        fallback_backend: 'agy',
        model: 'claude-sonnet-5-5',
        effort: 'medium',
      },
    },
  });
  assert.deepEqual(resolveAgentRoute(policies, 'B'), {
    backend: 'claude',
    fallbackBackend: 'agy',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
  });
});

test('resolveAgentRoute: explicit call override wins over handler override', () => {
  const policies = agentPolicies({
    backend: 'claude',
    handlers: {
      B: {
        backend: 'claude',
        model: 'claude-sonnet-5-5',
        effort: 'medium',
      },
    },
  });
  assert.deepEqual(
    resolveAgentRoute(policies, 'B', {
      backend: 'agy',
      model: 'gemini-4-argon-high',
      effort: 'low',
    }),
    {
      backend: 'agy',
      model: 'gemini-4-argon-high',
      effort: 'low',
    },
  );
});

test('resolveAgentRoute: switching backend via call override drops handler model when no explicit model given', () => {
  const policies = agentPolicies({
    backend: 'claude',
    handlers: {
      B: {
        backend: 'claude',
        model: 'claude-sonnet-5-5',
        effort: 'medium',
      },
    },
  });
  assert.deepEqual(resolveAgentRoute(policies, 'B', { backend: 'agy' }), {
    backend: 'agy',
    effort: 'medium',
  });

  // Also when handler only set model (inheriting global backend) and call switches backend.
  const inheritedBackendPolicies = agentPolicies({
    backend: 'agy',
    handlers: {
      C: {
        model: 'gemini-4-argon-high',
      },
    },
  });
  assert.deepEqual(resolveAgentRoute(inheritedBackendPolicies, 'C', { backend: 'claude' }), {
    backend: 'claude',
  });
});

test('resolveAgentRoute: keeps handler model when call override specifies the same backend', () => {
  const policies = agentPolicies({
    backend: 'agy',
    handlers: {
      B: {
        backend: 'claude',
        model: 'claude-sonnet-5-5',
      },
    },
  });
  assert.deepEqual(resolveAgentRoute(policies, 'B', { backend: 'claude' }), {
    backend: 'claude',
    model: 'claude-sonnet-5-5',
  });
});

test('resolveAgentRoute: strips self-fallback (fallback_backend === backend)', () => {
  const globalSelf = agentPolicies({ backend: 'claude', fallback_backend: 'claude' });
  assert.deepEqual(resolveAgentRoute(globalSelf, 'B'), { backend: 'claude' });

  const handlerSelf = agentPolicies({
    backend: 'agy',
    fallback_backend: 'claude',
    handlers: { B: { backend: 'claude' } },
  });
  assert.deepEqual(resolveAgentRoute(handlerSelf, 'B'), { backend: 'claude' });

  const overrideSelf = agentPolicies({
    backend: 'agy',
    fallback_backend: 'claude',
  });
  assert.deepEqual(resolveAgentRoute(overrideSelf, 'B', { backend: 'claude' }), {
    backend: 'claude',
  });
});

test('getAgentBackend: returns pre-registered claude and agy backends and supports overrides', () => {
  const claude = getAgentBackend('claude');
  assert.equal(claude, claudeAgentBackend);
  assert.equal(claude.id, 'claude');
  assert.equal(claude.locality, 'cloud');

  const agy = getAgentBackend('agy');
  assert.equal(agy, agyAgentBackend);
  assert.equal(agy.id, 'agy');
  assert.equal(agy.locality, 'cloud');

  const fakeAgy: AgentBackend = {
    id: 'agy',
    locality: 'local',
    defaultModel: 'gemini-4-argon-high',
    async run() {
      throw new Error('not called');
    },
  };
  assert.equal(getAgentBackend('agy', { agy: fakeAgy }), fakeAgy);
  assert.throws(
    () => getAgentBackend('unknown' as AgentBackendId),
    /Unknown agent backend: unknown/,
  );
});

test('registerAgentBackend: registers and replaces backend by id', () => {
  const customClaude: AgentBackend = {
    id: 'claude',
    locality: 'cloud',
    defaultModel: 'custom-model',
    async run() {
      throw new Error('not called');
    },
  };
  try {
    registerAgentBackend(customClaude);
    assert.equal(getAgentBackend('claude'), customClaude);
  } finally {
    registerAgentBackend(claudeAgentBackend);
  }
  assert.equal(getAgentBackend('claude'), claudeAgentBackend);
});
