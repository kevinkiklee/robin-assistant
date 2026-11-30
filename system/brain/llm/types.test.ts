import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type InvokeResult, type LLMProvider, providerBilling, providerLocality } from './types.ts';

function makeMockProvider(overrides: Partial<LLMProvider> = {}): LLMProvider {
  return {
    name: 'mock',
    capabilities: new Set(['classify']),
    meta: { contextWindow: 4096, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async (): Promise<InvokeResult> => ({
      text: 'hi',
      usage: { inputTokens: 1, outputTokens: 1 },
      costUsd: 0,
      latencyMs: 1,
      provider: 'mock',
    }),
    ...overrides,
  };
}

test('types: LLMProvider interface accepts a valid impl', () => {
  const mock = makeMockProvider();
  assert.equal(mock.name, 'mock');
});

test('types: providerLocality and providerBilling default for legacy mocks and respect explicit fields', () => {
  const legacy = makeMockProvider();
  assert.equal(providerLocality(legacy), 'cloud');
  assert.equal(providerBilling(legacy), 'metered');

  const local = makeMockProvider({
    locality: 'local',
    billing: 'local',
    embedModelId: 'nomic-embed-text',
  });
  assert.equal(providerLocality(local), 'local');
  assert.equal(providerBilling(local), 'local');
  assert.equal(local.embedModelId, 'nomic-embed-text');

  const sub = makeMockProvider({ locality: 'cloud', billing: 'subscription' });
  assert.equal(providerLocality(sub), 'cloud');
  assert.equal(providerBilling(sub), 'subscription');
});
