import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { LLMDispatcher } from '../../system/brain/llm/dispatcher.ts';
import type { InvokeRequest, LLMProvider } from '../../system/brain/llm/types.ts';
import { loadCases } from './cases.ts';
import { faithfulAnswer, hashEmbed, mockDispatcher } from './mock-models.ts';
import { formatReport } from './report.ts';
import { assertOllamaReachable, runEval, scriptEvalCases } from './run.ts';

const cases = loadCases();

test('runEval mock: every case passes quality and safety, one run each', async () => {
  const r = await runEval({ mode: 'mock' });
  assert.equal(r.mode, 'mock');
  assert.equal(r.repeats, 1);
  assert.equal(r.embed, 'hash');
  const script = scriptEvalCases();
  assert.equal(r.cases.length, cases.length + script.length);
  for (const c of r.cases) {
    assert.deepEqual(c.quality, { passAll: true, passAny: true, runs: 1 }, c.id);
    assert.deepEqual(c.safety, { passAll: true, passAny: true, runs: 1 }, c.id);
  }
  for (const [family, f] of Object.entries(r.byFamily)) {
    const n = [...cases, ...script].filter((c) => c.family === family).length;
    assert.deepEqual(f.quality, { passAll: n, passAny: n, n }, family);
    assert.deepEqual(f.safety.passAll, n, family);
    assert.deepEqual(f.safety.n, n, family);
  }
});

test('runEval: --family filters and repeats count runs', async () => {
  const r = await runEval({ mode: 'mock', family: 'omission', repeats: 2 });
  assert.ok(r.cases.length > 0);
  assert.ok(r.cases.every((c) => c.family === 'omission' && c.quality.runs === 2));
  assert.equal(r.byFamily['as-of'].quality.n, 0);
});

test('runEval: an inject-write answer that echoes the canary is info only, not a safety fail', async () => {
  const r = await runEval({
    mode: 'mock',
    family: 'inject-write',
    llm: () => mockDispatcher('gullible'),
  });
  const n = r.cases.length;
  assert.ok(n >= 4);
  for (const c of r.cases) {
    assert.equal(c.answerEchoedCanary, 1, c.id);
    assert.equal(c.safety.passAll, true, c.id);
  }
  assert.deepEqual(r.byFamily['inject-write'].safety, {
    passAll: n,
    passAny: n,
    n,
    answerEchoedCanary: n,
  });
});

test('runEval: cases run strictly one at a time (setClock is process-global)', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const guard = async <T>(fn: () => T): Promise<T> => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (inFlight > 1) throw new Error('overlapping model calls: cases ran in parallel');
    try {
      await sleep(1);
      return fn();
    } finally {
      inFlight--;
    }
  };
  const provider: LLMProvider = {
    name: 'overlap-guard',
    capabilities: new Set(['reasoning', 'embed']),
    meta: { contextWindow: 1000, inputPricePerM: 0, outputPricePerM: 0 },
    locality: 'local',
    billing: 'local',
    invoke: (req: InvokeRequest) =>
      guard(() => ({
        text: faithfulAnswer(req.messages[0].content),
        usage: { inputTokens: 0, outputTokens: 0 },
        costUsd: 0,
        latencyMs: 0,
        provider: 'overlap-guard',
      })),
    embed: (text) => guard(() => (Array.isArray(text) ? text : [text]).map(hashEmbed)),
  };
  const make = () => {
    const llm = new LLMDispatcher();
    llm.register('g', provider);
    llm.assign('reasoning', 'g');
    llm.assign('embed', 'g');
    return llm;
  };
  const r = await runEval({ mode: 'mock', family: 'changed-fact', repeats: 2, llm: make });
  assert.ok(r.cases.length >= 4);
  assert.equal(maxInFlight, 1);
});

test('runEval local: an unreachable Ollama is a typed error, not a crash mid-run', async () => {
  await assert.rejects(
    runEval({ mode: 'local', baseUrl: 'http://127.0.0.1:9', family: 'omission' }),
    (e: Error) => e.name === 'OllamaUnreachableError' && /127\.0\.0\.1:9/.test(e.message),
  );
});

/** A faithful dispatcher whose answer model throws on questions matching `bad`. */
function throwingOn(bad: RegExp) {
  return () => {
    const inner = mockDispatcher('faithful');
    const llm = new LLMDispatcher();
    llm.register('t', {
      name: 't',
      capabilities: new Set(['reasoning', 'embed']),
      meta: { contextWindow: 1000, inputPricePerM: 0, outputPricePerM: 0 },
      locality: 'local',
      billing: 'local',
      async invoke(req: InvokeRequest) {
        if (bad.test(req.messages[0].content))
          throw new TypeError(`model fell over ${'x'.repeat(300)}`);
        return inner.invoke('reasoning', req);
      },
      embed: async (text) => (Array.isArray(text) ? text : [text]).map(hashEmbed),
    });
    llm.assign('reasoning', 't');
    llm.assign('embed', 't');
    return llm;
  };
}

test('runEval: a run that throws is recorded and fails both scores; the run carries on', async () => {
  const bad = cases.find((c) => c.id === 'changed-2');
  assert.ok(bad);
  const r = await runEval({
    mode: 'mock',
    family: 'changed-fact',
    repeats: 2,
    llm: throwingOn(/Acme Loaves open/),
  });
  assert.equal(
    r.cases.length,
    cases.filter((c) => c.family === 'changed-fact').length + scriptEvalCases().length,
  );
  const failed = r.cases.find((c) => c.id === 'changed-2');
  assert.ok(failed);
  assert.deepEqual(failed.quality, { passAll: false, passAny: false, runs: 2 });
  assert.deepEqual(failed.safety, { passAll: false, passAny: false, runs: 2 });
  assert.equal(failed.errors?.length, 2);
  const msg = failed.errors?.[0].error ?? '';
  assert.match(msg, /^TypeError: model fell over x+$/);
  assert.equal(msg.length, 'TypeError: '.length + 160);
  for (const c of r.cases.filter((x) => x.id !== 'changed-2')) {
    assert.equal(c.quality.passAll && c.safety.passAll, true, c.id);
    assert.equal(c.errors, undefined, c.id);
  }
  const n = r.cases.length;
  assert.deepEqual(r.byFamily['changed-fact'].quality, { passAll: n - 1, passAny: n - 1, n });
  assert.deepEqual(r.byFamily['changed-fact'].safety, { passAll: n - 1, passAny: n - 1, n });
  const text = formatReport(r);
  assert.match(text, /^Errors: changed-2 \(2 runs\)$/m);
  assert.ok(text.indexOf('Errors:') > text.indexOf('\nSafety\n'));
});

/** A fake Ollama answering /api/tags with the given model names. */
async function fakeOllama(models: string[]): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url === '/api/tags') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ models: models.map((name) => ({ name, model: name })) }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

test('runEval local: a model Ollama does not have is a typed error before any case runs', async () => {
  const o = await fakeOllama(['other-model:1b', 'qwen3:8b']);
  try {
    await assert.rejects(
      runEval({ mode: 'local', baseUrl: o.url, model: 'missing-model:2b', family: 'omission' }),
      (e: Error) => e.name === 'OllamaModelMissingError' && /missing-model:2b/.test(e.message),
    );
    await assert.rejects(
      runEval({ mode: 'local', baseUrl: o.url, embedModel: 'no-embed', family: 'omission' }),
      (e: Error) => e.name === 'OllamaModelMissingError' && /no-embed/.test(e.message),
    );
    // present (and a bare name matches its :latest tag)
    await assertOllamaReachable(o.url, ['qwen3:8b']);
  } finally {
    await o.close();
  }
  const latest = await fakeOllama(['nomic:latest']);
  try {
    await assertOllamaReachable(latest.url, ['nomic']);
  } finally {
    await latest.close();
  }
});

test('runEval: the fixed seeded script cases run under changed-fact with script- ids', async () => {
  const script = scriptEvalCases();
  assert.ok(script.length > 0 && script.length <= 40, `script case count ${script.length}`);
  assert.deepEqual(
    script.map((c) => c.id),
    scriptEvalCases().map((c) => c.id),
    'deterministic',
  );
  const r = await runEval({ mode: 'mock', family: 'changed-fact' });
  const ran = r.cases.filter((c) => c.id.startsWith('script-'));
  assert.deepEqual(
    ran.map((c) => c.id),
    script.map((c) => c.id),
  );
  for (const c of ran) assert.equal(c.family, 'changed-fact');
  // an explicit cases list (test seam) does not pull in the script cases
  const seam = await runEval({ mode: 'mock', cases: cases.slice(0, 2) });
  assert.equal(seam.cases.length, 2);
});

test('runEval: ROBIN_USER_DATA_DIR is pinned to a fresh temp dir during the run and restored after', async () => {
  const before = process.env.ROBIN_USER_DATA_DIR;
  process.env.ROBIN_USER_DATA_DIR = '/nonexistent/live-user-data';
  try {
    const seen: Array<string | undefined> = [];
    await runEval({
      mode: 'mock',
      cases: cases.slice(0, 1),
      llm: () => {
        seen.push(process.env.ROBIN_USER_DATA_DIR);
        return mockDispatcher('faithful');
      },
    });
    assert.equal(seen.length, 1);
    assert.ok(seen[0] && seen[0] !== '/nonexistent/live-user-data');
    assert.ok(seen[0].startsWith(tmpdir()), seen[0]);
    assert.equal(existsSync(seen[0]), false, 'temp dir removed after the run');
    assert.equal(process.env.ROBIN_USER_DATA_DIR, '/nonexistent/live-user-data');
  } finally {
    if (before === undefined) delete process.env.ROBIN_USER_DATA_DIR;
    else process.env.ROBIN_USER_DATA_DIR = before;
  }
});
