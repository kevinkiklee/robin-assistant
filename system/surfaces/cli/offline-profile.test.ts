import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  installOfflineProfile,
  nodeGuard,
  parseOfflineDefault,
  worktreeRefusal,
} from './offline-profile.ts';

// Real repo root: the brief template is read from the source tree.
const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..', '..');

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'robin-offprof-'));
  const cfg = join(root, 'cfg');
  const cwd = join(root, 'cwd');
  const run = () =>
    installOfflineProfile({
      configDir: cfg,
      cwd,
      repoRoot: REPO,
      fast: 'fast:tag',
      big: 'big:tag',
    });
  return { cfg, cwd, run };
}

test('installOfflineProfile writes settings with all three robin hooks and the deny list', () => {
  const { cfg, run } = setup();
  run();
  const s = JSON.parse(readFileSync(join(cfg, 'settings.json'), 'utf8'));
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'SessionEnd'])
    assert.match(JSON.stringify(s.hooks[ev]), /127\.0\.0\.1:41273\/hooks\//);
  assert.equal(s.hooks.SessionEnd[0].hooks[0].timeout, 10);
  const sec = `/${REPO}/user-data/config/secrets/**`; // `//` = absolute
  assert.deepEqual(
    s.permissions.deny.sort(),
    [
      'Agent',
      'Bash',
      'Edit',
      'NotebookEdit',
      'Task',
      'WebFetch',
      'WebSearch',
      'Write',
      `Read(${sec})`,
    ].sort(),
  );
  for (const k of Object.keys(s.env)) assert.doesNotMatch(k, /^ANTHROPIC_/);
  assert.equal(s.env.DISABLE_AUTOUPDATER, '1');
  assert.equal(s.skipDangerousModePermissionPrompt, true);
  assert.equal(s.alwaysThinkingEnabled, false);
  assert.equal(s.permissions.defaultMode, 'bypassPermissions');
});
test('brief names the knowledge path computed from repoRoot', () => {
  const { cfg, run } = setup();
  run();
  const md = readFileSync(join(cfg, 'CLAUDE.md'), 'utf8');
  assert.match(md, new RegExp(`${REPO}/user-data/content/knowledge/`));
  assert.doesNotMatch(md, /__KNOWLEDGE_DIR__/);
});
test('mcp config runs robin mcp core --offline from the repo', () => {
  const { cfg, cwd, run } = setup();
  run();
  const m = JSON.parse(readFileSync(join(cfg, 'mcp-offline.json'), 'utf8'));
  assert.throws(() => statSync(join(cwd, '.mcp-offline.json')));
  assert.deepEqual(m.mcpServers.robin.args.slice(-3), ['mcp', 'core', '--offline']);
});
test('mcp server runs under an absolute node binary with the dist CLI as its script', () => {
  const { cfg, run } = setup();
  run();
  const r = JSON.parse(readFileSync(join(cfg, 'mcp-offline.json'), 'utf8')).mcpServers.robin;
  assert.ok(isAbsolute(r.command), r.command);
  assert.match(basename(r.command), /^node(\.exe)?$/);
  assert.equal(r.command, process.execPath);
  assert.deepEqual(r.args, [
    join(REPO, 'dist', 'surfaces', 'cli', 'index.js'),
    'mcp',
    'core',
    '--offline',
  ]);
});
test('worktreeRefusal refuses a repoRoot under .worktrees/ and allows the main checkout', () => {
  assert.match(String(worktreeRefusal('/src/robin/.worktrees/feat-x')), /from a worktree/);
  assert.equal(worktreeRefusal('/src/robin'), null);
  assert.equal(worktreeRefusal('/src/my.worktrees-notes/robin'), null);
});
test('second install is idempotent', () => {
  const { run } = setup();
  const read = () => run().written.map((p) => readFileSync(p, 'utf8'));
  assert.deepEqual(read(), read());
});
test('models recorded outside settings; cwd is 0700', () => {
  const { cfg, cwd, run } = setup();
  run();
  assert.deepEqual(JSON.parse(readFileSync(join(cfg, 'robin-offline.json'), 'utf8')), {
    fast: 'fast:tag',
    big: 'big:tag',
    default: 'fast',
  });
  assert.equal(statSync(cwd).mode & 0o777, 0o700);
});
test('install refuses a symlinked cwd and does not chmod its target', () => {
  const { cfg, cwd } = setup();
  const target = mkdtempSync(join(tmpdir(), 'robin-offprof-target-'));
  chmodSync(target, 0o755);
  symlinkSync(target, cwd);
  assert.throws(
    () => installOfflineProfile({ configDir: cfg, cwd, repoRoot: REPO, fast: 'f', big: 'b' }),
    /real directory/,
  );
  assert.equal(statSync(target).mode & 0o777, 0o755);
});
test('install refuses an existing cwd not owned by the current user', () => {
  const { cfg, cwd } = setup();
  mkdirSync(cwd, { mode: 0o700 });
  assert.throws(
    () =>
      installOfflineProfile({
        configDir: cfg,
        cwd,
        repoRoot: REPO,
        fast: 'f',
        big: 'b',
        getuid: () => (process.getuid?.() ?? 0) + 1,
      }),
    /not owned/,
  );
});

test('nodeGuard refuses a non-24 Node unless an existing --node is given', () => {
  const yes = () => true;
  const no = () => false;
  assert.deepEqual(nodeGuard(undefined, '24.14.1', no), {});
  assert.match(nodeGuard(undefined, '25.1.0', yes).error ?? '', /robin.*wrapper/);
  assert.match(nodeGuard(undefined, '22.3.0', yes).error ?? '', /Node 24/);
  assert.deepEqual(nodeGuard('/opt/node24/bin/node', '25.1.0', yes), {
    nodePath: '/opt/node24/bin/node',
  });
  assert.match(nodeGuard('/nope/node', '24.0.0', no).error ?? '', /does not exist/);
});

test('robin-offline.json records the default, fast when unset', () => {
  const { cfg, run } = setup();
  run();
  assert.equal(JSON.parse(readFileSync(join(cfg, 'robin-offline.json'), 'utf8')).default, 'fast');
  installOfflineProfile({
    configDir: cfg,
    cwd: join(cfg, '..', 'cwd'),
    repoRoot: REPO,
    fast: 'fast:tag',
    big: 'big:tag',
    default: 'big',
  });
  const j = JSON.parse(readFileSync(join(cfg, 'robin-offline.json'), 'utf8'));
  assert.deepEqual(j, { fast: 'fast:tag', big: 'big:tag', default: 'big' });
  installOfflineProfile({
    configDir: cfg,
    cwd: join(cfg, '..', 'cwd'),
    repoRoot: REPO,
    fast: 'fast:tag',
    big: 'big:tag',
    default: 'big',
    bigNeedsWiredLimit: true,
  });
  assert.equal(
    JSON.parse(readFileSync(join(cfg, 'robin-offline.json'), 'utf8')).bigNeedsWiredLimit,
    true,
  );
});
test('parseOfflineDefault accepts fast/big/unset and refuses the rest', () => {
  assert.equal(parseOfflineDefault(undefined).value, 'fast');
  assert.equal(parseOfflineDefault('big').value, 'big');
  assert.match(parseOfflineDefault('huge').error ?? '', /fast.*big/);
});
