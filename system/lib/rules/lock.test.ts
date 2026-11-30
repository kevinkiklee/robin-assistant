import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withFileLock } from './lock.ts';

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), 'robin-lock-'));
}

function makeStale(path: string, body = 'old-token'): void {
  writeFileSync(path, body);
  const old = (Date.now() - 120_000) / 1000;
  utimesSync(path, old, old);
}

test('withFileLock: the lock holds a token while held and is gone after', () => {
  const dir = freshDir();
  const target = join(dir, 'batch.json');
  let seen = '';
  withFileLock(target, () => {
    seen = readFileSync(`${target}.lock`, 'utf8');
  });
  assert.match(seen, /^\d+:[0-9a-f]{16,}$/, 'pid:token');
  assert.ok(!existsSync(`${target}.lock`));
});

test('withFileLock: release leaves a lock that is no longer ours', () => {
  const dir = freshDir();
  const target = join(dir, 'batch.json');
  withFileLock(target, () => {
    // Someone broke our lock as stale and took a fresh one.
    writeFileSync(`${target}.lock`, '4242:someone-else');
  });
  assert.equal(readFileSync(`${target}.lock`, 'utf8'), '4242:someone-else');
});

test('withFileLock: a stale lock is broken via a renamed aside file, nothing left over', () => {
  const dir = freshDir();
  const target = join(dir, 'batch.json');
  makeStale(`${target}.lock`);
  let ran = false;
  withFileLock(target, () => {
    ran = true;
  });
  assert.ok(ran);
  assert.deepEqual(readdirSync(dir), [], 'no lock and no .stale. aside file remain');
});

test('withFileLock: a fresh lock is never broken; the wait ends at the deadline', () => {
  const dir = freshDir();
  const target = join(dir, 'batch.json');
  writeFileSync(`${target}.lock`, '4242:busy');
  const t0 = Date.now();
  assert.throws(() => withFileLock(target, () => 1, 150), /lock busy/);
  assert.ok(Date.now() - t0 < 2_000);
  assert.equal(readFileSync(`${target}.lock`, 'utf8'), '4242:busy');
});

test('withFileLock: a lock path that cannot be stat-ed as a file still ends at the deadline', () => {
  const dir = freshDir();
  const target = join(dir, 'batch.json');
  // A directory at the lock path: open(wx) says EEXIST forever and it is not stale.
  mkdirSync(`${target}.lock`);
  assert.throws(() => withFileLock(target, () => 1, 150), /lock busy/);
});
