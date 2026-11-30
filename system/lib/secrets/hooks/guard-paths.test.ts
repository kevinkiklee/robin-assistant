import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadProtectedPaths } from './guard-paths.ts';
import {
  canonicalPath,
  isProtectedAccess,
  PROTECTED_OVERWRITE_REASON,
  PROTECTED_READ_REASON,
  type ProtectedPaths,
} from './guard-policy.ts';
import type { HookInput } from './io.ts';

const darwin = process.platform === 'darwin';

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
  assert.equal(isProtectedAccess(bash(`cat ${root}/SECRETS/.env`), paths), PROTECTED_READ_REASON);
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
  assert.equal(isProtectedAccess(bash(`cat ${root}/alias/.env`), paths), PROTECTED_READ_REASON);
  assert.equal(isProtectedAccess(bash('cat alias/.env', root), paths), PROTECTED_READ_REASON);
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
  for (const p of [
    `${root}/secretsX/.env`,
    `${root}/secretsX/new.txt`,
    `${root}/proj/README.md`,
    `${root}/proj/.env.local2`,
    `${root}/alias-not/x`,
  ]) {
    assert.equal(isProtectedAccess(read(p), paths), null, p);
  }
  assert.equal(isProtectedAccess(bash(`cat ${root}/secretsX/.env`), paths), null);
});
