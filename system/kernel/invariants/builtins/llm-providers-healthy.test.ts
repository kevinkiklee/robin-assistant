import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { llmProvidersHealthyInvariant } from './llm-providers-healthy.ts';

function makeUserData(modelsYaml?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'robin-llm-health-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  if (modelsYaml !== undefined) {
    writeFileSync(join(dir, 'config', 'models.yaml'), modelsYaml);
  }
  return dir;
}

test('llm.providers_healthy: returns ok when models.yaml is absent or roles is empty', async () => {
  const ud = makeUserData();
  try {
    const inv = llmProvidersHealthyInvariant(ud, { env: {}, isExecutable: () => false });
    assert.equal(inv.name, 'llm.providers_healthy');
    assert.equal(inv.severity, 'warning');
    assert.deepEqual(await inv.check(), { ok: true });
  } finally {
    rmSync(ud, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: valid Claude-only config passes', async () => {
  const ud = makeUserData(`roles:
  classify:
    provider: claude-agent
    model: claude-haiku-5-5
  reasoning:
    provider: claude-agent
    model: claude-sonnet-4-6
    fallback:
      provider: claude-agent
      model: claude-opus-4-6
`);
  try {
    const inv = llmProvidersHealthyInvariant(ud, { env: {}, isExecutable: () => false });
    assert.deepEqual(await inv.check(), { ok: true });
  } finally {
    rmSync(ud, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: valid multi-model config with agy, google, anthropic, ollama, openai-compat passes when ready', async () => {
  const ud = makeUserData(`roles:
  classify:
    provider: agy
    model: gemini-3.8-flash-low
    fallback:
      provider: claude-agent
      model: claude-haiku-5-5
    offline:
      provider: ollama
      model: qwen3:8b
  reasoning:
    provider: google
    model: gemini-2.5-pro
    fallback:
      provider: anthropic
      model: claude-sonnet-4-6
    offline:
      provider: openai-compat
      baseUrl: http://127.0.0.1:1234/v1
      model: qwen3-14b
  embed:
    provider: google
    embedModel: gemini-embedding-001
  embed-local:
    provider: ollama
    embedModel: qwen3-embedding:0.6b
`);
  try {
    const inv = llmProvidersHealthyInvariant(ud, {
      env: { GEMINI_API_KEY: 'test-gemini', CLAUDE_API_KEY: 'test-claude' },
      isExecutable: () => true,
    });
    assert.deepEqual(await inv.check(), { ok: true });
  } finally {
    rmSync(ud, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: fails on unknown provider in primary, fallback, or offline', async () => {
  const udPrimary = makeUserData(`roles:
  classify:
    provider: mystery-cloud
    model: foo
`);
  const udFallback = makeUserData(`roles:
  classify:
    provider: claude-agent
    model: claude-haiku-5-5
    fallback:
      provider: mystery-fallback
      model: bar
`);
  const udOffline = makeUserData(`roles:
  classify:
    provider: claude-agent
    model: claude-haiku-5-5
    offline:
      provider: mystery-local
      model: baz
`);
  try {
    const r1 = await llmProvidersHealthyInvariant(udPrimary, { env: {} }).check();
    assert.equal(r1.ok, false);
    assert.match(r1.message ?? '', /unknown provider 'mystery-cloud'/i);

    const r2 = await llmProvidersHealthyInvariant(udFallback, { env: {} }).check();
    assert.equal(r2.ok, false);
    assert.match(r2.message ?? '', /classify\.fallback.*unknown provider 'mystery-fallback'/i);

    const r3 = await llmProvidersHealthyInvariant(udOffline, { env: {} }).check();
    assert.equal(r3.ok, false);
    assert.match(r3.message ?? '', /classify\.offline.*unknown provider 'mystery-local'/i);
  } finally {
    rmSync(udPrimary, { recursive: true, force: true });
    rmSync(udFallback, { recursive: true, force: true });
    rmSync(udOffline, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: fails on cloud offline target or offline on embed/embed-local role', async () => {
  const udCloudOffline = makeUserData(`roles:
  classify:
    provider: claude-agent
    offline:
      provider: google
      model: gemini-2.5-flash
`);
  const udRemoteCompatOffline = makeUserData(`roles:
  classify:
    provider: claude-agent
    offline:
      provider: openai-compat
      baseUrl: https://api.example.com/v1
      model: llama-3
`);
  const udEmbedOffline = makeUserData(`roles:
  embed:
    provider: google
    embedModel: gemini-embedding-001
    offline:
      provider: ollama
      embedModel: qwen3-embedding:0.6b
`);
  const udEmbedLocalOffline = makeUserData(`roles:
  embed-local:
    provider: ollama
    embedModel: qwen3-embedding:0.6b
    offline:
      provider: ollama
      embedModel: qwen3-embedding:0.6b
`);
  try {
    const r1 = await llmProvidersHealthyInvariant(udCloudOffline, {
      env: { GEMINI_API_KEY: 'test-key' },
    }).check();
    assert.equal(r1.ok, false);
    assert.match(r1.message ?? '', /classify\.offline.*locality 'local'/i);

    const r2 = await llmProvidersHealthyInvariant(udRemoteCompatOffline, { env: {} }).check();
    assert.equal(r2.ok, false);
    assert.match(r2.message ?? '', /classify\.offline.*locality 'local'/i);

    const r3 = await llmProvidersHealthyInvariant(udEmbedOffline, {
      env: { GEMINI_API_KEY: 'test-key' },
    }).check();
    assert.equal(r3.ok, false);
    assert.match(r3.message ?? '', /embed.*offline.*not allowed/i);

    const r4 = await llmProvidersHealthyInvariant(udEmbedLocalOffline, { env: {} }).check();
    assert.equal(r4.ok, false);
    assert.match(r4.message ?? '', /embed-local.*offline.*not allowed/i);
  } finally {
    rmSync(udCloudOffline, { recursive: true, force: true });
    rmSync(udRemoteCompatOffline, { recursive: true, force: true });
    rmSync(udEmbedOffline, { recursive: true, force: true });
    rmSync(udEmbedLocalOffline, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: warns when configured agy role binary is not executable', async () => {
  const ud = makeUserData(`roles:
  classify:
    provider: agy
    model: gemini-3.8-flash-low
    binaryPath: /nonexistent/bin/agy
`);
  try {
    const inv = llmProvidersHealthyInvariant(ud, {
      env: {},
      isExecutable: (p) => p === '/ok/bin/agy',
    });
    const res = await inv.check();
    assert.equal(res.ok, false);
    assert.match(res.message ?? '', /agy.*not executable/i);
    assert.ok(res.remediation, 'should include remediation hint for non-executable agy binary');

    const okInv = llmProvidersHealthyInvariant(ud, {
      env: {},
      isExecutable: (p) => p === '/nonexistent/bin/agy',
    });
    assert.deepEqual(await okInv.check(), { ok: true });
  } finally {
    rmSync(ud, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: resolves bare agy binary via PATH when ~/.local/bin/agy is absent', async () => {
  const ud = makeUserData(`roles:
  classify:
    provider: agy
    model: gemini-3.8-flash-low
`);
  try {
    const missing = await llmProvidersHealthyInvariant(ud, {
      env: { PATH: '/usr/bin:/opt/bin' },
      home: '/tmp/fake-home',
      isExecutable: () => false,
    }).check();
    assert.equal(missing.ok, false);
    assert.match(missing.message ?? '', /agy.*not executable/i);

    const onPath = await llmProvidersHealthyInvariant(ud, {
      env: { PATH: '/usr/bin:/opt/bin' },
      home: '/tmp/fake-home',
      isExecutable: (p) => p === '/opt/bin/agy',
    }).check();
    assert.deepEqual(onPath, { ok: true });
  } finally {
    rmSync(ud, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: warns when google or anthropic role is missing its API key env var', async () => {
  const udGoogleChat = makeUserData(`roles:
  classify:
    provider: google
    model: gemini-2.5-flash
`);
  const udGoogleEmbed = makeUserData(`roles:
  embed:
    provider: google
    embedModel: gemini-embedding-001
`);
  const udAnthropic = makeUserData(`roles:
  reasoning:
    provider: anthropic
    model: claude-sonnet-4-6
`);
  const udCustomKey = makeUserData(`roles:
  reasoning:
    provider: openai-compat
    baseUrl: https://api.example.com/v1
    apiKeyEnv: CUSTOM_LLM_KEY
    model: example-model
`);
  try {
    const rChatMissing = await llmProvidersHealthyInvariant(udGoogleChat, { env: {} }).check();
    assert.equal(rChatMissing.ok, false);
    assert.match(rChatMissing.message ?? '', /GEMINI_API_KEY/);
    assert.match(rChatMissing.remediation ?? '', /GEMINI_API_KEY/);

    const rChatOk = await llmProvidersHealthyInvariant(udGoogleChat, {
      env: { GEMINI_API_KEY: 'test-key' },
    }).check();
    assert.deepEqual(rChatOk, { ok: true });

    const rEmbedMissing = await llmProvidersHealthyInvariant(udGoogleEmbed, { env: {} }).check();
    assert.equal(rEmbedMissing.ok, false);
    assert.match(rEmbedMissing.message ?? '', /GEMINI_API_KEY/);

    const rAnthropicMissing = await llmProvidersHealthyInvariant(udAnthropic, { env: {} }).check();
    assert.equal(rAnthropicMissing.ok, false);
    assert.match(rAnthropicMissing.message ?? '', /CLAUDE_API_KEY/);

    const rAnthropicOk = await llmProvidersHealthyInvariant(udAnthropic, {
      env: { CLAUDE_API_KEY: 'test-key' },
    }).check();
    assert.deepEqual(rAnthropicOk, { ok: true });

    const rCustomMissing = await llmProvidersHealthyInvariant(udCustomKey, { env: {} }).check();
    assert.equal(rCustomMissing.ok, false);
    assert.match(rCustomMissing.message ?? '', /CUSTOM_LLM_KEY/);
  } finally {
    rmSync(udGoogleChat, { recursive: true, force: true });
    rmSync(udGoogleEmbed, { recursive: true, force: true });
    rmSync(udAnthropic, { recursive: true, force: true });
    rmSync(udCustomKey, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: reports malformed models.yaml cleanly without throwing', async () => {
  const ud = makeUserData('roles: [broken: {yaml\n');
  try {
    const res = await llmProvidersHealthyInvariant(ud, { env: {} }).check();
    assert.equal(res.ok, false);
    assert.match(res.message ?? '', /models\.yaml/i);
  } finally {
    rmSync(ud, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: rejects a directory binaryPath for agy via defaultIsExecutable', async () => {
  const ud = makeUserData('');
  const dirBin = join(ud, 'not-a-file-dir');
  mkdirSync(dirBin, { recursive: true });
  writeFileSync(
    join(ud, 'config', 'models.yaml'),
    `roles:\n  classify:\n    provider: agy\n    binaryPath: ${dirBin}\n`,
  );
  try {
    const res = await llmProvidersHealthyInvariant(ud, { env: {} }).check();
    assert.equal(res.ok, false);
    assert.match(res.message ?? '', /agy.*not executable/i);
  } finally {
    rmSync(ud, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: rejects providers that do not support embeddings on embed and embed-local roles', async () => {
  const udEmbed = makeUserData(`roles:
  embed:
    provider: agy
    model: gemini-3.8-flash-low
`);
  const udEmbedLocal = makeUserData(`roles:
  embed-local:
    provider: claude-agent
    model: claude-sonnet-4-6
`);
  try {
    const r1 = await llmProvidersHealthyInvariant(udEmbed, {
      env: {},
      isExecutable: () => true,
    }).check();
    assert.equal(r1.ok, false);
    assert.match(r1.message ?? '', /embed.*does not support embeddings/i);

    const r2 = await llmProvidersHealthyInvariant(udEmbedLocal, { env: {} }).check();
    assert.equal(r2.ok, false);
    assert.match(r2.message ?? '', /embed-local.*does not support embeddings/i);
  } finally {
    rmSync(udEmbed, { recursive: true, force: true });
    rmSync(udEmbedLocal, { recursive: true, force: true });
  }
});

test('llm.providers_healthy: flags conflicting agy model tier suffix and effort', async () => {
  const ud = makeUserData(`roles:
  classify:
    provider: agy
    model: gemini-3.8-flash-low
    effort: high
`);
  try {
    const res = await llmProvidersHealthyInvariant(ud, {
      env: {},
      isExecutable: () => true,
    }).check();
    assert.equal(res.ok, false);
    assert.match(res.message ?? '', /conflicts with effort/i);
  } finally {
    rmSync(ud, { recursive: true, force: true });
  }
});
