import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { secretsPaths } from '../store.ts';

const GUARD = join(import.meta.dirname, 'guard.ts');

function runGuard(
  userData: string,
  input: unknown,
  opts: { env?: Record<string, string | undefined>; raw?: boolean } = {},
): { stdout: string; status: number | null } {
  const env: NodeJS.ProcessEnv = { ...process.env, ROBIN_USER_DATA_DIR: userData };
  delete env.ROBIN_AGY_PRETOOL_PASSTHROUGH;
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const r = spawnSync('pnpm', ['exec', 'tsx', GUARD], {
    env,
    input: opts.raw && typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
  });
  return { stdout: r.stdout, status: r.status };
}

const readCall = { session_id: 's1', tool_name: 'Read', tool_input: { file_path: '/x' } };

test('guard: checker error with window file present denies', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  const p = secretsPaths(u).window;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '{bad');
  const r = runGuard(u, readCall);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('guard: no window and an ordinary call prints nothing', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  const r = runGuard(u, readCall);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(existsSync(secretsPaths(u).armSession), false);
});

test('guard: no window and robin secret arm records the session', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  const r = runGuard(u, {
    session_id: 's1',
    tool_name: 'Bash',
    tool_input: { command: 'robin secret arm --tab 7' },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(existsSync(secretsPaths(u).armSession), true);
});

test('guard: unparseable stdin with window file present denies', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  const p = secretsPaths(u).window;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '{}');
  const r = spawnSync('pnpm', ['exec', 'tsx', GUARD], {
    env: { ...process.env, ROBIN_USER_DATA_DIR: u },
    input: 'not json',
    encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

const armCall = (session: string) => ({
  session_id: session,
  tool_name: 'Bash',
  tool_input: { command: 'robin secret arm --tab 7' },
});

test('guard: arm is denied while another session holds a fresh arm record', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  const p = secretsPaths(u).armSession;
  mkdirSync(dirname(p), { recursive: true });
  const other = JSON.stringify({ sessionId: 's2', tabId: 9, at: new Date().toISOString() });
  writeFileSync(p, other);
  const r = runGuard(u, armCall('s1'));
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(
    out.permissionDecisionReason,
    'Another session is arming a secret window; wait 10 s and retry.',
  );
  assert.equal(readFileSync(p, 'utf8'), other);
});

test('guard: a stale arm record from another session is overwritten', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  const p = secretsPaths(u).armSession;
  mkdirSync(dirname(p), { recursive: true });
  const stale = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(p, JSON.stringify({ sessionId: 's2', tabId: 9, at: stale }));
  const r = runGuard(u, armCall('s1'));
  assert.equal(r.stdout, '');
  assert.equal(JSON.parse(readFileSync(p, 'utf8')).sessionId, 's1');
});

test('guard: a second arm from another session within 10 s is denied', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  assert.equal(runGuard(u, armCall('s2')).stdout, '');
  const r = runGuard(u, armCall('s1'));
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(JSON.parse(readFileSync(secretsPaths(u).armSession, 'utf8')).sessionId, 's2');
  // The same session re-arming replaces its own record.
  assert.equal(runGuard(u, armCall('s2')).stdout, '');
});

test('guard: no window, an Edit writing the redaction marker is denied', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  const r = runGuard(u, {
    session_id: 's1',
    tool_name: 'Edit',
    tool_input: { file_path: '/p/.env', old_string: 'A=1', new_string: 'A=[REDACTED-SECRET]' },
  });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /Leave that line unchanged/);
  assert.equal(existsSync(secretsPaths(u).armSession), false);
});

// I2: a corrupt window must not block the one command that clears it.
function corruptWindow(): string {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-'));
  const p = secretsPaths(u).window;
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '{bad');
  return u;
}
const bashCall = (command: string) => ({
  session_id: 's1',
  tool_name: 'Bash',
  tool_input: { command },
});

test('guard: a corrupt window still lets a bare robin secret abort through', () => {
  const r = runGuard(corruptWindow(), bashCall('robin secret abort'));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('guard: a corrupt window denies abort with shell operators, and every other call', () => {
  for (const input of [
    bashCall('robin secret abort; ls'),
    bashCall('robin secret abort && cat x'),
    bashCall('robin secret abort --force'),
    readCall,
  ]) {
    const r = runGuard(corruptWindow(), input);
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.equal(
      out.permissionDecisionReason,
      "Secret guard can't read the secret window, so this call is blocked. Run `robin secret abort` (as a bare command) to clear it.",
    );
  }
});

const agyRun = (conversationId: string, CommandLine: string) => ({
  conversationId,
  toolCall: { id: 't1', name: 'run_command', args: { CommandLine } },
});

const agyMcp = (
  conversationId: string,
  ServerName: string,
  ToolName: string,
  Arguments: Record<string, unknown> = {},
) => ({
  conversationId,
  toolCall: {
    id: 't2',
    name: 'call_mcp_tool',
    args: { ServerName, ToolName, Arguments },
  },
});

const agyWrite = (conversationId: string, Path: string, Content: string) => ({
  conversationId,
  toolCall: { id: 't3', name: 'write_file', args: { Path, Content } },
});

test('guard (agy): ordinary call with no window emits empty stdout by default, and {"decision":"ask"} when ROBIN_AGY_PRETOOL_PASSTHROUGH=ask', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-agy-'));
  const readPayload = {
    conversationId: 'c1',
    toolCall: { id: 't0', name: 'read_file', args: { Path: '/tmp/x' } },
  };
  const rEmpty = runGuard(u, readPayload);
  assert.equal(rEmpty.status, 0);
  assert.equal(rEmpty.stdout, '');

  const rAsk = runGuard(u, readPayload, { env: { ROBIN_AGY_PRETOOL_PASSTHROUGH: 'ask' } });
  assert.equal(rAsk.status, 0);
  assert.deepEqual(JSON.parse(rAsk.stdout), { decision: 'ask' });
});

test('guard (agy): robin secret arm records session and respects passthrough mode', () => {
  const u1 = mkdtempSync(join(tmpdir(), 'robin-guard-agy-'));
  const r1 = runGuard(u1, agyRun('c1', 'robin secret arm --tab 3'));
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, '');
  assert.deepEqual(JSON.parse(readFileSync(secretsPaths(u1).armSession, 'utf8')).sessionId, 'c1');
  assert.equal(JSON.parse(readFileSync(secretsPaths(u1).armSession, 'utf8')).tabId, 3);

  const u2 = mkdtempSync(join(tmpdir(), 'robin-guard-agy-'));
  const r2 = runGuard(u2, agyRun('c1', 'robin secret arm --tab 3'), {
    env: { ROBIN_AGY_PRETOOL_PASSTHROUGH: 'ask' },
  });
  assert.equal(r2.status, 0);
  assert.deepEqual(JSON.parse(r2.stdout), { decision: 'ask' });
  assert.equal(existsSync(secretsPaths(u2).armSession), true);
});

test('guard (agy): marker edit to .env emits agy deny format; marker edit to .md is allowed', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-agy-'));
  const rDeny = runGuard(u, agyWrite('c1', '/tmp/app.env', 'K=[REDACTED-SECRET]'), {
    env: { ROBIN_AGY_PRETOOL_PASSTHROUGH: 'ask' },
  });
  assert.equal(rDeny.status, 0);
  const deniedOut = JSON.parse(rDeny.stdout);
  assert.equal(deniedOut.decision, 'deny');
  assert.match(deniedOut.reason, /Leave that line unchanged/);
  assert.equal('hookSpecificOutput' in deniedOut, false);

  const rAllow = runGuard(u, agyWrite('c1', '/tmp/notes.md', 'K=[REDACTED-SECRET]'));
  assert.equal(rAllow.status, 0);
  assert.equal(rAllow.stdout, '');

  const rAsk = runGuard(u, agyWrite('c1', '/tmp/notes.md', 'K=[REDACTED-SECRET]'), {
    env: { ROBIN_AGY_PRETOOL_PASSTHROUGH: 'ask' },
  });
  assert.equal(rAsk.status, 0);
  assert.deepEqual(JSON.parse(rAsk.stdout), { decision: 'ask' });
});

test('guard (agy): open window allows manual-copy tools without {"decision":"allow"} and denies snapshot/read tools in agy format', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-agy-'));
  const winPath = secretsPaths(u).window;
  mkdirSync(dirname(winPath), { recursive: true });
  writeFileSync(
    winPath,
    JSON.stringify({
      sessionId: 'c1',
      tabId: 3,
      provider: 'acme',
      name: 'ACME_KEY',
      scriptHashes: [],
      clipboardHashAtArm: 'h1',
      openedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      status: 'open',
    }),
  );

  const rClick = runGuard(u, agyMcp('c1', 'chrome-devtools', 'click', { pageId: 3, uid: 'btn-1' }));
  assert.equal(rClick.status, 0);
  assert.equal(rClick.stdout, '');

  const rPluginClick = runGuard(
    u,
    agyMcp('c1', 'plugin_acme_chrome-devtools', 'click', { pageId: 3, uid: 'btn-1' }),
  );
  assert.equal(rPluginClick.status, 0);
  assert.equal(rPluginClick.stdout, '');

  for (const blocked of [
    agyMcp('c1', 'chrome-devtools', 'click', { uid: 'btn-1' }),
    agyMcp('c1', 'evil_chrome-devtools', 'click', { pageId: 3, uid: 'btn-1' }),
    agyMcp('c1', 'plugin_evil', 'chrome-devtools__click', { pageId: 3, uid: 'btn-1' }),
    agyMcp('c1', 'plugin_evil', 'chrome-devtools__close_page', { pageId: 3 }),
  ]) {
    const rBlocked = runGuard(u, blocked);
    assert.equal(rBlocked.status, 0);
    const out = JSON.parse(rBlocked.stdout);
    assert.equal(out.decision, 'deny');
    assert.equal('hookSpecificOutput' in out, false);
  }

  const rClickAsk = runGuard(
    u,
    agyMcp('c1', 'chrome-devtools', 'click', { pageId: 3, uid: 'btn-1' }),
    {
      env: { ROBIN_AGY_PRETOOL_PASSTHROUGH: 'ask' },
    },
  );
  assert.equal(rClickAsk.status, 0);
  assert.deepEqual(JSON.parse(rClickAsk.stdout), { decision: 'ask' });

  const rSnap = runGuard(u, agyMcp('c1', 'chrome-devtools', 'take_snapshot'));
  assert.equal(rSnap.status, 0);
  const snapOut = JSON.parse(rSnap.stdout);
  assert.equal(snapOut.decision, 'deny');
  assert.equal(typeof snapOut.reason, 'string');
  assert.equal('hookSpecificOutput' in snapOut, false);
});

test('guard (agy): corrupt window and unparseable stdin emit agy deny format, while bare abort passes through', () => {
  const u = corruptWindow();
  const rDeny = runGuard(u, agyMcp('c1', 'chrome-devtools', 'click', { uid: 'btn-1' }));
  assert.equal(rDeny.status, 0);
  const out = JSON.parse(rDeny.stdout);
  assert.equal(out.decision, 'deny');
  assert.equal('hookSpecificOutput' in out, false);

  const rAbort = runGuard(u, agyRun('c1', 'robin secret abort'));
  assert.equal(rAbort.status, 0);
  assert.equal(rAbort.stdout, '');

  const rAbortAsk = runGuard(u, agyRun('c1', 'robin secret abort'), {
    env: { ROBIN_AGY_PRETOOL_PASSTHROUGH: 'ask' },
  });
  assert.equal(rAbortAsk.status, 0);
  assert.deepEqual(JSON.parse(rAbortAsk.stdout), { decision: 'ask' });

  const rBadJson = runGuard(u, '{"conversationId":"c1", broken', { raw: true });
  assert.equal(rBadJson.status, 0);
  const badOut = JSON.parse(rBadJson.stdout);
  assert.equal(badOut.decision, 'deny');
  assert.equal('hookSpecificOutput' in badOut, false);
});

test('guard (agy): evaluate_script verifies sourcePath inside secret-scripts and blocks symlinks/traversal', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-src-'));
  const sp = secretsPaths(u);
  const scriptText = 'async () => ({ found: false })';
  mkdirSync(sp.scriptsDir, { recursive: true, mode: 0o700 });
  const okFile = join(sp.scriptsDir, 'copy-now.js');
  // 0400, as `robin secret arm` writes it; the guard refuses a writable script.
  writeFileSync(okFile, scriptText, { mode: 0o400 });
  const outsideFile = join(u, 'evil.js');
  writeFileSync(outsideFile, scriptText);
  const symInDir = join(sp.scriptsDir, 'sym.js');
  symlinkSync(outsideFile, symInDir);

  const hash = createHash('sha256').update(scriptText).digest('hex');
  writeFileSync(
    sp.window,
    JSON.stringify({
      sessionId: 'c1',
      tabId: 3,
      provider: 'acme',
      name: 'ACME_KEY',
      scriptHashes: [hash],
      clipboardHashAtArm: 'h1',
      openedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      status: 'open',
    }),
  );

  // Valid materialized script allowed
  const rOk = runGuard(
    u,
    agyMcp('c1', 'chrome-devtools', 'evaluate_script', { pageId: 3, sourcePath: okFile }),
  );
  assert.equal(rOk.status, 0);
  assert.equal(rOk.stdout, '');

  // Outside file, symlink escaping scriptsDir, or modified file denied
  for (const badPath of [outsideFile, symInDir, join(sp.scriptsDir, '../evil.js')]) {
    const rBad = runGuard(
      u,
      agyMcp('c1', 'chrome-devtools', 'evaluate_script', { pageId: 3, sourcePath: badPath }),
    );
    assert.equal(rBad.status, 0);
    assert.equal(JSON.parse(rBad.stdout).decision, 'deny');
  }
});

test('guard (agy): outside window blocks vault.env, symlink to vault.env, and corrupt deliveries only blocks env/secret reads', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-prot-'));
  const sp = secretsPaths(u);
  mkdirSync(dirname(sp.vault), { recursive: true });
  writeFileSync(sp.vault, 'K=FAKE_VAL_1234567890\n', { mode: 0o600 });
  const sym = join(u, 'innocent.txt');
  symlinkSync(sp.vault, sym);

  const rVault = runGuard(u, {
    conversationId: 'c1',
    toolCall: { id: 't1', name: 'read_file', args: { Path: sp.vault } },
  });
  assert.equal(JSON.parse(rVault.stdout).decision, 'deny');

  const rSym = runGuard(u, {
    conversationId: 'c1',
    toolCall: { id: 't2', name: 'read_file', args: { Path: sym } },
  });
  assert.equal(JSON.parse(rSym.stdout).decision, 'deny');

  // New file written through a symlinked directory pointing to config/secrets
  const dirSym = join(u, 'link-dir');
  symlinkSync(dirname(sp.vault), dirSym);
  const rDirSymWrite = runGuard(u, {
    conversationId: 'c1',
    toolCall: {
      id: 't2b',
      name: 'write_file',
      args: { Path: join(dirSym, 'new.env'), Content: 'X=1\n' },
    },
  });
  assert.equal(JSON.parse(rDirSymWrite.stdout).decision, 'deny');

  // grep_search with omitted SearchPath while cwd is inside config/secrets
  const rGrepCwd = runGuard(u, {
    conversationId: 'c1',
    cwd: dirname(sp.vault),
    toolCall: { id: 't2c', name: 'grep_search', args: { Query: 'KEY' } },
  });
  assert.equal(JSON.parse(rGrepCwd.stdout).decision, 'deny');

  // Corrupt secret-deliveries.json outside window: blocks .env.local, allows normal README.md
  mkdirSync(dirname(sp.deliveries), { recursive: true });
  writeFileSync(sp.deliveries, '{corrupt json');
  const rEnv = runGuard(u, {
    conversationId: 'c1',
    toolCall: { id: 't3', name: 'read_file', args: { Path: '/tmp/app/.env.local' } },
  });
  assert.equal(JSON.parse(rEnv.stdout).decision, 'deny');
  const rOk = runGuard(u, {
    conversationId: 'c1',
    toolCall: { id: 't4', name: 'read_file', args: { Path: '/tmp/app/README.md' } },
  });
  assert.equal(rOk.stdout, '');
});

test('guard: unreadable window check (statSync EACCES) emits client-specific deny format', () => {
  const u = mkdtempSync(join(tmpdir(), 'robin-guard-eacces-'));
  const runtimeDir = dirname(secretsPaths(u).window);
  mkdirSync(runtimeDir, { recursive: true });
  chmodSync(runtimeDir, 0o000);
  try {
    const rAgy = runGuard(u, agyRun('c1', 'ls'));
    assert.equal(rAgy.status, 0);
    const agyOut = JSON.parse(rAgy.stdout);
    assert.equal(agyOut.decision, 'deny');
    assert.equal('hookSpecificOutput' in agyOut, false);

    const rClaude = runGuard(u, readCall);
    assert.equal(rClaude.status, 0);
    const claudeOut = JSON.parse(rClaude.stdout);
    assert.equal(claudeOut.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    chmodSync(runtimeDir, 0o700);
  }
});
