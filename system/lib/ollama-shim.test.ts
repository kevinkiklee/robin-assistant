import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { startOllamaShim } from './ollama-shim.ts';

// Fake upstream: echoes the received body as base64 in a header (byte-exact), the url,
// and the method; /stream writes two SSE chunks with a delay.
async function withShim(fn: (shimUrl: string) => Promise<void>) {
  const upstream = createServer((req, res) => {
    const c: Buffer[] = [];
    req.on('data', (d: Buffer) => c.push(d));
    req.on('end', () => {
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        setTimeout(() => res.end('data: two\n\n'), 1000);
        return;
      }
      const body = Buffer.concat(c);
      res.writeHead(200, {
        'content-type': 'text/plain',
        'x-method': req.method ?? '',
        'x-body-b64': body.toString('base64'),
      });
      res.end(`${req.url}`);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const shim = await startOllamaShim({
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
  });
  try {
    await fn(shim.url);
  } finally {
    await shim.close();
    upstream.closeAllConnections();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
}

test('shim forces thinking disabled on /v1/messages', () =>
  withShim(async (url) => {
    const r = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', thinking: { type: 'enabled', budget_tokens: 1024 } }),
    });
    const echoed = JSON.parse(Buffer.from(r.headers.get('x-body-b64') ?? '', 'base64').toString());
    assert.deepEqual(echoed.thinking, { type: 'disabled' });
    assert.equal(echoed.model, 'm');
  }));

test('shim passes GET and non-JSON POST bodies through byte-for-byte', () =>
  withShim(async (url) => {
    const g = await fetch(`${url}/api/version`);
    assert.equal(await g.text(), '/api/version');
    assert.equal(g.headers.get('x-method'), 'GET');
    assert.equal(g.headers.get('x-body-b64'), '');
    const raw = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x7b]);
    const r = await fetch(`${url}/v1/messages`, { method: 'POST', body: raw });
    assert.equal(r.headers.get('x-body-b64'), raw.toString('base64'));
    const t = await fetch(`${url}/v1/messages`, { method: 'POST', body: 'not json {' });
    assert.equal(Buffer.from(t.headers.get('x-body-b64') ?? '', 'base64').toString(), 'not json {');
  }));

test('shim streams SSE: first chunk arrives before upstream finishes', () =>
  withShim(async (url) => {
    const t0 = Date.now();
    const r = await fetch(`${url}/stream`);
    assert.equal(r.headers.get('content-type'), 'text/event-stream');
    const reader = (r.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    const tFirst = Date.now() - t0;
    assert.equal(new TextDecoder().decode(first.value), 'data: one\n\n');
    assert.ok(tFirst < 700, `first chunk took ${tFirst}ms`);
    let rest = '';
    for (;;) {
      const n = await reader.read();
      if (n.done) break;
      rest += new TextDecoder().decode(n.value);
    }
    assert.equal(rest, 'data: two\n\n');
  }));

function rawGet(url: string, headers: Record<string, string>): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: u.hostname, port: u.port, path: '/api/version', headers },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('shim rejects foreign Host and any Origin with 403', () =>
  withShim(async (url) => {
    assert.equal(await rawGet(url, { host: 'evil.example:80' }), 403);
    assert.equal(await rawGet(url, { origin: 'http://evil.example' }), 403);
    const port = new URL(url).port;
    assert.equal(await rawGet(url, { host: `localhost:${port}` }), 200);
  }));

test('shim answers 502 when upstream is down', async () => {
  const dead = await startOllamaShim({ upstream: 'http://127.0.0.1:1' });
  try {
    assert.equal((await fetch(`${dead.url}/x`)).status, 502);
  } finally {
    await dead.close();
  }
});
