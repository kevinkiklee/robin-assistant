import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { UsageLedger } from '../../agent/usage-ledger.ts';
import { modelsSchema } from '../../kernel/config/schema.ts';
import type { RobinDb } from '../memory/db.ts';
import {
  getProviderRegistration,
  listRegisteredProviders,
  resolveConfiguredLocality,
} from './registry.ts';

test('registry: all 6 built-in providers are registered with expected metadata', () => {
  const all = listRegisteredProviders();
  const names = all.map((r) => r.name).sort();
  assert.deepEqual(names, [
    'agy',
    'anthropic',
    'claude-agent',
    'google',
    'ollama',
    'openai-compat',
  ]);

  const claudeAgent = getProviderRegistration('claude-agent');
  assert.ok(claudeAgent);
  assert.equal(claudeAgent.defaultLocality, 'cloud');
  assert.equal(claudeAgent.billing, 'subscription');
  assert.equal(claudeAgent.supportsEmbed, false);

  const agy = getProviderRegistration('agy');
  assert.ok(agy);
  assert.equal(agy.defaultLocality, 'cloud');
  assert.equal(agy.billing, 'subscription');
  assert.equal(agy.supportsEmbed, false);

  const anthropic = getProviderRegistration('anthropic');
  assert.ok(anthropic);
  assert.equal(anthropic.defaultLocality, 'cloud');
  assert.equal(anthropic.billing, 'metered');
  assert.equal(anthropic.defaultApiKeyEnv, 'CLAUDE_API_KEY');
  assert.equal(anthropic.supportsEmbed, false);

  const google = getProviderRegistration('google');
  assert.ok(google);
  assert.equal(google.defaultLocality, 'cloud');
  assert.equal(google.billing, 'metered');
  assert.equal(google.defaultApiKeyEnv, 'GEMINI_API_KEY');
  assert.equal(google.supportsEmbed, true);

  const ollama = getProviderRegistration('ollama');
  assert.ok(ollama);
  assert.equal(ollama.defaultLocality, 'local');
  assert.equal(ollama.billing, 'local');
  assert.equal(ollama.supportsEmbed, true);

  const openaiCompat = getProviderRegistration('openai-compat');
  assert.ok(openaiCompat);
  assert.equal(openaiCompat.defaultLocality, 'local');
  assert.equal(openaiCompat.billing, 'local');
  assert.equal(openaiCompat.supportsEmbed, true);
});

test('registry: unknown provider returns undefined', () => {
  assert.equal(getProviderRegistration('does-not-exist'), undefined);
});

test('resolveConfiguredLocality: resolves fixed providers without needing secrets', () => {
  assert.equal(resolveConfiguredLocality({ provider: 'ollama' }), 'local');
  assert.equal(resolveConfiguredLocality({ provider: 'claude-agent' }), 'cloud');
  assert.equal(resolveConfiguredLocality({ provider: 'agy' }), 'cloud');
  assert.equal(resolveConfiguredLocality({ provider: 'anthropic' }), 'cloud');
  assert.equal(resolveConfiguredLocality({ provider: 'google' }), 'cloud');
});

test('resolveConfiguredLocality: handles loopback vs remote openai-compat and explicit override', () => {
  assert.equal(resolveConfiguredLocality({ provider: 'openai-compat' }), 'local');
  assert.equal(
    resolveConfiguredLocality({ provider: 'openai-compat', baseUrl: 'http://127.0.0.1:1234/v1' }),
    'local',
  );
  assert.equal(
    resolveConfiguredLocality({ provider: 'openai-compat', baseUrl: 'http://localhost:8080/v1' }),
    'local',
  );
  assert.equal(
    resolveConfiguredLocality({ provider: 'openai-compat', baseUrl: 'http://[::1]:1234/v1' }),
    'local',
  );
  assert.equal(
    resolveConfiguredLocality({ provider: 'openai-compat', baseUrl: 'https://api.example.com/v1' }),
    'cloud',
  );
  // Explicit overrides for LAN hosts or tunneled endpoints
  assert.equal(
    resolveConfiguredLocality({
      provider: 'openai-compat',
      baseUrl: 'http://192.168.1.50:1234/v1',
      locality: 'local',
    }),
    'local',
  );
  assert.equal(
    resolveConfiguredLocality({
      provider: 'openai-compat',
      baseUrl: 'http://127.0.0.1:1234/v1',
      locality: 'cloud',
    }),
    'cloud',
  );
});

test('registry: passes ledger ONLY to subscription providers (claude-agent, agy)', () => {
  const ledger = new UsageLedger(new Database(':memory:') as unknown as RobinDb);
  const held = (p: unknown) => (p as { ledger?: UsageLedger }).ledger;

  const claudeAgent = getProviderRegistration('claude-agent')!.build(
    { provider: 'claude-agent', model: 'claude-haiku-5-5' },
    { role: 'classify', isEmbedRole: false, env: {}, ledger },
  );
  assert.strictEqual(held(claudeAgent), ledger);

  const agy = getProviderRegistration('agy')!.build(
    { provider: 'agy', model: 'gemini-3.8-flash-low', binaryPath: '/usr/local/bin/agy' },
    { role: 'classify', isEmbedRole: false, env: {}, ledger },
  );
  assert.strictEqual(held(agy), ledger);

  const google = getProviderRegistration('google')!.build(
    { provider: 'google', model: 'gemini-2.5-flash' },
    { role: 'classify', isEmbedRole: false, env: { GEMINI_API_KEY: 'test-key' }, ledger },
  );
  assert.equal(held(google), undefined);

  const anthropic = getProviderRegistration('anthropic')!.build(
    { provider: 'anthropic', model: 'claude-opus-5-5' },
    { role: 'reasoning', isEmbedRole: false, env: { CLAUDE_API_KEY: 'test-key' }, ledger },
  );
  assert.equal(held(anthropic), undefined);

  const openaiCompat = getProviderRegistration('openai-compat')!.build(
    { provider: 'openai-compat', model: 'local-model', baseUrl: 'http://127.0.0.1:1234/v1' },
    { role: 'classify', isEmbedRole: false, env: {}, ledger },
  );
  assert.equal(held(openaiCompat), undefined);
});

test('modelsSchema: accepts binaryPath, locality, and offline block; rejects invalid locality', () => {
  const parsed = modelsSchema.parse({
    roles: {
      classify: {
        provider: 'agy',
        model: 'gemini-3.8-flash-low',
        binaryPath: '/opt/bin/agy',
        offline: {
          provider: 'openai-compat',
          model: 'qwen3-8b',
          baseUrl: 'http://192.168.1.20:1234/v1',
          locality: 'local',
        },
      },
    },
  });
  assert.equal(parsed.roles.classify?.binaryPath, '/opt/bin/agy');
  assert.equal(parsed.roles.classify?.offline?.provider, 'openai-compat');
  assert.equal(parsed.roles.classify?.offline?.locality, 'local');

  assert.throws(() =>
    modelsSchema.parse({
      roles: {
        classify: { provider: 'openai-compat', locality: 'hybrid' },
      },
    }),
  );
});
