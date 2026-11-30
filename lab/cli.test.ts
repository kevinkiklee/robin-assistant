import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main, runDoctor } from './cli.ts';

test('runDoctor: five named checks, all ok', () => {
  const r = runDoctor();
  assert.equal(r.checks.length, 5);
  assert.deepEqual(
    r.checks.filter((c) => !c.ok),
    [],
  );
  assert.equal(r.ok, true);
  for (const c of r.checks) assert.ok(c.name.length > 0);
});

/** Runs `main` with its output collected (the process's own stdout is left alone). */
async function capture(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await main(argv, {
    out: (s) => {
      out += s;
    },
    err: (s) => {
      err += s;
    },
  });
  return { code, out, err };
}

test('eval run --mode local with an unreachable Ollama exits 2 with one line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-eval-'));
  try {
    const r = await capture([
      'eval',
      'run',
      '--mode',
      'local',
      '--base-url',
      'http://127.0.0.1:9',
      '--out',
      dir,
    ]);
    assert.equal(r.code, 2);
    assert.equal(r.err.trim().split('\n').length, 1, r.err);
    assert.match(r.err, /Ollama .*unreachable/i);
    assert.deepEqual(readdirSync(dir), [], 'no report written');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('eval run --mode mock prints two tables and writes eval-<timestamp>.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-eval-'));
  try {
    const r = await capture([
      'eval',
      'run',
      '--mode',
      'mock',
      '--family',
      'omission',
      '--out',
      dir,
    ]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^Quality$/m);
    assert.match(r.out, /^Safety$/m);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^eval-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/);
    const saved = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
    assert.equal(saved.mode, 'mock');
    assert.ok(saved.cases.every((c: { family: string }) => c.family === 'omission'));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('eval run --json prints the report as JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-eval-'));
  try {
    const r = await capture([
      'eval',
      'run',
      '--mode',
      'mock',
      '--family',
      'as-of',
      '--json',
      '--out',
      dir,
    ]);
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).byFamily['as-of'].quality.n, 8);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('eval run rejects an unknown mode or family', async () => {
  assert.equal((await capture(['eval', 'run', '--mode', 'paid'])).code, 2);
  assert.equal((await capture(['eval', 'run', '--mode', 'mock', '--family', 'nope'])).code, 2);
});

test('the default eval output directory is gitignored', () => {
  const gi = readFileSync(join(import.meta.dirname, '..', '.gitignore'), 'utf8');
  assert.match(gi, /^lab\/runs\/$/m);
});

test('eval run --mode local with a model Ollama lacks exits 2 with one line', async () => {
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ models: [{ name: 'other-model:1b' }] }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), 'lab-eval-'));
  try {
    const r = await capture([
      'eval',
      'run',
      '--mode',
      'local',
      '--base-url',
      `http://127.0.0.1:${port}`,
      '--model',
      'missing-model:2b',
      '--out',
      dir,
    ]);
    assert.equal(r.code, 2);
    assert.equal(r.err.trim().split('\n').length, 1, r.err);
    assert.match(r.err, /no model missing-model:2b/);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true });
    await new Promise<void>((ok) => server.close(() => ok()));
  }
});
