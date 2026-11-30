import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkOfflineCwd, isOfflineNetwork, type NetworkPolicy } from './network-state.ts';

const net = (n: Partial<NetworkPolicy>) => n as NetworkPolicy;

test('offline mode is offline', () => {
  assert.equal(isOfflineNetwork(net({ mode: 'offline' })), true);
});
test('unreachable reason is offline, even among other reasons', () => {
  assert.equal(
    isOfflineNetwork(net({ mode: 'local-only', reason: 'quiet_hours+unreachable' })),
    true,
  );
});
test('quiet hours or metered alone are not offline', () => {
  assert.equal(isOfflineNetwork(net({ mode: 'local-only', reason: 'quiet_hours' })), false);
  assert.equal(isOfflineNetwork(net({ mode: 'online' })), false);
});

test('checkOfflineCwd: ok, missing, symlink, wrong mode', () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-cwd-'));
  const good = join(root, 'good');
  mkdirSync(good, { mode: 0o700 });
  chmodSync(good, 0o700);
  assert.deepEqual(checkOfflineCwd(good), { ok: true });
  const missing = checkOfflineCwd(join(root, 'nope'));
  assert.equal(missing.ok, false);
  const link = join(root, 'link');
  symlinkSync(good, link);
  const sym = checkOfflineCwd(link);
  assert.equal(sym.ok === false && /symlink/.test(sym.reason), true);
  const open = join(root, 'open');
  mkdirSync(open);
  chmodSync(open, 0o777);
  const mode = checkOfflineCwd(open);
  assert.equal(mode.ok === false && /writable/.test(mode.reason), true);
});
