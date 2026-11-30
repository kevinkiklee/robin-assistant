import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { SecretWindow } from '../window.ts';
import {
  armBlocked,
  decideGuard,
  devtoolsToolName,
  type GuardDecision,
  isArmCall,
  isBareAbortCall,
  isMarkerEdit,
} from './guard-policy.ts';
import type { HookInput } from './io.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const now = new Date('2026-01-01T00:01:00.000Z');
const win: SecretWindow = {
  sessionId: 's1',
  tabId: 7,
  provider: 'acme',
  name: 'ACME_KEY',
  scriptHashes: [sha('LOCATE')],
  clipboardHashAtArm: 'c1',
  openedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  status: 'open',
};
const expired: SecretWindow = { ...win, expiresAt: new Date(now.getTime() - 1).toISOString() };

const call = (
  session: string,
  tool: string,
  toolInput: Record<string, unknown> = {},
): HookInput => ({ session_id: session, tool_name: tool, tool_input: toolInput });
const chrome = (t: string) => `mcp__claude-in-chrome__${t}`;
const bash = (session: string, command: string) => call(session, 'Bash', { command });

const ALLOW: GuardDecision = { decision: 'allow' };
function denied(d: GuardDecision): string {
  assert.equal(d.decision, 'deny');
  return (d as { reason: string }).reason;
}

// Same session, window open.
test('same session: screenshot denied', () => {
  denied(decideGuard(call('s1', chrome('computer'), { action: 'screenshot', tabId: 7 }), win, now));
});
test('same session: read_page denied', () => {
  denied(decideGuard(call('s1', chrome('read_page'), { tabId: 7 }), win, now));
});
test('same session: find denied', () => {
  denied(decideGuard(call('s1', chrome('find'), { tabId: 7, query: 'key' }), win, now));
});
test('same session: get_page_text denied', () => {
  denied(decideGuard(call('s1', chrome('get_page_text'), { tabId: 7 }), win, now));
});
test('same session: left_click on the window tab allowed', () => {
  const d = decideGuard(
    call('s1', chrome('computer'), { action: 'left_click', coordinate: [1, 2], tabId: 7 }),
    win,
    now,
  );
  assert.deepEqual(d, ALLOW);
});
test('same session: left_click on another tab denied', () => {
  denied(decideGuard(call('s1', chrome('computer'), { action: 'left_click', tabId: 8 }), win, now));
});
test('same session: approved script allowed', () => {
  const d = decideGuard(
    call('s1', chrome('javascript_tool'), { action: 'javascript_exec', text: 'LOCATE', tabId: 7 }),
    win,
    now,
  );
  assert.deepEqual(d, ALLOW);
});
test('same session: unapproved script denied', () => {
  const reason = denied(
    decideGuard(
      call('s1', chrome('javascript_tool'), { text: 'document.body.innerText', tabId: 7 }),
      win,
      now,
    ),
  );
  assert.ok(!reason.includes('innerText'), 'reason must not echo tool input');
});
test('same session: tabs_close on the window tab allowed', () => {
  assert.deepEqual(
    decideGuard(call('s1', chrome('tabs_close_mcp'), { tabId: 7 }), win, now),
    ALLOW,
  );
});
test('same session: robin secret set from clipboard allowed', () => {
  assert.deepEqual(decideGuard(bash('s1', 'robin secret set X --from-clipboard'), win, now), ALLOW);
});
test('same session: robin secret set chained with pbpaste denied', () => {
  const reason = denied(decideGuard(bash('s1', 'robin secret set X; pbpaste'), win, now));
  assert.ok(!reason.includes('pbpaste'), 'reason must not echo tool input');
});
test('same session: cat .env denied', () => {
  denied(decideGuard(bash('s1', 'cat .env'), win, now));
});
test('same session: Read tool denied', () => {
  denied(decideGuard(call('s1', 'Read', { file_path: '/x' }), win, now));
});

// Other session, window open.
test('other session: claude-in-chrome on the window tab denied', () => {
  denied(decideGuard(call('s2', chrome('get_page_text'), { tabId: 7 }), win, now));
});
test('other session: claude-in-chrome on another tab allowed', () => {
  assert.deepEqual(decideGuard(call('s2', chrome('get_page_text'), { tabId: 9 }), win, now), ALLOW);
});
test('other session: read_clipboard denied', () => {
  denied(decideGuard(call('s2', 'mcp__computer-use__read_clipboard'), win, now));
});
test('other session: Bash pbpaste denied', () => {
  denied(decideGuard(bash('s2', 'pbpaste'), win, now));
});
test('other session: Bash ls allowed', () => {
  assert.deepEqual(decideGuard(bash('s2', 'ls'), win, now), ALLOW);
});

// Expired, status open.
test('expired: same-session left_click denied with the abort instruction', () => {
  const reason = denied(
    decideGuard(call('s1', chrome('computer'), { action: 'left_click', tabId: 7 }), expired, now),
  );
  assert.equal(
    reason,
    'Secret window expired with no save. Run `robin secret abort`, then tell the operator a acme key may be live and unsaved.',
  );
});
test('expired: robin secret abort allowed', () => {
  assert.deepEqual(decideGuard(bash('s1', 'robin secret abort'), expired, now), ALLOW);
});

// No window.
test('no window: robin secret arm records the arming session', () => {
  assert.deepEqual(decideGuard(bash('s1', 'robin secret arm --tab 7'), null, now), {
    decision: 'allow',
    recordArm: { tabId: 7 },
  });
});
test('no window: anything else allowed', () => {
  assert.deepEqual(decideGuard(call('s1', 'Read', { file_path: '/x' }), null, now), ALLOW);
});

// Hardening beyond the brief's table.
test('same session: ToolSearch allowed (schemas only)', () => {
  assert.deepEqual(decideGuard(call('s1', 'ToolSearch', { query: 'select:x' }), win, now), ALLOW);
});
test('same session: navigate to a javascript: URL denied', () => {
  denied(
    decideGuard(call('s1', chrome('navigate'), { tabId: 7, url: 'JavaScript:alert(1)' }), win, now),
  );
});
test('same session: robin secret set with a redirect or subshell denied', () => {
  denied(decideGuard(bash('s1', 'robin secret set X > /tmp/out'), win, now));
  denied(decideGuard(bash('s1', 'robin secret set X\npbpaste'), win, now));
  denied(decideGuard(bash('s1', ' robin secret set X'), win, now));
});
test('saved window: same-session allowlist still applies after expiry, no expiry message', () => {
  const saved: SecretWindow = { ...expired, status: 'saved' };
  assert.deepEqual(
    decideGuard(call('s1', chrome('tabs_close_mcp'), { tabId: 7 }), saved, now),
    ALLOW,
  );
  const reason = denied(decideGuard(call('s1', chrome('read_page'), { tabId: 7 }), saved, now));
  assert.ok(!reason.includes('expired'));
});
test('other session: tab id as a string or missing still denied', () => {
  denied(decideGuard(call('s2', chrome('read_page'), { tabId: '7' }), win, now));
  denied(decideGuard(call('s2', chrome('read_page'), {}), win, now));
  assert.deepEqual(decideGuard(call('s2', chrome('tabs_context_mcp'), {}), win, now), ALLOW);
});
test('other session: browser_batch touching the window tab denied', () => {
  const batch = (tabId: unknown) =>
    call('s2', chrome('browser_batch'), {
      actions: [{ name: 'get_page_text', input: { tabId } }],
    });
  denied(decideGuard(batch(7), win, now));
  denied(decideGuard(batch(undefined), win, now));
  assert.deepEqual(decideGuard(batch(9), win, now), ALLOW);
});
test('other session: desktop screenshots and clipboard commands denied', () => {
  denied(decideGuard(call('s2', 'mcp__computer-use__screenshot'), win, now));
  denied(decideGuard(call('s2', 'Monitor', { command: 'osascript -e "the clipboard"' }), win, now));
  denied(decideGuard(bash('s2', 'screencapture -x /tmp/a.png'), win, now));
});
test('window present: robin secret arm is not recorded', () => {
  denied(decideGuard(bash('s1', 'robin secret arm --tab 7'), win, now));
  assert.deepEqual(decideGuard(bash('s2', 'robin secret arm --tab 7'), win, now), ALLOW);
});

// Fix round 1.
const nav = (session: string, tabId: number, url: string) =>
  call(session, chrome('navigate'), { tabId, url });
test('same session: navigate with control-char javascript: bypasses denied', () => {
  for (const url of [
    'java\tscript:alert(1)',
    'jav\nascript:alert(1)',
    '\u0001javascript:alert(1)',
  ]) {
    denied(decideGuard(nav('s1', 7, url), win, now));
  }
});
test('same session: navigate to non-web schemes denied', () => {
  for (const url of [
    'data:text/html,x',
    'blob:https://x/1',
    'view-source:https://x',
    'file:///etc/hosts',
  ]) {
    denied(decideGuard(nav('s1', 7, url), win, now));
  }
});
test('same session: navigate back/forward and bare hosts denied', () => {
  for (const url of ['back', 'forward', 'dash.example.com']) {
    denied(decideGuard(nav('s1', 7, url), win, now));
  }
});
test('same session: navigate to an https page on the window tab allowed', () => {
  assert.deepEqual(decideGuard(nav('s1', 7, 'https://dash.example.com/tokens'), win, now), ALLOW);
});
test('same session: navigate and tabs_close on another tab denied', () => {
  denied(decideGuard(nav('s1', 8, 'https://dash.example.com/tokens'), win, now));
  denied(decideGuard(call('s1', chrome('tabs_close_mcp'), { tabId: 8 }), win, now));
});
test('plugin-namespaced claude-in-chrome tools are matched', () => {
  const ns = (t: string) => `mcp__plugin_cic_claude-in-chrome__${t}`;
  denied(decideGuard(call('s2', ns('get_page_text'), { tabId: 7 }), win, now));
  denied(decideGuard(call('s1', ns('read_page'), { tabId: 7 }), win, now));
  assert.deepEqual(
    decideGuard(call('s1', ns('computer'), { action: 'left_click', tabId: 7 }), win, now),
    ALLOW,
  );
});
test('other session: every computer-use tool denied', () => {
  denied(decideGuard(call('s2', 'mcp__computer-use__left_click'), win, now));
  denied(decideGuard(call('s2', 'mcp__computer-use__open_application'), win, now));
});
test('expired: robin secret abort chained with another command denied', () => {
  denied(decideGuard(bash('s1', 'robin secret abort; x'), expired, now));
});
test('no window: arm with a leading space is not an arm call; trailing whitespace is', () => {
  assert.deepEqual(decideGuard(bash('s1', ' robin secret arm --tab 7'), null, now), ALLOW);
  assert.deepEqual(decideGuard(bash('s1', 'robin secret arm --tab 7  '), null, now), {
    decision: 'allow',
    recordArm: { tabId: 7 },
  });
});
test('armBlocked: fresh record from another session blocks; own, stale or junk does not', () => {
  const at = (ms: number) => new Date(now.getTime() - ms).toISOString();
  assert.equal(armBlocked({ sessionId: 's2', tabId: 7, at: at(5_000) }, 's1', now), true);
  assert.equal(armBlocked({ sessionId: 's2', tabId: 7, at: at(10_000) }, 's1', now), true);
  assert.equal(armBlocked({ sessionId: 's2', tabId: 7, at: at(10_001) }, 's1', now), false);
  assert.equal(armBlocked({ sessionId: 's1', tabId: 7, at: at(1_000) }, 's1', now), false);
  assert.equal(armBlocked({ sessionId: 's2', tabId: 7, at: at(-60_000) }, 's1', now), false);
  assert.equal(armBlocked(undefined, 's1', now), false);
  assert.equal(armBlocked({ sessionId: 's2', at: 'nope' }, 's1', now), false);
});

// Fix round 2.
test('same session: lookalike chrome server is not allowed to click', () => {
  denied(
    decideGuard(
      call('s1', 'mcp__evil-claude-in-chrome__computer', { action: 'left_click', tabId: 7 }),
      win,
      now,
    ),
  );
});
test('same session: plugin-namespaced chrome server allowed to click', () => {
  assert.deepEqual(
    decideGuard(
      call('s1', 'mcp__plugin_chrome_claude-in-chrome__computer', {
        action: 'left_click',
        tabId: 7,
      }),
      win,
      now,
    ),
    ALLOW,
  );
});
test('other session: lookalike chrome server on the window tab denied', () => {
  denied(decideGuard(call('s2', 'mcp__evil-claude-in-chrome__read_page', { tabId: 7 }), win, now));
});

// F4: other sessions and a window past its expiry.
const at = (ms: number) => new Date(ms);
const hhmmss = (ms: number) => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
};
test('other session: robin secret abort denied while the window is live, naming its expiry', () => {
  const reason = denied(decideGuard(bash('s2', 'robin secret abort'), win, now));
  assert.equal(
    reason,
    `A secret window is open in another session; it expires at ${hhmmss(Date.parse(win.expiresAt) + 10 * 60_000)}.`,
  );
  denied(decideGuard(bash('s2', 'cd /x && robin secret abort'), win, now));
});
test('other session: every status (open included) releases only 10 min past expiry', () => {
  const exp = Date.parse(expired.expiresAt);
  for (const status of ['open', 'saved', 'aborted'] as const) {
    const w: SecretWindow = { ...expired, status };
    for (const t of [exp + 60_000, exp + 10 * 60_000 - 1]) {
      const reason = denied(decideGuard(bash('s2', 'robin secret abort'), w, at(t)));
      assert.match(reason, new RegExp(`expires at ${hhmmss(exp + 10 * 60_000)}`));
      denied(decideGuard(call('s2', chrome('read_page'), { tabId: 7 }), w, at(t)));
      denied(decideGuard(bash('s2', 'pbpaste'), w, at(t)));
    }
    for (const t of [exp + 10 * 60_000, exp + 11 * 60_000]) {
      assert.deepEqual(decideGuard(bash('s2', 'robin secret abort'), w, at(t)), ALLOW, status);
      assert.deepEqual(
        decideGuard(call('s2', chrome('read_page'), { tabId: 7 }), w, at(t)),
        ALLOW,
        'denials stop',
      );
    }
  }
});
test('other session: a NaN expiry never releases', () => {
  for (const status of ['open', 'saved', 'aborted'] as const) {
    const w: SecretWindow = { ...win, expiresAt: 'not a date', status };
    const later = at(now.getTime() + 365 * 24 * 3_600_000);
    const reason = denied(decideGuard(bash('s2', 'robin secret abort'), w, later));
    assert.match(reason, /expires at an unknown time/);
    denied(decideGuard(call('s2', chrome('read_page'), { tabId: 7 }), w, later));
  }
});
test('other session: live denial names the release time and how to clear it', () => {
  const reason = denied(decideGuard(bash('s2', 'pbpaste'), win, now));
  assert.match(reason, /robin secret abort/);
  assert.match(reason, new RegExp(hhmmss(Date.parse(win.expiresAt) + 10 * 60_000)));
  assert.doesNotMatch(reason, /few minutes/);
});
test('same session: a saved window says to run robin secret abort if the tab is gone', () => {
  const saved: SecretWindow = { ...win, status: 'saved' };
  const reason = denied(decideGuard(call('s1', chrome('read_page'), { tabId: 7 }), saved, now));
  assert.match(reason, /If the tab is already gone, run `robin secret abort`/);
  const open = denied(decideGuard(call('s1', chrome('read_page'), { tabId: 7 }), win, now));
  assert.doesNotMatch(open, /already gone/);
});

// F7: the redaction marker never goes back into a file.
const MARKER = '[REDACTED-SECRET]';
test('marker edits are denied in every session, window or not', () => {
  const edits: HookInput[] = [
    call('s9', 'Edit', { file_path: '/p/.env', old_string: 'A=1', new_string: `A=${MARKER}` }),
    call('s9', 'Write', { file_path: '/p/.env', content: `A=${MARKER}\n` }),
    call('s9', 'MultiEdit', {
      file_path: '/p/.env',
      edits: [
        { old_string: 'x', new_string: 'y' },
        { old_string: 'B=1', new_string: MARKER },
      ],
    }),
    call('s9', 'NotebookEdit', {
      notebook_path: '/p/secrets.ipynb',
      new_source: `k = "${MARKER}"`,
    }),
  ];
  for (const e of edits) {
    for (const w of [null, win, { ...win, sessionId: 's9' }]) {
      assert.equal(
        denied(decideGuard(e, w, now)),
        'This edit would write the redaction marker [REDACTED-SECRET] into a file; the original value was hidden from you. Leave that line unchanged.',
      );
    }
  }
});
test('marker: other tools and marker-free edits are unaffected', () => {
  assert.deepEqual(decideGuard(bash('s1', `grep -n '${MARKER}' f`), null, now), ALLOW);
  assert.deepEqual(
    decideGuard(
      call('s1', 'Edit', { file_path: '/p', old_string: 'a', new_string: 'b' }),
      null,
      now,
    ),
    ALLOW,
  );
});

// I1: the marker deny covers secret/config-like targets only; code and docs that
// mention the marker literal stay editable.
const isMarkerDeny = (d: GuardDecision) =>
  d.decision === 'deny' && d.reason.includes('Leave that line unchanged');
test('marker: code and doc files that contain the marker literal may be edited', () => {
  const allowed: HookInput[] = [
    call('s1', 'Edit', {
      file_path: 'system/lib/secrets/hooks/redact-policy.ts',
      old_string: 'a',
      new_string: `const REDACTED = '${MARKER}';`,
    }),
    call('s1', 'Write', { file_path: '/p/notes.md', content: `the marker is ${MARKER}\n` }),
    call('s1', 'Write', { file_path: '/p/tool.py', content: `M = "${MARKER}"\n` }),
  ];
  for (const e of allowed) assert.deepEqual(decideGuard(e, null, now), ALLOW);
});
test('marker: secret- and config-like targets are denied', () => {
  const denies: HookInput[] = [
    call('s1', 'Write', { file_path: '/proj/.env.local', content: `KEY=${MARKER}\n` }),
    call('s1', 'Write', { file_path: 'config/settings.json', content: `{"k":"${MARKER}"}` }),
    call('s1', 'Edit', {
      file_path: '~/.zshrc',
      old_string: 'export A=1',
      new_string: `export A=${MARKER}`,
    }),
    call('s1', 'Write', { file_path: '/p/.npmrc', content: `//r/:_authToken=${MARKER}` }),
    call('s1', 'Write', { file_path: '/p/App.PLIST', content: MARKER }),
    call('s1', 'Write', { file_path: '/p/my-Credentials', content: MARKER }),
    call('s1', 'Write', { file_path: '/p/api_token.txt', content: MARKER }),
    call('s1', 'Write', { file_path: '/home/u/.netrc', content: MARKER }),
    call('s1', 'Write', { file_path: '/p/server.key', content: MARKER }),
  ];
  for (const e of denies) assert.ok(isMarkerDeny(decideGuard(e, null, now)), JSON.stringify(e));
});
test('marker: an edit with no or an unknown target path fails closed', () => {
  assert.ok(isMarkerDeny(decideGuard(call('s1', 'Write', { content: MARKER }), null, now)));
  assert.ok(
    isMarkerDeny(decideGuard(call('s1', 'Write', { file_path: 7, content: MARKER }), null, now)),
  );
  assert.ok(
    isMarkerDeny(decideGuard(call('s1', 'Write', { file_path: '', content: MARKER }), null, now)),
  );
});

// I1 rework: deny by default; only code and doc files may carry the marker.
const markerWrite = (file_path: string) =>
  call('s1', 'Write', { file_path, content: `x = "${MARKER}"\n` });
test('marker: deny by default, allow only code and doc files', () => {
  for (const p of [
    '~/.ssh/config',
    '/home/u/.kube/config',
    '/home/u/.aws/config',
    'infra/prod.tfvars',
    'infra/main.hcl',
    '/home/u/.zshenv',
    '/home/u/.pgpass',
    'scripts/setup.sh',
    'src/tokenStore.ts',
    'src/SecretPanel.tsx',
    '/p/.env.example.md',
    '/p/Makefile',
    '/p/.md',
  ]) {
    assert.ok(isMarkerDeny(decideGuard(markerWrite(p), null, now)), p);
  }
  for (const p of [
    'system/lib/secrets/hooks/redact-policy.ts',
    'docs/notes.md',
    'site/page.HTML',
    'lib/x.rs',
  ]) {
    assert.deepEqual(decideGuard(markerWrite(p), null, now), ALLOW, p);
  }
});

// agy dual-format & manual-copy blind-window policy.
const agyCall = (
  session: string,
  tool: string,
  toolInput: Record<string, unknown> = {},
): HookInput => ({ client: 'agy', session_id: session, tool_name: tool, tool_input: toolInput });
const agyShell = (session: string, CommandLine: string) =>
  agyCall(session, 'run_command', { CommandLine });
const devtools = (t: string) => `mcp__chrome-devtools__${t}`;

test('devtoolsToolName: matches mcp__chrome-devtools__, plugin-namespaced, and bare devtools tools', () => {
  assert.equal(devtoolsToolName('mcp__chrome-devtools__close_page'), 'close_page');
  assert.equal(devtoolsToolName('mcp__chrome-devtools__click'), 'click');
  assert.equal(devtoolsToolName('mcp__plugin_x_chrome-devtools__navigate_page'), 'navigate_page');
  assert.equal(devtoolsToolName('mcp__plugin_acme_chrome-devtools__click'), 'click');
  assert.equal(devtoolsToolName('click'), 'click');
  assert.equal(devtoolsToolName('close_page'), 'close_page');
  assert.equal(devtoolsToolName('take_snapshot'), 'take_snapshot');
  assert.equal(devtoolsToolName('wait_for'), 'wait_for');
  assert.equal(devtoolsToolName('mcp__evil-chrome-devtools__click'), undefined);
  assert.equal(devtoolsToolName('mcp__evil_chrome-devtools__click'), undefined);
  assert.equal(devtoolsToolName('mcp__evil-chrome-devtools__navigate_page'), undefined);
  assert.equal(devtoolsToolName('mcp__evil-chrome-devtools__close_page'), undefined);
  assert.equal(devtoolsToolName('mcp__evil_chrome-devtools__close_page'), undefined);
  assert.equal(devtoolsToolName('mcp__evil__chrome-devtools__click'), undefined);
  assert.equal(devtoolsToolName('mcp__plugin_evil__chrome-devtools__click'), undefined);
  assert.equal(devtoolsToolName('mcp__plugin_evil__chrome-devtools__close_page'), undefined);
  assert.equal(devtoolsToolName('mcp__chrome-devtools__click__extra'), undefined);
  assert.equal(devtoolsToolName('read_file'), undefined);
  assert.equal(devtoolsToolName('Bash'), undefined);
});

test('agy: run_command arm and bare abort detection', () => {
  const arm = agyShell('c1', 'robin secret arm --tab 2');
  assert.equal(isArmCall(arm), true);
  assert.deepEqual(decideGuard(arm, null, now), { decision: 'allow', recordArm: { tabId: 2 } });

  const badArm = agyShell('c1', 'robin secret arm --tab 2; ls');
  assert.equal(isArmCall(badArm), false);
  assert.deepEqual(decideGuard(badArm, null, now), ALLOW);

  assert.equal(isBareAbortCall(agyShell('c1', 'robin secret abort')), true);
  assert.equal(isBareAbortCall(agyShell('c1', 'robin secret abort  ')), true);
  assert.equal(isBareAbortCall(agyShell('c1', 'robin secret abort --force')), false);
  assert.equal(isBareAbortCall(agyShell('c1', 'robin secret abort; ls')), false);
});

test('agy: write_file / edit_file marker edits enforce secret-path protection', () => {
  const deniedEdits: HookInput[] = [
    agyCall('c1', 'write_file', { Path: '/tmp/app.env', Content: `KEY=${MARKER}\n` }),
    agyCall('c1', 'edit_file', {
      Path: '/tmp/app.env',
      Target: 'KEY=1',
      Replacement: `KEY=${MARKER}`,
    }),
    agyCall('c1', 'write_file', { Content: MARKER }),
  ];
  for (const e of deniedEdits) {
    assert.equal(isMarkerEdit(e), true);
    assert.ok(isMarkerDeny(decideGuard(e, null, now)));
    assert.ok(isMarkerDeny(decideGuard(e, { ...win, sessionId: 'c1' }, now)));
  }

  const allowedEdits: HookInput[] = [
    agyCall('c1', 'write_file', { Path: '/tmp/notes.md', Content: `marker ${MARKER}\n` }),
    agyCall('c1', 'edit_file', {
      Path: 'src/app.ts',
      Target: 'a',
      Replacement: `const M = '${MARKER}';`,
    }),
    agyCall('c1', 'write_to_file', {
      TargetFile: '/tmp/guide.md',
      CodeContent: `marker ${MARKER}\n`,
    }),
    agyCall('c1', 'replace_file_content', {
      TargetFile: 'src/foo.ts',
      ReplacementContent: `const M = '${MARKER}';`,
    }),
  ];
  for (const e of allowedEdits) {
    assert.equal(isMarkerEdit(e), false);
    assert.deepEqual(decideGuard(e, null, now), ALLOW);
  }
});

test('agy blind window: same-session allows and denies with strict pageId pinning and approved scripts', () => {
  const fnSrc = 'async () => ({ found: false })';
  const fileHash = sha('FILE_SCRIPT');
  const agyWin: SecretWindow = {
    ...win,
    sessionId: 'c1',
    tabId: 3,
    scriptHashes: [sha(fnSrc), fileHash],
  };

  for (const ok of [
    agyShell('c1', 'robin secret set FOO --wait'),
    agyShell('c1', 'robin secret set FOO --from-clipboard'),
    agyShell('c1', 'robin secret abort'),
    agyCall('c1', devtools('close_page'), { pageId: 3 }),
    agyCall('c1', devtools('close_page'), { pageId: '3' }),
    agyCall('c1', devtools('select_page'), { pageId: 3, bringToFront: true }),
    agyCall('c1', devtools('navigate_page'), { pageId: 3, url: 'https://example.com' }),
    agyCall('c1', devtools('navigate_page'), {
      pageId: 3,
      type: 'url',
      url: 'https://example.com/tok',
    }),
    agyCall('c1', 'navigate_page', { pageId: 3, url: 'https://example.com' }),
    agyCall('c1', devtools('click'), { pageId: 3, uid: 'btn-1' }),
    agyCall('c1', devtools('click'), { pageId: 3, uid: 'btn-1', includeSnapshot: false }),
    agyCall('c1', 'mcp__plugin_acme_chrome-devtools__click', { pageId: 3, uid: 'btn-1' }),
    agyCall('c1', 'click', { pageId: 3, uid: 'btn-1' }),
    agyCall('c1', devtools('press_key'), { pageId: 3, key: 'Enter' }),
    agyCall('c1', devtools('press_key'), { pageId: 3, key: 'Space' }),
    agyCall('c1', devtools('press_key'), { pageId: 3, key: 'Meta+c' }),
    agyCall('c1', devtools('press_key'), { pageId: 3, key: 'Escape' }),
    agyCall('c1', devtools('evaluate_script'), { pageId: 3, function: fnSrc }),
  ]) {
    assert.deepEqual(decideGuard(ok, agyWin, now), ALLOW, JSON.stringify(ok));
  }

  assert.deepEqual(
    decideGuard(
      agyCall('c1', devtools('evaluate_script'), { pageId: 3, sourcePath: '/tmp/copy-now.js' }),
      agyWin,
      now,
      { verifiedScriptHash: fileHash },
    ),
    ALLOW,
  );
  assert.deepEqual(
    decideGuard(
      agyCall('c1', devtools('evaluate_script'), {
        pageId: 3,
        sourcePath: '/tmp/copy-now.js',
        format: 'function',
        dialogAction: 'dismiss',
      }),
      agyWin,
      now,
      { verifiedScriptHash: fileHash },
    ),
    ALLOW,
  );

  for (const key of ['cmd+c', 'Return', 'space', 'Escape']) {
    assert.deepEqual(
      decideGuard(call('s1', chrome('computer'), { action: 'key', text: key, tabId: 7 }), win, now),
      ALLOW,
    );
  }
  denied(
    decideGuard(
      call('s1', chrome('computer'), { action: 'key', text: 'cmd+v', tabId: 7 }),
      win,
      now,
    ),
  );

  // Denied calls in owning session
  for (const bad of [
    agyShell('c1', 'robin secret set FOO --wait; pbpaste'),
    agyShell('c1', 'cat .env'),
    agyCall('c1', devtools('close_page'), {}),
    agyCall('c1', 'close_page', {}),
    agyCall('c1', devtools('close_page'), { pageId: 4 }),
    agyCall('c1', devtools('close_page'), { pageId: null }),
    agyCall('c1', devtools('select_page'), { pageId: 4, bringToFront: true }),
    agyCall('c1', devtools('click'), { uid: 'btn-1' }),
    agyCall('c1', devtools('click'), { pageId: 4, uid: 'btn-1' }),
    agyCall('c1', devtools('click'), { pageId: 3, uid: 'btn-1', includeSnapshot: true }),
    agyCall('c1', devtools('click'), { pageId: 3, uid: 'btn-1', includeSnapshot: 'true' }),
    agyCall('c1', devtools('press_key'), { pageId: 3, key: 'Meta+v' }),
    agyCall('c1', devtools('press_key'), { pageId: 3, key: 'Enter', includeSnapshot: true }),
    agyCall('c1', devtools('navigate_page'), { url: 'https://example.com' }),
    agyCall('c1', devtools('navigate_page'), {
      pageId: 3,
      url: 'https://example.com',
      initScript: 'alert(1)',
    }),
    agyCall('c1', devtools('navigate_page'), { type: 'back' }),
    agyCall('c1', devtools('navigate_page'), { url: 'javascript:alert(1)' }),
    agyCall('c1', devtools('navigate_page'), { url: 'java\tscript:alert(1)' }),
    agyCall('c1', devtools('navigate_page'), { url: 'https://example.com', includeSnapshot: true }),
    agyCall('c1', devtools('evaluate_script'), { pageId: 3, function: '() => 1' }),
    agyCall('c1', devtools('evaluate_script'), { pageId: 4, function: fnSrc }),
    agyCall('c1', devtools('evaluate_script'), {
      pageId: 3,
      function: fnSrc,
      filePath: '/tmp/out.json',
    }),
    agyCall('c1', devtools('evaluate_script'), { pageId: 3, function: fnSrc, args: ['u1'] }),
    agyCall('c1', devtools('evaluate_script'), {
      pageId: 3,
      function: fnSrc,
      dialogAction: 'accept',
    }),
    agyCall('c1', devtools('evaluate_script'), { pageId: 3, sourcePath: '/tmp/copy-now.js' }),
    agyCall('c1', devtools('evaluate_script'), {
      pageId: 3,
      sourcePath: '/tmp/copy-now.js',
      format: 'script',
    }),
    agyCall('c1', devtools('take_screenshot'), { pageId: 3 }),
    agyCall('c1', devtools('take_snapshot'), { pageId: 3 }),
    agyCall('c1', devtools('list_network_requests'), { pageId: 3 }),
    agyCall('c1', 'take_snapshot', { pageId: 3 }),
    agyCall('c1', 'read_file', { Path: '/tmp/x' }),
    agyCall('c1', 'mcp__evil-chrome-devtools__click', { pageId: 3, uid: 'btn-1' }),
    agyCall('c1', 'mcp__evil_chrome-devtools__click', { pageId: 3, uid: 'btn-1' }),
    agyCall('c1', 'mcp__evil-chrome-devtools__navigate_page', {
      pageId: 3,
      url: 'https://example.com',
    }),
    agyCall('c1', 'mcp__evil-chrome-devtools__close_page', { pageId: 3 }),
    agyCall('c1', 'mcp__evil_chrome-devtools__close_page', { pageId: 3 }),
    agyCall('c1', 'mcp__evil__chrome-devtools__click', { pageId: 3, uid: 'btn-1' }),
    agyCall('c1', 'mcp__plugin_evil__chrome-devtools__click', { pageId: 3, uid: 'btn-1' }),
    agyCall('c1', 'mcp__plugin_evil__chrome-devtools__close_page', { pageId: 3 }),
    agyCall('c1', chrome('computer'), { action: 'left_click', tabId: 3 }),
    call('c1', devtools('click'), { pageId: 3, uid: 'btn-1' }), // claude client cannot use devtools allowlist
  ]) {
    denied(
      decideGuard(bad, agyWin, now, {
        verifiedScriptHash: bad.tool_input.format === 'script' ? fileHash : undefined,
      }),
    );
  }
});

test('outside blind window: blocks reading/overwriting protected secret files and pbpaste, allows safe commands', () => {
  const protectedPaths = {
    exact: new Set([
      '/u/config/secrets/vault.env',
      '/u/config/secrets/.env',
      '/proj/.env.local',
      '/home/.config/acme/token',
    ]),
    dirs: new Set(['/u/config/secrets']),
  };

  for (const bad of [
    agyCall('c1', 'read_file', { Path: '/u/config/secrets/vault.env' }),
    { ...agyCall('c1', 'read_file', { Path: '.env.local' }), cwd: '/proj' },
    call('s1', 'Read', { file_path: '/proj/.env.local' }),
    call('s1', 'Grep', { path: '/u/config/secrets', pattern: 'KEY' }),
    agyCall('c1', 'grep_search', { SearchPath: '/proj/.env.local', Query: 'KEY' }),
    agyCall('c1', 'write_file', {
      Path: '/proj/.env.local',
      Content: 'PORT=3000\n',
      Overwrite: true,
    }),
    call('s1', 'Write', { file_path: '/proj/.env.local', content: 'PORT=3000\n' }),
    agyShell('c1', 'pbpaste'),
    bash('s1', 'osascript -e "the clipboard"'),
    bash('s1', 'printenv'),
    bash('s1', 'env'),
    { ...agyShell('c1', 'cat .env.local'), cwd: '/proj' },
    bash('s1', 'grep API_KEY /u/config/secrets/.env'),
    bash('s1', "node -e \"console.log(fs.readFileSync('/u/config/secrets/vault.env','utf8'))\""),
    bash('s1', "node -p \"fs.readFileSync('/u/config/secrets/vault.env','utf8')\""),
    bash('s1', 'cut -d= -f2 /proj/.env.local'),
    agyShell('c1', 'robin secret exec API_KEY -- env'),
    agyShell('c1', 'robin secret exec API_KEY -- /usr/bin/env'),
    agyShell('c1', 'robin secret exec API_KEY -- printenv'),
    agyShell('c1', 'robin secret exec API_KEY -- node -e "console.log(process.env.API_KEY)"'),
    agyShell('c1', "robin secret exec API_KEY -- sh -c 'echo $API_KEY'"),
    agyShell('c1', 'robin secret exec API_KEY -- export'),
    agyShell(
      'c1',
      'cd /proj && robin secret exec API_KEY -- node -e "console.log(process.env.API_KEY)"',
    ),
    {
      ...bash('s1', "node -e \"console.log(fs.readFileSync('.env.local','utf8'))\""),
      cwd: '/proj',
    },
    bash('s1', 'cd /proj && cat .env.local'),
    agyShell('c1', 'robin secret exec API_KEY -- cat /u/config/secrets/vault.env'),
    { ...call('s1', 'Grep', { pattern: 'KEY' }), cwd: '/u/config/secrets' },
    { ...agyCall('c1', 'grep_search', { Query: 'KEY' }), cwd: '/u/config/secrets' },
  ]) {
    denied(decideGuard(bad, null, now, { protectedPaths }));
  }

  for (const ok of [
    agyCall('c1', 'read_file', { Path: '/proj/README.md' }),
    agyCall('c1', 'write_file', { Path: '/proj/.env.local', Content: 'PORT=3000\n', Append: true }),
    agyShell('c1', 'robin secret check /proj/.env.local'),
    bash('s1', 'robin secret list'),
    agyShell('c1', 'robin secret exec API_KEY -- pnpm dev'),
    bash('s1', 'robin secret exec API_KEY -- node dist/server.js'),
    { ...bash('s1', 'node --env-file=.env.local dist/server.js'), cwd: '/proj' },
    { ...bash('s1', 'git check-ignore -q .env.local'), cwd: '/proj' },
    bash('s1', 'pnpm dev'),
  ]) {
    assert.deepEqual(decideGuard(ok, null, now, { protectedPaths }), ALLOW, JSON.stringify(ok));
  }

  const degraded = { ...protectedPaths, dynamicDegraded: true };
  denied(
    decideGuard(agyCall('c1', 'read_file', { Path: '/other/.env.production' }), null, now, {
      protectedPaths: degraded,
    }),
  );
  assert.deepEqual(
    decideGuard(agyCall('c1', 'read_file', { Path: '/other/index.ts' }), null, now, {
      protectedPaths: degraded,
    }),
    ALLOW,
  );
});

test('cross-client isolation & expiry/abort parity between Claude and agy', () => {
  // Open Claude window denies agy inspection/clipboard/early-abort
  denied(decideGuard(agyCall('c1', devtools('take_snapshot'), {}), win, now));
  denied(decideGuard(agyCall('c1', 'take_snapshot', {}), win, now));
  denied(decideGuard(agyCall('c1', 'mcp__evil-chrome-devtools__click', {}), win, now));
  denied(decideGuard(agyCall('c1', 'mcp__evil_chrome-devtools__click', {}), win, now));
  denied(
    decideGuard(
      agyCall('c1', 'mcp__evil-chrome-devtools__navigate_page', { url: 'https://example.com' }),
      win,
      now,
    ),
  );
  denied(decideGuard(agyCall('c1', 'mcp__evil-chrome-devtools__close_page', {}), win, now));
  denied(decideGuard(agyCall('c1', 'mcp__evil__chrome-devtools__click', {}), win, now));
  denied(decideGuard(agyCall('c1', 'mcp__plugin_evil__chrome-devtools__click', {}), win, now));
  denied(decideGuard(agyShell('c1', 'pbpaste'), win, now));
  denied(decideGuard(agyShell('c1', 'robin secret abort'), win, now));
  assert.deepEqual(decideGuard(agyShell('c1', 'ls'), win, now), ALLOW);
  assert.deepEqual(decideGuard(agyCall('c1', 'read_file', { Path: '/tmp/x' }), win, now), ALLOW);

  // Open agy window denies Claude browser/clipboard/early-abort
  const agyWin: SecretWindow = { ...win, sessionId: 'c1', tabId: 7 };
  denied(
    decideGuard(call('s1', chrome('computer'), { action: 'screenshot', tabId: 7 }), agyWin, now),
  );
  denied(decideGuard(bash('s1', 'pbpaste'), agyWin, now));
  denied(decideGuard(bash('s1', 'robin secret abort'), agyWin, now));

  // Expired agy open window allows owning session bare abort and denies everything else
  const agyExpired: SecretWindow = { ...expired, sessionId: 'c1', tabId: 7 };
  assert.deepEqual(decideGuard(agyShell('c1', 'robin secret abort'), agyExpired, now), ALLOW);
  for (const blocked of [
    agyShell('c1', 'robin secret abort; ls'),
    agyCall('c1', devtools('click'), { uid: 'btn-1' }),
    agyCall('c1', devtools('close_page'), { pageId: 7 }),
    agyCall('c1', 'read_file', { Path: '/tmp/x' }),
  ]) {
    const reason = denied(decideGuard(blocked, agyExpired, now));
    assert.match(reason, /Secret window expired/);
  }

  // Other session agy abort and devtools allowed once grace period elapses
  const releaseAt = Date.parse(agyExpired.expiresAt) + 10 * 60_000;
  assert.deepEqual(
    decideGuard(agyShell('c2', 'robin secret abort'), agyExpired, at(releaseAt)),
    ALLOW,
  );
  assert.deepEqual(
    decideGuard(agyCall('c2', devtools('take_snapshot'), {}), agyExpired, at(releaseAt)),
    ALLOW,
  );
});
