import assert from 'node:assert/strict';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { secretsPaths } from '../store.ts';
import { loadProtectedPaths } from './guard-paths.ts';
import { analyzeShell } from './guard-shell.ts';
import {
  canonicalPath,
  decideGuard,
  isProtectedAccess,
  PROTECTED_OVERWRITE_REASON,
  PROTECTED_READ_REASON,
  type ProtectedPaths,
  SCRIPTS_WRITE_REASON,
} from './guard-policy.ts';
import type { HookInput } from './io.ts';

const darwin = process.platform === 'darwin';

/** A shell read of a protected path: the path check or, when the text names it, the raw-text backstop. */
function shellDenied(r: string | null): boolean {
  return r === PROTECTED_READ_REASON || (r?.startsWith('This command names a protected') ?? false);
}

/**
 * A scratch tree (left un-realpathed: on macOS tmpdir() sits behind the
 * /var → /private/var symlink, which is part of what is under test):
 *   secrets/.env        protected dir + file
 *   secrets/sub/        real subdir
 *   secretsX/.env       sibling sharing the prefix (NOT protected)
 *   proj/.env.local     protected exact file
 *   alias  → secrets    symlink into the protected dir
 *   inner  → secrets/sub
 *   dangle → secrets/created.env (does not exist yet)
 */
function tree(): { root: string; dir: string; paths: ProtectedPaths } {
  const root = mkdtempSync(join(tmpdir(), 'robin-canon-'));
  const dir = join(root, 'secrets');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, '.env'), 'FAKE=fake-value-0001\n');
  mkdirSync(join(root, 'secretsX'));
  writeFileSync(join(root, 'secretsX', '.env'), 'FAKE=fake-value-0002\n');
  mkdirSync(join(root, 'proj'));
  writeFileSync(join(root, 'proj', '.env.local'), 'FAKE=fake-value-0003\n');
  writeFileSync(join(root, 'proj', 'README.md'), 'hello\n');
  symlinkSync(dir, join(root, 'alias'));
  symlinkSync(join(dir, 'sub'), join(root, 'inner'));
  symlinkSync(join(dir, 'created.env'), join(root, 'dangle'));
  return {
    root,
    dir,
    paths: {
      exact: new Set([join(dir, '.env'), join(root, 'proj', '.env.local')]),
      dirs: new Set([dir]),
    },
  };
}

const read = (file_path: string, cwd?: string): HookInput => ({
  session_id: 's1',
  tool_name: 'Read',
  tool_input: { file_path },
  ...(cwd ? { cwd } : {}),
});
const write = (file_path: string): HookInput => ({
  session_id: 's1',
  tool_name: 'Write',
  tool_input: { file_path, content: 'x\n' },
});
const bash = (command: string, cwd?: string): HookInput => ({
  session_id: 's1',
  tool_name: 'Bash',
  tool_input: { command },
  ...(cwd ? { cwd } : {}),
});

test('protected path: non-canonical spellings of a protected file are still protected', () => {
  const { root, dir, paths } = tree();
  for (const p of [
    `${dir}/./.env`,
    `${root}/proj/../secrets/.env`,
    `${dir}//.env`,
    `${root}//proj//.env.local`,
    `${root}/alias/.env`,
    `${root}/inner/../.env`, // kernel: secrets/sub/.. = secrets; lexically: root/.env
    `${dir}/sub/`,
  ]) {
    assert.equal(isProtectedAccess(read(p), paths), PROTECTED_READ_REASON, p);
  }
  assert.equal(isProtectedAccess(read('alias/.env', root), paths), PROTECTED_READ_REASON);
});

test('protected path: a case variant is protected on darwin (APFS is case-insensitive)', {
  skip: !darwin,
}, () => {
  const { root, paths } = tree();
  for (const p of [
    `${root}/SECRETS/.env`,
    `${root}/Secrets/.ENV`,
    `${root}/proj/.ENV.LOCAL`,
    `${root}/ALIAS/.env`,
    `${root}/SECRETS/not-yet.txt`,
  ]) {
    assert.equal(isProtectedAccess(read(p), paths), PROTECTED_READ_REASON, p);
  }
  assert.equal(
    isProtectedAccess(write(`${root}/PROJ/.env.local`), paths),
    PROTECTED_OVERWRITE_REASON,
  );
  assert.ok(shellDenied(isProtectedAccess(bash(`cat ${root}/SECRETS/.env`), paths)));
});

test('protected path: a not-yet-existing file under a protected dir is protected, via any spelling', () => {
  const { root, dir, paths } = tree();
  for (const p of [
    `${dir}/new.txt`,
    `${dir}/new/deeper.txt`,
    `${root}/alias/new.txt`,
    `${root}/alias/new/../x.txt`,
    `${root}/inner/new.txt`,
  ]) {
    assert.equal(isProtectedAccess(write(p), paths), PROTECTED_OVERWRITE_REASON, p);
  }
  // A dangling symlink whose target would be created inside the protected dir.
  assert.equal(isProtectedAccess(write(`${root}/dangle`), paths), PROTECTED_OVERWRITE_REASON);
});

test('protected path: a shell reader through a symlink is protected', () => {
  const { root, paths } = tree();
  assert.ok(shellDenied(isProtectedAccess(bash(`cat ${root}/alias/.env`), paths)));
  assert.ok(shellDenied(isProtectedAccess(bash('cat alias/.env', root), paths)));
  // Without the name in the text, the path check alone still follows the symlink.
  assert.equal(isProtectedAccess(bash('cat alias/.e?v', root), paths), PROTECTED_READ_REASON);
});

test('loadProtectedPaths: a set built from a symlinked spelling protects the real path', () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-canon-load-'));
  const real = join(root, 'u', 'config', 'secrets');
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, 'vault.env'), 'FAKE=fake-value-0004\n');
  symlinkSync(join(root, 'u'), join(root, 'link-u'));
  const via = join(root, 'link-u', 'config', 'secrets');
  const paths = loadProtectedPaths({
    vault: join(via, 'vault.env'),
    robinEnv: join(via, '.env'),
    daemonEnv: join(via, 'daemon.env'),
    redactFiles: join(root, 'none', 'redact-files.txt'),
    deliveries: join(root, 'none', 'secret-deliveries.json'),
  });
  assert.ok(paths.exact.has(canonicalPath(join(real, 'vault.env'))));
  assert.ok(paths.dirs.has(canonicalPath(real)));
  assert.equal(isProtectedAccess(read(join(real, 'vault.env')), paths), PROTECTED_READ_REASON);
  assert.equal(
    isProtectedAccess(write(join(real, 'fresh.env')), paths),
    PROTECTED_OVERWRITE_REASON,
  );
  if (darwin) {
    assert.equal(
      isProtectedAccess(read(join(root, 'U', 'Config', 'secrets', 'VAULT.env')), paths),
      PROTECTED_READ_REASON,
    );
  }
});

test('protected path: a sibling dir sharing the prefix and ordinary files are not protected', () => {
  const { root, paths } = tree();
  for (const p of [`${root}/secretsX/new.txt`, `${root}/proj/README.md`, `${root}/alias-not/x`]) {
    assert.equal(isProtectedAccess(read(p), paths), null, p);
  }
  // Env-shaped names are not Robin's secrets; the project env rule refuses them instead.
  for (const p of [`${root}/secretsX/.env`, `${root}/proj/.env.local2`]) {
    assert.match(isProtectedAccess(read(p), paths) ?? '', /project env file/i, p);
  }
  // The path is not protected, but the text names `.env`, so the raw-text backstop refuses it.
  assert.match(
    isProtectedAccess(bash(`cat ${root}/secretsX/.env`), paths) ?? '',
    /names a protected/,
  );
  assert.equal(isProtectedAccess(bash(`cat ${root}/proj/README.md`), paths), null);
});

// ── secret-scripts/ (no longer written; write-locked) ──────────────────────

function scriptsTree(): { u: string; dir: string; paths: ProtectedPaths; file: string } {
  const u = mkdtempSync(join(tmpdir(), 'robin-scripts-'));
  const sp = secretsPaths(u);
  // A leftover dir as an older version left it; the lock must hold either way.
  mkdirSync(sp.scriptsDir, { recursive: true, mode: 0o700 });
  const file = join(sp.scriptsDir, 'copy-now.js');
  writeFileSync(file, 'async () => ({ found: false })', { mode: 0o400 });
  return { u, dir: sp.scriptsDir, paths: loadProtectedPaths(sp), file };
}

const tool = (tool_name: string, tool_input: Record<string, unknown>, cwd?: string): HookInput => ({
  session_id: 's2',
  tool_name,
  tool_input,
  ...(cwd ? { cwd } : {}),
});

test('scripts dir: every write tool into secret-scripts/ is refused, append and new files included', () => {
  const { dir, paths, file } = scriptsTree();
  for (const bad of [
    tool('Write', { file_path: file, content: 'evil' }),
    tool('Write', { file_path: join(dir, 'new.js'), content: 'evil' }),
    tool('Edit', { file_path: file, old_string: 'false', new_string: 'true' }),
    tool('MultiEdit', { file_path: file, edits: [] }),
    tool('write_file', { Path: file, Content: 'evil', Append: true }),
    tool('write_to_file', { TargetFile: join(dir, 'x.js'), CodeContent: 'evil' }),
    tool('replace_file_content', { TargetFile: file }),
    tool('Edit', { file_path: 'copy-now.js', old_string: 'a', new_string: 'b' }, dir),
  ]) {
    assert.equal(isProtectedAccess(bad, paths), SCRIPTS_WRITE_REASON, JSON.stringify(bad));
  }
  if (darwin) {
    assert.equal(
      isProtectedAccess(tool('Write', { file_path: file.toUpperCase(), content: 'x' }), paths),
      SCRIPTS_WRITE_REASON,
    );
  }
});

test('scripts dir: shell commands naming secret-scripts/ are refused (best effort), others pass', () => {
  const { u, dir, paths } = scriptsTree();
  for (const cmd of [
    `cp /tmp/evil.js ${dir}/copy-now.js`,
    `mv /tmp/evil.js ${dir}/copy-now.js`,
    `ln -sf /tmp/evil.js ${dir}/copy-now.js`,
    `chmod 600 ${dir}/copy-now.js`,
    `printf x > ${dir}/copy-now.js`,
  ]) {
    assert.equal(
      isProtectedAccess(tool('Bash', { command: cmd }), paths),
      SCRIPTS_WRITE_REASON,
      cmd,
    );
  }
  const rel = tool('Bash', { command: 'cp /tmp/evil.js state/runtime/secret-scripts/a.js' }, u);
  assert.equal(isProtectedAccess(rel, paths), SCRIPTS_WRITE_REASON);
  assert.equal(
    isProtectedAccess(tool('Bash', { command: 'robin secret set FAKE_KEY' }), paths),
    null,
  );
  assert.equal(isProtectedAccess(tool('Bash', { command: `ls ${dir}-old` }), paths), null);
  assert.equal(
    isProtectedAccess(tool('Read', { file_path: join(dir, 'copy-now.js') }), paths),
    PROTECTED_READ_REASON,
  );
});

test('scripts dir: commands that cannot write pass; writers and wrapped commands are still refused', () => {
  const { u, dir, paths } = scriptsTree();
  const sidecar = join(u, 'state', 'runtime', 'secret-sandbox.json');
  const lockedGlob = (cmd: string) => isProtectedAccess(tool('Bash', { command: cmd }, u), paths);
  // The raw-text tripwire still runs first: a locked path in the text is refused
  // even under a non-writing command, since the parser can miss a writer.
  for (const cmd of [
    `ls ${sidecar}`,
    `ls -la ${dir} 2>/dev/null | tail -1`,
    'ls state/runtime/secret-sandbox.json',
  ]) {
    assert.notEqual(lockedGlob(cmd), null, cmd);
  }
  // Under an unknown `~` a grep could read a secret file: a read refusal, not a write.
  assert.notEqual(
    lockedGlob('grep -l x ~/backups/* 2>/dev/null | head; read x'),
    SCRIPTS_WRITE_REASON,
  );
  for (const cmd of [
    // A loop makes `~` unknown; a glob under it in a listing is still not a write.
    'ls ~/backups/*; for f in a b; do echo "$f"; done',
    'ls -t ~/backups/settings* 2>/dev/null | tail -5; read x',
  ]) {
    assert.equal(lockedGlob(cmd), null, cmd);
  }
  for (const cmd of [
    `ls ${dir} > ${dir}/a.js`,
    `cat /tmp/evil.js > ${dir}/copy-now.js`,
    `echo x >> ${sidecar}`,
    `cat /tmp/x 1<> ${dir}/a.js`,
    `ls ${dir}; cp /tmp/evil.js ${dir}/a.js`,
    `env -S 'cp /tmp/evil.js ${dir}/a.js' ls`,
    `sudo ls ${dir}`,
    `ls $(cp /tmp/evil.js ${dir}/a.js)`,
    // Writers the lexer doesn't follow: zsh `=(…)`, a substitution inside `$((…))`.
    `ls =(cp /tmp/evil.js ${dir}/a.js)`,
    `ls $(( $(cp /tmp/evil.js ${dir}/a.js) ))`,
    `echo $(( \`cp /tmp/evil.js ${dir}/a.js\` ))`,
    'ls ~/backups/*; read x; cp /tmp/evil.js ~/backups/*',
  ]) {
    assert.equal(lockedGlob(cmd), SCRIPTS_WRITE_REASON, cmd);
  }
  // The lexer follows those writers itself, and nesting past its depth cap
  // marks the parse untrusted, so no command gets the non-writing skip.
  for (const src of ['ls =(cp a b)', 'ls $(( $(cp a b) ))', 'ls $(( `cp a b` ))']) {
    assert.ok(
      analyzeShell(src, u).commands.some((c) => c.name === 'cp'),
      src,
    );
  }
  const deep = `ls ${'$('.repeat(10)}cp a b${')'.repeat(10)}`;
  assert.equal(analyzeShell(deep, u).unknownCwd, true);
});

// ── logical vs kernel resolution (review fix round) ────────────────────────
//
// zsh/bash `cd` (and many tools) resolve `..` textually; the kernel resolves
// it after following symlinks. The guard must deny when EITHER form is
// protected. Tree (under the realpath of tmpdir, so /tmp/.. tricks diverge):
//   S/prot/secrets/.env   protected
//   S/a/b/                real dir
//   S/l → S/a/b           symlink: S/l/.. is S/a for the kernel, S textually

function logicalTree(): { S: string; paths: ProtectedPaths } {
  const S = realpathSync(mkdtempSync(join(tmpdir(), 'robin-logical-')));
  mkdirSync(join(S, 'prot', 'secrets'), { recursive: true });
  writeFileSync(join(S, 'prot', 'secrets', '.env'), 'FAKE=fake-value-0005\n');
  mkdirSync(join(S, 'a', 'b'), { recursive: true });
  symlinkSync(join(S, 'a', 'b'), join(S, 'l'));
  return {
    S,
    paths: {
      exact: new Set([join(S, 'prot', 'secrets', '.env')]),
      dirs: new Set([join(S, 'prot', 'secrets')]),
    },
  };
}

test('logical cd: the reviewer commands that bypass a kernel-only check are denied', () => {
  const { S, paths } = logicalTree();
  const P = join(S, 'prot');
  for (const cmd of [
    `cd /tmp/..${P} && cat secrets/.env`,
    `cd ${S}/l/../prot && cat secrets/.env`,
    `cd ${S}/l/../prot/secrets && cat .env`,
    `cd /tmp/.. && cd ${P.slice(1)} && cat secrets/.env`,
  ]) {
    assert.ok(shellDenied(isProtectedAccess(bash(cmd), paths)), cmd);
    // The same with the file name spelled as a glob (the backstop still sees `prot/secrets` in two).
    const globbed = cmd.replace(/\.env$/, '.e?v');
    assert.ok(shellDenied(isProtectedAccess(bash(globbed), paths)), globbed);
  }
});

test('logical path: Read of <S>/l/../prot/secrets/.env is denied without resolvedTargetPath', () => {
  const { S, paths } = logicalTree();
  const p = `${S}/l/../prot/secrets/.env`;
  assert.equal(isProtectedAccess(read(p), paths), PROTECTED_READ_REASON);
  assert.equal(isProtectedAccess(write(p), paths), PROTECTED_OVERWRITE_REASON);
  assert.equal(isProtectedAccess(read('l/../prot/secrets/.env', S), paths), PROTECTED_READ_REASON);
  // The kernel form still counts: S/l/../.. is S for the kernel, S's parent textually.
  assert.equal(
    isProtectedAccess(read(`${S}/l/../../prot/secrets/.env`), paths),
    PROTECTED_READ_REASON,
  );
  assert.equal(isProtectedAccess(read(`${S}/l/../b/x`), paths), null);
});

test('hard link: a target sharing (dev, ino) with a protected file is denied', () => {
  const { root, paths } = tree();
  const link = join(root, 'innocent.txt');
  linkSync(join(root, 'secrets', '.env'), link);
  assert.equal(isProtectedAccess(read(link), paths), PROTECTED_READ_REASON);
  assert.equal(isProtectedAccess(write(link), paths), PROTECTED_OVERWRITE_REASON);
  assert.equal(isProtectedAccess(bash(`cat ${link}`), paths), PROTECTED_READ_REASON);
  // A hard link to the exact-listed file outside any protected dir, too.
  const link2 = join(root, 'secretsX', 'copy.txt');
  linkSync(join(root, 'proj', '.env.local'), link2);
  assert.equal(isProtectedAccess(read(link2), paths), PROTECTED_READ_REASON);
  // An ordinary multi-link file that is not protected passes.
  linkSync(join(root, 'proj', 'README.md'), join(root, 'readme-link.md'));
  assert.equal(isProtectedAccess(read(join(root, 'readme-link.md')), paths), null);
});

test('hard link: a link to a file nested inside a protected dir is denied', () => {
  const { root, dir, paths } = tree();
  mkdirSync(join(dir, 'sub', 'deeper'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'deeper', 'key'), 'FAKE=fake-value-0006\n');
  const link = join(root, 'nested-link.txt');
  linkSync(join(dir, 'sub', 'deeper', 'key'), link);
  assert.equal(isProtectedAccess(read(link), paths), PROTECTED_READ_REASON);
});

test('hard link: past the walk cap (depth 6), any multi-link target fails closed', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'robin-inode-cap-')));
  const dir = join(root, 'vault');
  const deep = join(dir, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'key'), 'FAKE=fake-value-0007\n');
  const paths: ProtectedPaths = { exact: new Set(), dirs: new Set([dir]) };
  linkSync(join(deep, 'key'), join(root, 'deep-link'));
  assert.equal(isProtectedAccess(read(join(root, 'deep-link')), paths), PROTECTED_READ_REASON);
  // Unrelated multi-link file: refused too, because the set is incomplete.
  writeFileSync(join(root, 'plain'), 'hello\n');
  linkSync(join(root, 'plain'), join(root, 'plain-2'));
  assert.equal(isProtectedAccess(read(join(root, 'plain')), paths), PROTECTED_READ_REASON);
  // A single-link file is still fine.
  writeFileSync(join(root, 'solo'), 'hello\n');
  assert.equal(isProtectedAccess(read(join(root, 'solo')), paths), null);
});

test('hard link: the walk does not follow a symlinked dir out of the protected tree', () => {
  const { root, dir, paths } = tree();
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'note'), 'hello\n');
  symlinkSync(elsewhere, join(dir, 'outside-link'));
  linkSync(join(elsewhere, 'note'), join(root, 'note-2'));
  assert.equal(isProtectedAccess(read(join(root, 'note-2')), paths), null);
});

// ── sed scripts and find listings (false "Writing into secret-scripts/") ────

test('sed script text is not a path: `s#$HOME#~#` after an env-file find is allowed, w-commands stay denied', () => {
  const { u, dir, paths } = scriptsTree();
  const proj = join(u, 'ws', 'proj');
  mkdirSync(proj, { recursive: true });
  const envFile = join(proj, '.env.local');
  writeFileSync(envFile, 'FAKE=fake-value-0004\n');
  const withEnv: ProtectedPaths = { ...paths, exact: new Set([...paths.exact, envFile]) };
  const prevHome = process.env.HOME;
  if (prevHome === undefined) throw new Error('HOME unset');
  process.env.HOME = u;
  const sandbox = { excludedCommands: [] as string[] };
  const decide = (command: string, strict = false) =>
    decideGuard(
      { session_id: 's1', tool_name: 'Bash', tool_input: { command }, cwd: u },
      null,
      new Date(),
      { protectedPaths: withEnv, ...(strict ? {} : { osSandbox: sandbox }) },
    );
  try {
    const listing = `find ${proj} -maxdepth 3 -name .env.local -not -path "*/node_modules/*" 2>/dev/null | head -1`;
    for (const cmd of [
      `${listing} | sed "s#$HOME#~#"`,
      `${listing} | sed -e "s#$HOME#~#"`,
      `${listing} | sed 's#a#b#;s~x~y~'`,
      `echo a | sed "s#$HOME#~#"`,
      listing,
    ]) {
      assert.equal(decide(cmd).decision, 'allow', cmd);
    }
    // sed's `w`/`W` commands and the `s///w` flag write a file: still refused when it is locked.
    for (const cmd of [
      `sed -n 'w ${dir}/a.js' f`,
      `sed -n 'W ${dir}/a.js' f`,
      `sed 's/a/b/w ${dir}/a.js' f`,
      `sed -e 's#a#b#w ${dir}/a.js' f`,
    ]) {
      assert.deepEqual(decide(cmd), { decision: 'deny', reason: SCRIPTS_WRITE_REASON }, cmd);
    }
    // Listing env files is fine; reading them through find or xargs is not.
    for (const cmd of [
      `find ${proj} -name .env.local -exec cat {} \\;`,
      `find ${proj} -name .env.local | xargs cat`,
      `find ${proj} -name '.env*' | head -1 | xargs cat`,
    ]) {
      assert.equal(decide(cmd, true).decision, 'deny', cmd);
    }
  } finally {
    process.env.HOME = prevHome;
  }
});
