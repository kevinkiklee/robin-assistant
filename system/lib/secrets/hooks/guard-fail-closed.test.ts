import assert from 'node:assert/strict';
import test from 'node:test';
import { failClosedReason } from './guard-policy.ts';

// The guard fails closed on any internal error. The message must say what
// actually failed, not blame `robin secret arm` for an unrelated call.

test('fail-closed: with no window, only an arm-recording failure mentions arm', () => {
  assert.match(failClosedReason(false, 'arm'), /could not record the arming session/);
  for (const stage of ['input', 'check', 'window'] as const) {
    const r = failClosedReason(false, stage);
    assert.doesNotMatch(r, /arm/i, stage);
    assert.match(r, /no secret window is open/i, stage);
    assert.match(r, /blocked/, stage);
  }
});

test('fail-closed: with a window open, the message names the failing step and the way out', () => {
  assert.equal(
    failClosedReason(true, 'window'),
    "Secret guard can't read the secret window, so this call is blocked. Run `robin secret abort` (as a bare command) to clear it.",
  );
  assert.match(failClosedReason(true, 'input'), /couldn't parse this tool call/);
  assert.match(failClosedReason(true, 'check'), /error checking this call/);
  for (const stage of ['input', 'check', 'window', 'arm'] as const) {
    assert.match(failClosedReason(true, stage), /robin secret abort/, stage);
  }
});
