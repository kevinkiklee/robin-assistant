import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { AGY_RULE_FILE_TEXT, RULE_FILE_TEXT } from '../rule-file.ts';
import type { SecretWindow } from '../window.ts';
import { decideGuard, SOURCE_PATH_REASON } from './guard-policy.ts';
import type { HookInput } from './io.ts';

// Blind-window scripts run only as inline text hashed by the guard: a
// `sourcePath` file can be swapped between the guard's hash and the MCP
// server's read (a background watcher in an ordinary session is enough).

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const now = new Date('2026-01-01T00:01:00.000Z');
const fnSrc = 'async () => ({ found: false })';
const win: SecretWindow = {
  sessionId: 'c1',
  tabId: 3,
  provider: 'acme',
  name: 'ACME_KEY',
  scriptHashes: [sha(fnSrc)],
  clipboardHashAtArm: 'c1',
  openedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  status: 'open',
};
const evaluate = (input: Record<string, unknown>): HookInput => ({
  client: 'agy',
  session_id: 'c1',
  tool_name: 'mcp__chrome-devtools__evaluate_script',
  tool_input: { pageId: 3, ...input },
});

test('inline scripts: a sourcePath evaluate_script is refused with a clear reason', () => {
  for (const input of [
    { sourcePath: '/tmp/secret-scripts/copy-now.js' },
    { sourcePath: '/tmp/secret-scripts/copy-now.js', format: 'function' },
    { sourcePath: '/tmp/secret-scripts/copy-now.js', function: fnSrc },
    { filePath: '/tmp/x.js', function: fnSrc },
  ]) {
    const d = decideGuard(evaluate(input), win, now);
    assert.equal(d.decision, 'deny', JSON.stringify(input));
    assert.equal((d as { reason: string }).reason, SOURCE_PATH_REASON);
  }
  assert.match(SOURCE_PATH_REASON, /inline/);
  assert.match(SOURCE_PATH_REASON, /function/);
});

test('inline scripts: the approved inline function still runs; an unapproved one does not', () => {
  assert.deepEqual(decideGuard(evaluate({ function: fnSrc }), win, now), { decision: 'allow' });
  assert.equal(decideGuard(evaluate({ function: `${fnSrc} ` }), win, now).decision, 'deny');
});

test('inline scripts: the rule files no longer offer sourcePath', () => {
  for (const text of [RULE_FILE_TEXT, AGY_RULE_FILE_TEXT]) {
    assert.doesNotMatch(text, /sourcePath/);
  }
  assert.match(AGY_RULE_FILE_TEXT, /evaluate_script\(\{ pageId, function:/);
});
