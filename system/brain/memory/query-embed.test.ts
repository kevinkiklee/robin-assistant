import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { LLMDispatcher } from '../llm/dispatcher.ts';
import type { EmbedOptions, LLMProvider } from '../llm/types.ts';
import {
  embedQueryForRecall,
  LOCAL_FALLBACK_TIMEOUT_MS,
  LOCAL_ONLINE_TIMEOUT_MS,
  LOCAL_RECALL_FLOORS,
  localRecallFloorsFor,
  recallIsOffline,
  recallPrefersLocal,
} from './query-embed.ts';
import { LOCAL_VEC_DIMS } from './vec-local.ts';

const GEMINI_VEC = [0.6, 0.8, 0, 0];
const LOCAL_VEC = (() => {
  const v = new Array(LOCAL_VEC_DIMS).fill(0);
  v[3] = 1;
  return v;
})();

interface Spy {
  calls: Array<{ text: string | string[]; opts?: EmbedOptions }>;
}

function provider(name: string, spy: Spy, result: () => number[]): LLMProvider {
  return {
    name,
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async (text, opts) => {
      spy.calls.push({ text, opts });
      return [result()];
    },
  };
}

function dispatcher(opts: { gemini?: () => number[]; local?: () => number[] }): {
  llm: LLMDispatcher;
  gemini: Spy;
  local: Spy;
} {
  const gemini: Spy = { calls: [] };
  const local: Spy = { calls: [] };
  const d = new LLMDispatcher();
  if (opts.gemini) {
    d.register('g', provider('g', gemini, opts.gemini));
    d.assign('embed', 'g');
  }
  if (opts.local) {
    d.register('l', provider('l', local, opts.local));
    d.assign('embed-local', 'l');
  }
  return { llm: d, gemini, local };
}

const boom = (): number[] => {
  throw new Error('network down');
};

test('embedQueryForRecall uses local only when preferLocal', async () => {
  const { llm, gemini, local } = dispatcher({ gemini: () => GEMINI_VEC, local: () => LOCAL_VEC });
  const q = await embedQueryForRecall(llm, 'how long to proof the dough', { preferLocal: true });
  assert.deepEqual(q, { vec: LOCAL_VEC, space: 'local' });
  assert.equal(gemini.calls.length, 0, 'Gemini is never tried when preferLocal');
  assert.equal(local.calls.length, 1);
  assert.equal(local.calls[0].text, 'how long to proof the dough');
  assert.equal(local.calls[0].opts?.kind, 'query');
});

test('embedQueryForRecall: online it uses Gemini and never touches the local model', async () => {
  const { llm, gemini, local } = dispatcher({ gemini: () => GEMINI_VEC, local: () => LOCAL_VEC });
  const q = await embedQueryForRecall(llm, 'chain wax schedule', { preferLocal: false });
  assert.deepEqual(q, { vec: GEMINI_VEC, space: 'gemini' });
  assert.equal(gemini.calls.length, 1);
  assert.equal(gemini.calls[0].text, 'chain wax schedule');
  assert.equal(local.calls.length, 0);
});

test('embedQueryForRecall falls back to local when Gemini throws', async () => {
  const { llm, gemini, local } = dispatcher({ gemini: boom, local: () => LOCAL_VEC });
  const q = await embedQueryForRecall(llm, 'tire pressure for gravel', { preferLocal: false });
  assert.deepEqual(q, { vec: LOCAL_VEC, space: 'local' });
  assert.equal(gemini.calls.length, 1);
  assert.equal(local.calls.length, 1);
  assert.equal(local.calls[0].opts?.kind, 'query');
});

test('embedQueryForRecall returns null when both embeds throw', async () => {
  const { llm } = dispatcher({ gemini: boom, local: boom });
  assert.equal(await embedQueryForRecall(llm, 'rye ratio', { preferLocal: false }), null);
  assert.equal(await embedQueryForRecall(llm, 'rye ratio', { preferLocal: true }), null);
});

test('embedQueryForRecall: an unassigned role (sync throw) is a failure, not a crash', async () => {
  const onlyGemini = dispatcher({ gemini: boom });
  assert.equal(
    await embedQueryForRecall(onlyGemini.llm, 'rye ratio', { preferLocal: false }),
    null,
  );
  const none = dispatcher({});
  assert.equal(await embedQueryForRecall(none.llm, 'rye ratio', { preferLocal: true }), null);
});

test('embedQueryForRecall: an empty or wrong-size local vector is rejected', async () => {
  const empty = dispatcher({ local: () => [] });
  assert.equal(await embedQueryForRecall(empty.llm, 'x', { preferLocal: true }), null);
  const wrong = dispatcher({ local: () => [1, 0, 0] });
  assert.equal(await embedQueryForRecall(wrong.llm, 'x', { preferLocal: true }), null);
});

test('embedQueryForRecall: an empty Gemini vector falls back to local', async () => {
  const { llm } = dispatcher({ gemini: () => [], local: () => LOCAL_VEC });
  assert.deepEqual(await embedQueryForRecall(llm, 'x', { preferLocal: false }), {
    vec: LOCAL_VEC,
    space: 'local',
  });
});

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function userDataWith(policies?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'robin-qembed-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'config'), { recursive: true });
  if (policies !== undefined) writeFileSync(join(dir, 'config', 'policies.yaml'), policies);
  return dir;
}

test('recallPrefersLocal: offline mode or an unreachable reason prefers local', () => {
  assert.equal(recallPrefersLocal(userDataWith()), false, 'default policy is online');
  assert.equal(recallPrefersLocal(userDataWith('network:\n  mode: offline\n')), true);
  assert.equal(
    recallPrefersLocal(
      userDataWith('network:\n  mode: local-only\n  set_by: auto\n  reason: quiet_hours\n'),
    ),
    false,
    'quiet hours alone still has internet',
  );
  assert.equal(
    recallPrefersLocal(
      userDataWith(
        'network:\n  mode: local-only\n  set_by: auto\n  reason: quiet_hours+unreachable\n',
      ),
    ),
    true,
  );
});

test('recallPrefersLocal: an unreadable policy file falls back to false', () => {
  assert.equal(recallPrefersLocal(userDataWith('network: [not, a, map\n')), false);
  assert.equal(recallPrefersLocal(join(tmpdir(), 'robin-qembed-missing-dir-xyz')), false);
});

test('embedQueryForRecall: only=gemini never falls back to local', async () => {
  const { llm, local } = dispatcher({ gemini: boom, local: () => LOCAL_VEC });
  assert.equal(await embedQueryForRecall(llm, 'x', { preferLocal: false, only: 'gemini' }), null);
  assert.equal(
    await embedQueryForRecall(llm, 'x', { preferLocal: true, only: 'gemini' }),
    null,
    'only overrides preferLocal',
  );
  assert.equal(local.calls.length, 0);
  const ok = dispatcher({ gemini: () => GEMINI_VEC, local: () => LOCAL_VEC });
  assert.deepEqual(await embedQueryForRecall(ok.llm, 'x', { preferLocal: false, only: 'gemini' }), {
    vec: GEMINI_VEC,
    space: 'gemini',
  });
});

test('embedQueryForRecall: the online local fallback is time-capped', async () => {
  assert.equal(LOCAL_FALLBACK_TIMEOUT_MS, 2000);
  const d = new LLMDispatcher();
  const never: LLMProvider = {
    ...provider('l', { calls: [] }, () => LOCAL_VEC),
    embed: () => new Promise<number[][]>(() => {}), // a cold Ollama that never answers
  };
  d.register('g', provider('g', { calls: [] }, boom));
  d.register('l', never);
  d.assign('embed', 'g');
  d.assign('embed-local', 'l');
  const started = Date.now();
  const q = await embedQueryForRecall(d, 'x', { preferLocal: false, localFallbackTimeoutMs: 50 });
  assert.equal(q, null);
  assert.ok(Date.now() - started < 1000, 'gave up on the local model at the cap');
});

function providerWithModel(
  name: string,
  embedModelId: string | undefined,
  spy: Spy,
  embedFn: (text: string | string[], opts?: EmbedOptions) => Promise<number[][]>,
): LLMProvider {
  return {
    name,
    capabilities: new Set(['embed']),
    meta: { contextWindow: 0, inputPricePerM: 0, outputPricePerM: 0 },
    ...(embedModelId !== undefined ? { embedModelId } : {}),
    invoke: async () => {
      throw new Error('no invoke');
    },
    embed: async (text, opts) => {
      spy.calls.push({ text, opts });
      return embedFn(text, opts);
    },
  };
}

test('embedQueryForRecall: online preferLocal caps local at 400ms and falls back to Gemini on timeout or error', async () => {
  assert.equal(LOCAL_ONLINE_TIMEOUT_MS, 400);

  // 1. Healthy fast local embed returns local with populated model & 400ms timeout cap, never calls Gemini.
  const gemSpy1: Spy = { calls: [] };
  const locSpy1: Spy = { calls: [] };
  const d1 = new LLMDispatcher();
  d1.register(
    'g',
    providerWithModel('g', undefined, gemSpy1, async () => [GEMINI_VEC]),
  );
  d1.register(
    'l',
    providerWithModel('l', 'qwen3-embedding:4b', locSpy1, async () => [LOCAL_VEC]),
  );
  d1.assign('embed', 'g');
  d1.assign('embed-local', 'l');
  const fast = await embedQueryForRecall(d1, 'rye dough hydration', {
    preferLocal: true,
    offline: false,
  });
  assert.deepEqual(fast, { vec: LOCAL_VEC, space: 'local', model: 'qwen3-embedding:4b' });
  assert.equal(locSpy1.calls.length, 1);
  assert.equal(locSpy1.calls[0].opts?.timeoutMs, LOCAL_ONLINE_TIMEOUT_MS);
  assert.equal(gemSpy1.calls.length, 0);

  // 2. Local exceeding online timeout falls back transparently to Gemini (never lex-only!).
  const gemSpy2: Spy = { calls: [] };
  const locSpy2: Spy = { calls: [] };
  const d2 = new LLMDispatcher();
  d2.register(
    'g',
    providerWithModel('g', undefined, gemSpy2, async () => [GEMINI_VEC]),
  );
  d2.register(
    'l',
    providerWithModel('l', 'qwen3-embedding:4b', locSpy2, () => new Promise<number[][]>(() => {})),
  );
  d2.assign('embed', 'g');
  d2.assign('embed-local', 'l');
  const t0 = Date.now();
  const timedOut = await embedQueryForRecall(d2, 'rye dough hydration', {
    preferLocal: true,
    offline: false,
    localOnlineTimeoutMs: 40,
  });
  assert.deepEqual(timedOut, { vec: GEMINI_VEC, space: 'gemini' });
  assert.equal(locSpy2.calls[0].opts?.timeoutMs, 40);
  assert.equal(gemSpy2.calls.length, 1);
  assert.ok(Date.now() - t0 < 1000);

  // 3. Local throwing while online falls back transparently to Gemini.
  const gemSpy3: Spy = { calls: [] };
  const locSpy3: Spy = { calls: [] };
  const d3 = new LLMDispatcher();
  d3.register(
    'g',
    providerWithModel('g', undefined, gemSpy3, async () => [GEMINI_VEC]),
  );
  d3.register(
    'l',
    providerWithModel('l', 'qwen3-embedding:4b', locSpy3, async () => {
      throw new Error('ollama down');
    }),
  );
  d3.assign('embed', 'g');
  d3.assign('embed-local', 'l');
  const threw = await embedQueryForRecall(d3, 'rye dough hydration', {
    preferLocal: true,
    offline: false,
  });
  assert.deepEqual(threw, { vec: GEMINI_VEC, space: 'gemini' });
  assert.equal(locSpy3.calls.length, 1);
  assert.equal(gemSpy3.calls.length, 1);
});

test('embedQueryForRecall: offline=true uses no 400ms cap and NEVER calls Gemini', async () => {
  const gemSpy: Spy = { calls: [] };
  const locSpy: Spy = { calls: [] };
  const d = new LLMDispatcher({ defaultEmbedTimeoutMs: 5000 });
  d.register(
    'g',
    providerWithModel('g', undefined, gemSpy, async () => [GEMINI_VEC]),
  );
  d.register(
    'l',
    providerWithModel(
      'l',
      'qwen3-embedding:0.6b',
      locSpy,
      () => new Promise((r) => setTimeout(() => r([LOCAL_VEC]), 60)),
    ),
  );
  d.assign('embed', 'g');
  d.assign('embed-local', 'l');

  // Even with a tight localOnlineTimeoutMs, offline:true skips the online cap and waits for local.
  const ok = await embedQueryForRecall(d, 'gravel loop pacing', {
    preferLocal: true,
    offline: true,
    localOnlineTimeoutMs: 15,
  });
  assert.deepEqual(ok, { vec: LOCAL_VEC, space: 'local', model: 'qwen3-embedding:0.6b' });
  assert.equal(locSpy.calls[0].opts?.timeoutMs, 5000);
  assert.equal(gemSpy.calls.length, 0);

  // When local throws in offline mode, Gemini is NEVER called (returns null).
  const locFailSpy: Spy = { calls: [] };
  const gemNeverSpy: Spy = { calls: [] };
  const dFail = new LLMDispatcher();
  dFail.register(
    'g',
    providerWithModel('g', undefined, gemNeverSpy, async () => [GEMINI_VEC]),
  );
  dFail.register(
    'l',
    providerWithModel('l', 'qwen3-embedding:0.6b', locFailSpy, async () => {
      throw new Error('local offline error');
    }),
  );
  dFail.assign('embed', 'g');
  dFail.assign('embed-local', 'l');
  assert.equal(
    await embedQueryForRecall(dFail, 'gravel loop pacing', { preferLocal: true, offline: true }),
    null,
  );
  assert.equal(locFailSpy.calls.length, 1);
  assert.equal(gemNeverSpy.calls.length, 0);
});

test('embedQueryForRecall: only=local calls only embed-local without 400ms cap or Gemini fallback', async () => {
  const gemSpy: Spy = { calls: [] };
  const locSpy: Spy = { calls: [] };
  const d = new LLMDispatcher({ defaultEmbedTimeoutMs: 5000 });
  d.register(
    'g',
    providerWithModel('g', undefined, gemSpy, async () => [GEMINI_VEC]),
  );
  d.register(
    'l',
    providerWithModel('l', 'qwen3-embedding:4b', locSpy, async () => {
      throw new Error('local failed');
    }),
  );
  d.assign('embed', 'g');
  d.assign('embed-local', 'l');

  assert.equal(
    await embedQueryForRecall(d, 'sourdough crust', {
      preferLocal: false,
      only: 'local',
      localOnlineTimeoutMs: 15,
    }),
    null,
  );
  assert.equal(locSpy.calls.length, 1);
  assert.equal(locSpy.calls[0].opts?.timeoutMs, 5000);
  assert.equal(gemSpy.calls.length, 0);
});

test('recallPrefersLocal and recallIsOffline distinguish policies.recall vs offline network', () => {
  const onlinePreferLocal = userDataWith(
    'network:\n  mode: online\nrecall:\n  preferLocal: true\n',
  );
  assert.equal(recallPrefersLocal(onlinePreferLocal), true);
  assert.equal(recallPrefersLocal(onlinePreferLocal, 'auto'), true);
  assert.equal(recallPrefersLocal(onlinePreferLocal, 'manual'), true);
  assert.equal(recallIsOffline(onlinePreferLocal), false);

  const autoOnly = userDataWith(
    'network:\n  mode: online\nrecall:\n  preferLocal: false\n  autoPreferLocal: true\n',
  );
  assert.equal(recallPrefersLocal(autoOnly, 'auto'), true);
  assert.equal(recallPrefersLocal(autoOnly, 'manual'), false);
  assert.equal(recallPrefersLocal(autoOnly), false);
  assert.equal(recallIsOffline(autoOnly), false);

  const offlineUd = userDataWith('network:\n  mode: offline\n');
  assert.equal(recallPrefersLocal(offlineUd, 'manual'), true);
  assert.equal(recallIsOffline(offlineUd), true);
});

test('localRecallFloorsFor returns 0.6b, 4b, and fallback 0.6b defaults', () => {
  assert.deepEqual(localRecallFloorsFor('qwen3-embedding:0.6b'), {
    maxDistance: 1.01,
    lexMaxDistance: 1.04,
    sensitiveMaxDistance: 0.98,
    correctionMinSim: 0.7,
    habitMinSim: 0.6,
    habitSensitiveMinSim: 0.78,
  });
  assert.deepEqual(localRecallFloorsFor('qwen3-embedding:4b'), {
    maxDistance: 1.0,
    lexMaxDistance: 1.03,
    sensitiveMaxDistance: 0.98,
    correctionMinSim: 0.66,
    habitMinSim: 0.6,
    habitSensitiveMinSim: 0.78,
  });
  assert.deepEqual(
    localRecallFloorsFor('qwen3-embedding:4b'),
    LOCAL_RECALL_FLOORS['qwen3-embedding:4b'],
  );
  assert.deepEqual(
    localRecallFloorsFor('unknown-embed-tag'),
    localRecallFloorsFor('qwen3-embedding:0.6b'),
  );
  assert.deepEqual(localRecallFloorsFor(), localRecallFloorsFor('qwen3-embedding:0.6b'));
});
