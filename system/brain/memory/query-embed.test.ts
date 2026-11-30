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
