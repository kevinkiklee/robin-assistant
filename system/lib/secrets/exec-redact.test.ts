import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { runExec } from './deliveries.ts';
import { REDACTED } from './hooks/redact-policy.ts';
import { setMaster } from './store.ts';

// Synthetic, and chosen so URL-encoding changes it (`/`, `+`, `=`).
const FAKE = 'fake/value+0001=demo-xyz';
const FAKE2 = 'fake-value-0002-other';

class Sink extends Writable {
  chunks: Buffer[] = [];
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.chunks.push(Buffer.from(chunk));
    cb();
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/** Runs a node child under `runExec` with FAKE (and FAKE2) injected; captures both streams. */
async function execNode(
  script: string,
): Promise<{ code: number; out: string; err: string; outChunks: number }> {
  const ud = mkdtempSync(join(tmpdir(), 'robin-exec-redact-'));
  setMaster(ud, 'FAKE_TEST_KEY', FAKE);
  setMaster(ud, 'FAKE_OTHER_KEY', FAKE2);
  const stdout = new Sink();
  const stderr = new Sink();
  const code = await runExec(
    ['FAKE_TEST_KEY', 'FAKE_OTHER_KEY'],
    [process.execPath, '-e', script],
    ud,
    { stdout, stderr },
  );
  return { code, out: stdout.text(), err: stderr.text(), outChunks: stdout.chunks.length };
}

function assertClean(s: string): void {
  assert.ok(!s.includes(FAKE), `raw value leaked: ${JSON.stringify(s)}`);
  assert.ok(!s.includes(FAKE2), `second value leaked: ${JSON.stringify(s)}`);
  for (const v of [FAKE, FAKE2]) {
    const b = Buffer.from(v);
    for (const enc of [b.toString('base64'), b.toString('base64url'), encodeURIComponent(v)]) {
      assert.ok(!s.includes(enc), `encoded value leaked: ${JSON.stringify(s)}`);
    }
  }
}

test('exec: a value printed whole is redacted on stdout and stderr, split preserved', async () => {
  const r = await execNode(
    'console.log("key=" + process.env.FAKE_TEST_KEY + " done");' +
      'console.error("err " + process.env.FAKE_OTHER_KEY);',
  );
  assert.equal(r.code, 0);
  assert.equal(r.out, `key=${REDACTED} done\n`);
  assert.equal(r.err, `err ${REDACTED}\n`);
});

test('exec: a value split across two writes is redacted', async () => {
  const r = await execNode(
    'const v = process.env.FAKE_TEST_KEY; const h = v.length >> 1;' +
      'process.stdout.write("a " + v.slice(0, h));' +
      'setTimeout(() => process.stdout.write(v.slice(h) + " b\\n"), 40);',
  );
  assertClean(r.out);
  assert.equal(r.out, `a ${REDACTED} b\n`);
});

test('exec: a value split across a long pause (past the idle flush) is still redacted', async () => {
  const r = await execNode(
    'const v = process.env.FAKE_TEST_KEY;' +
      'process.stdout.write("start\\n" + v.slice(0, 5));' +
      'setTimeout(() => process.stdout.write(v.slice(5) + "\\n"), 300);',
  );
  assertClean(r.out);
  assert.ok(!r.out.includes(FAKE.slice(0, 5)), JSON.stringify(r.out));
  assert.equal(r.out, `start\n${REDACTED}\n`);
});

test('exec: base64 and base64url forms are redacted, also when not 3-byte aligned', async () => {
  const r = await execNode(
    'const b = Buffer.from(process.env.FAKE_TEST_KEY);' +
      'console.log(b.toString("base64"));' +
      'console.log(b.toString("base64url"));' +
      'console.log(Buffer.from("u:" + process.env.FAKE_TEST_KEY).toString("base64"));' +
      'console.log(Buffer.from("usr:" + process.env.FAKE_OTHER_KEY).toString("base64"));',
  );
  assertClean(r.out);
  const lines = r.out.trimEnd().split('\n');
  assert.equal(lines.length, 4);
  for (const l of lines) assert.ok(l.includes(REDACTED), l);
  // Unaligned embeddings: no 16-char run of the encoded value survives.
  for (const pre of ['u:', 'usr:']) {
    const enc = Buffer.from(pre + (pre === 'u:' ? FAKE : FAKE2)).toString('base64');
    for (let i = 4; i + 16 <= enc.length - 4; i++) {
      assert.ok(!r.out.includes(enc.slice(i, i + 16)), `${pre} run ${enc.slice(i, i + 16)}`);
    }
  }
});

test('exec: URL-encoded forms (upper and lower hex, form encoding) are redacted', async () => {
  const r = await execNode(
    'const v = process.env.FAKE_TEST_KEY;' +
      'console.log("q=" + encodeURIComponent(v));' +
      'console.log("q=" + encodeURIComponent(v).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));' +
      'console.log(new URLSearchParams({ q: v }).toString());',
  );
  assertClean(r.out);
  assert.equal(r.out, `q=${REDACTED}\nq=${REDACTED}\nq=${REDACTED}\n`);
});

test('exec: normal output passes through byte-for-byte, and the exit code is kept', async () => {
  const r = await execNode(
    'process.stdout.write("plain line\\nh\\u00e9llo \\u2713 fake-value no secret\\n");' +
      'process.stderr.write("warn: something\\n");' +
      'process.exitCode = 7;',
  );
  assert.equal(r.code, 7);
  assert.equal(r.out, 'plain line\nhéllo ✓ fake-value no secret\n');
  assert.equal(r.err, 'warn: something\n');
});

test('exec: a large stream with values at chunk-straddling offsets is fully redacted', async () => {
  const r = await execNode(
    'const v = process.env.FAKE_TEST_KEY; let s = "";' +
      'for (let i = 0; i < 4000; i++) s += "x".repeat(i % 61) + v + "\\n";' +
      'process.stdout.write(s);',
  );
  assertClean(r.out);
  assert.equal(r.out.split(REDACTED).length - 1, 4000);
});

test('exec: a missing command exits 1 and prints no value', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-exec-redact-'));
  setMaster(ud, 'FAKE_TEST_KEY', FAKE);
  const stdout = new Sink();
  const stderr = new Sink();
  const code = await runExec(['FAKE_TEST_KEY'], ['/nonexistent/robin-test-cmd'], ud, {
    stdout,
    stderr,
  });
  assert.equal(code, 1);
  assertClean(stdout.text() + stderr.text());
});

test('StreamRedactor: a value fed one byte at a time, with idle drains between, never leaks', async () => {
  const { StreamRedactor } = await import('./exec-redact.ts');
  const r = new StreamRedactor([FAKE]);
  const input = Buffer.from(`pre ${FAKE} mid ${Buffer.from(FAKE).toString('base64')} end`);
  const out: Buffer[] = [];
  for (const byte of input) {
    out.push(r.push(Buffer.from([byte])));
    out.push(r.drainIdle());
  }
  out.push(r.flush());
  assert.equal(Buffer.concat(out).toString('utf8'), `pre ${REDACTED} mid ${REDACTED} end`);
});

test('exec: lowercase hex, uppercase hex and reversed copies are redacted', async () => {
  const r = await execNode(
    'const v = process.env.FAKE_TEST_KEY; const b = Buffer.from(v);' +
      'console.log("lo " + b.toString("hex"));' +
      'console.log("up " + b.toString("hex").toUpperCase());' +
      'console.log("rev " + [...v].reverse().join(""));' +
      'console.log("rev2 " + [...process.env.FAKE_OTHER_KEY].reverse().join(""));',
  );
  for (const v of [FAKE, FAKE2]) {
    const hex = Buffer.from(v).toString('hex');
    for (const f of [hex, hex.toUpperCase(), [...v].reverse().join('')]) {
      assert.ok(!r.out.includes(f), `leaked ${f}`);
    }
  }
  assert.equal(r.out, `lo ${REDACTED}\nup ${REDACTED}\nrev ${REDACTED}\nrev2 ${REDACTED}\n`);
});

// ── fix round: partial runs, short values, back-pressure, exit-based completion ──

test('exec: any run of 12+ consecutive characters of a value, and its upper-case, is redacted', async () => {
  const r = await execNode(
    'const v = process.env.FAKE_TEST_KEY;' +
      'console.log("a " + v.slice(0, 12) + " b");' + // exactly 12
      'console.log("c " + v.slice(3, 20) + " d");' + // 17, mid-value
      'console.log("e " + v.slice(5) + " f");' + // the tail
      'console.log("g " + v.toUpperCase() + " h");' +
      'console.log("i " + v.slice(2, 13) + " j");', // 11: below the run length, kept
  );
  assert.equal(
    r.out,
    `a ${REDACTED} b\nc ${REDACTED} d\ne ${REDACTED} f\ng ${REDACTED} h\ni ${FAKE.slice(2, 13)} j\n`,
  );
});

test('exec: a value shorter than 8 characters is redacted whole, its substrings are not, and stderr warns once', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-exec-redact-'));
  setMaster(ud, 'FAKE_SHORT_KEY', 'fk-0001');
  setMaster(ud, 'FAKE_TEST_KEY', FAKE);
  const stdout = new Sink();
  const stderr = new Sink();
  const code = await runExec(
    ['FAKE_SHORT_KEY', 'FAKE_TEST_KEY'],
    [
      process.execPath,
      '-e',
      'const v = process.env.FAKE_SHORT_KEY; console.log(v); console.log(v.slice(0, 5));',
    ],
    ud,
    { stdout, stderr },
  );
  assert.equal(code, 0);
  assert.equal(stdout.text(), `${REDACTED}\nfk-00\n`);
  const warns = stderr
    .text()
    .split('\n')
    .filter((l) => /shorter than 8/.test(l));
  assert.equal(warns.length, 1, stderr.text());
  assert.match(warns[0], /FAKE_SHORT_KEY/);
  assert.ok(!warns[0].includes('fk-0001'));
  assert.ok(!warns[0].includes('FAKE_TEST_KEY'));
});

class SlowSink extends Writable {
  bytes = 0;
  maxBuffered = 0;
  constructor() {
    super({ highWaterMark: 16 * 1024 });
  }
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.bytes += chunk.length;
    this.maxBuffered = Math.max(this.maxBuffered, this.writableLength);
    setTimeout(cb, 1);
  }
}

test('exec: a slow sink applies back-pressure, so buffered output stays bounded', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-exec-redact-'));
  setMaster(ud, 'FAKE_TEST_KEY', FAKE);
  const stdout = new SlowSink();
  const stderr = new Sink();
  const total = 32 * 1024 * 1024;
  const code = await runExec(
    ['FAKE_TEST_KEY'],
    [
      process.execPath,
      '-e',
      'const b = Buffer.alloc(1 << 20, 120); for (let i = 0; i < 32; i++) process.stdout.write(b);',
    ],
    ud,
    { stdout, stderr },
  );
  assert.equal(code, 0);
  assert.equal(stdout.bytes, total);
  // Sanity bound, not an exact figure: unbounded buffering would reach ~32 MB.
  assert.ok(stdout.maxBuffered < 4 * 1024 * 1024, `buffered ${stdout.maxBuffered} bytes`);
});

test('exec: completes on the child exit even when a detached grandchild holds the pipes', async () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-exec-redact-'));
  setMaster(ud, 'FAKE_TEST_KEY', FAKE);
  const stdout = new Sink();
  const stderr = new Sink();
  const started = Date.now();
  const code = await runExec(
    ['FAKE_TEST_KEY'],
    [
      process.execPath,
      '-e',
      'const { spawn } = require("node:child_process");' +
        'const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "inherit", detached: true });' +
        'g.unref(); console.log("gpid=" + g.pid); console.log("key " + process.env.FAKE_TEST_KEY);' +
        'process.exitCode = 4;',
    ],
    ud,
    { stdout, stderr },
  );
  const took = Date.now() - started;
  const gpid = Number(/gpid=(\d+)/.exec(stdout.text())?.[1]);
  if (gpid) {
    try {
      process.kill(gpid);
    } catch {
      // already gone
    }
  }
  assert.equal(code, 4);
  assert.ok(took < 3000, `took ${took} ms`);
  assert.ok(stdout.text().includes(`key ${REDACTED}\n`), stdout.text());
  assert.ok(!stdout.text().includes(FAKE));
});
