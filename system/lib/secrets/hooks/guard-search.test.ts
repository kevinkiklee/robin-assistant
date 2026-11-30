import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isProtectedAccess, type ProtectedPaths } from './guard-policy.ts';
import type { HookInput } from './io.ts';

// Recursive readers over a directory that CONTAINS a protected path. Fake tree:
//   S/prot/secrets/.env               protected dir + file
//   S/prot/notes/file.txt             ordinary
//   S/proj/.env.local                 protected file (a delivered key file)
//   S/proj/src/a.ts                   ordinary
//   S/main/user-data/config/secrets/  protected dir, inside a repo checkout
//   S/main/system/a.ts                ordinary
//   S/other/b.ts                      unrelated dir

function fakeTree(): { S: string; P: string; main: string; paths: ProtectedPaths } {
  const S = realpathSync(mkdtempSync(join(tmpdir(), 'robin-search-')));
  const P = join(S, 'prot');
  const files: Record<string, string> = {
    'prot/secrets/.env': 'FAKE=fake-value-0201\n',
    'prot/notes/file.txt': 'hello\n',
    'proj/.env.local': 'FAKE=fake-value-0202\n',
    'proj/src/a.ts': 'export {};\n',
    'main/user-data/config/secrets/.env': 'FAKE=fake-value-0203\n',
    'main/system/a.ts': 'export {};\n',
    'main/lab/x.md': 'hello\n',
    'other/b.ts': 'export {};\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(S, rel, '..'), { recursive: true });
    writeFileSync(join(S, rel), body);
  }
  const mainSecrets = join(S, 'main', 'user-data', 'config', 'secrets');
  return {
    S,
    P,
    main: join(S, 'main'),
    paths: {
      exact: new Set([join(P, 'secrets', '.env'), join(S, 'proj', '.env.local')]),
      dirs: new Set([join(P, 'secrets'), mainSecrets]),
    },
  };
}

const bash = (command: string, cwd: string): HookInput => ({
  session_id: 's1',
  tool_name: 'Bash',
  tool_input: { command },
  cwd,
});
const tool = (tool_name: string, tool_input: Record<string, unknown>, cwd: string): HookInput => ({
  session_id: 's1',
  tool_name,
  tool_input,
  cwd,
});

function deny(input: HookInput, paths: ProtectedPaths): void {
  const r = isProtectedAccess(input, paths);
  assert.notEqual(r, null, JSON.stringify(input.tool_input));
}
function allow(input: HookInput, paths: ProtectedPaths): void {
  assert.equal(isProtectedAccess(input, paths), null, JSON.stringify(input.tool_input));
}

test('shell: every search-capable reader over a parent of a protected path is denied', () => {
  const { S, P, paths } = fakeTree();
  const other = join(S, 'other');
  for (const cmd of [
    `grep -r FAKE ${P}`,
    `grep -rn FAKE ${P}`,
    `grep FAKE -r ${P}`,
    `grep --recursive FAKE ${P}`,
    `grep --rec FAKE ${P}`, // getopt-style prefix
    `grep -d recurse FAKE ${P}`,
    `grep --directories=RECURSE FAKE ${P}`,
    `grep --dir=rec FAKE ${P}`,
    `grep -r -e FAKE ${P}`,
    `egrep -r FAKE ${S}`,
    `grep -r FAKE /`,
    `grep --frobnicate FAKE ${P}`, // unknown option fails closed
    `grep -Q FAKE ${P}`,
    `GREP_OPTIONS=-r grep FAKE ${P}`,
    `rg FAKE ${P}`,
    `ripgrep FAKE ${P}`,
    `rg -e FAKE ${P}`,
    `rg --max-depth 5 FAKE ${P}`,
    `rg -i FAKE ${P} ${other}`,
    `rg --files ${P}`,
    `ag FAKE ${P}`,
    `ack FAKE ${P}`,
    `ugrep FAKE ${P}`,
    `ug FAKE ${P}`,
    `git grep FAKE -- ${P}`,
    `git grep --no-index FAKE ${P}`,
    `find ${P} -type f -exec cat {} +`,
    `find ${P} -name '*.txt'`,
    `find ${P} -type f | xargs cat`,
    `for f in $(find ${P} -type f); do cat "$f"; done`,
    `fd . ${P}`,
    `fd -e txt . ${P} -x cat`,
    `tree ${P}`,
    `du -a ${P}`,
    `ls -R ${P}`,
    `ls -laR ${P}`,
    `cd ${P} && grep -r FAKE .`,
    `cd ${P} && grep -r FAKE`,
    `cd ${P} && rg FAKE`,
    `(cd ${P} && rg FAKE)`,
    `sudo grep -r FAKE ${P}`,
    `rg FAKE ${P}/no*`,
    `cd ${S} && rg FAKE *`,
    // A delivered key file is protected too.
    `grep -r FAKE ${S}/proj`,
    `rg FAKE ${S}/proj`,
    // Roots the guard can't see.
    'cd "$X" && rg FAKE',
    'grep -r FAKE "$DIR"',
    `echo ${P} | xargs grep -r FAKE`,
  ]) {
    deny(bash(cmd, other), paths);
  }
});

test('shell: exclusions, include globs and types earn no credit', () => {
  const { S, P, paths } = fakeTree();
  const other = join(S, 'other');
  for (const cmd of [
    `grep -r --exclude-dir=secrets FAKE ${P}`,
    `grep -r FAKE ${P} --exclude-dir=secrets`,
    `rg -g '!secrets' FAKE ${P}`,
    `rg --glob='!secrets/' FAKE ${P}`,
    `rg --iglob '!SECRETS' FAKE ${P}`,
    `rg -g '*.ts' FAKE ${S}/proj`,
    `rg -t ts FAKE ${S}/proj`,
    `grep -r --include=*.ts FAKE ${S}/proj`,
    `find ${P} -type f -not -path '*/secrets/*' -exec cat {} +`,
    `RIPGREP_CONFIG_PATH=/tmp/rgrc rg FAKE ${S}/other`,
  ]) {
    deny(bash(cmd, other), paths);
  }
});

test('shell: symlink-following recursion is denied while any protected path exists', () => {
  const { S, main, paths } = fakeTree();
  for (const cmd of [
    'grep -R TODO system/',
    'grep --dereference-recursive TODO system/',
    'rg -L TODO system/',
    'rg --follow TODO system/',
    'find -L system -name x',
    'find -H system -name x',
    'find system -follow -name x',
    'fd -L x system',
  ]) {
    deny(bash(cmd, main), paths);
  }
  allow(bash('grep -r TODO system/', main), paths);
  allow(bash(`rg TODO ${S}/other`, main), paths);
});

test('shell: stdin earns credit only from a real pipe, and only with no root', () => {
  const { main, paths } = fakeTree();
  allow(bash('git log | rg TODO', main), paths);
  allow(bash('git log | ag TODO', main), paths);
  for (const cmd of [
    'rg TODO < notes.txt',
    'rg TODO <&-',
    'rg TODO < /dev/null',
    'git log | rg TODO .',
    'git log | grep -r TODO', // grep -r with no file searches the cwd even then
  ]) {
    deny(bash(cmd, main), paths);
  }
});

test('shell: searches that stay clear of protected paths pass', () => {
  const { S, P, main, paths } = fakeTree();
  for (const cmd of [
    `grep FAKE ${P}/notes/file.txt`,
    `grep -r FAKE ${P}/notes`,
    `rg FAKE ${S}/other`,
    `find ${P}/notes -name '*.txt'`,
    'cd .. && ls',
    'pushd /tmp && popd',
  ]) {
    allow(bash(cmd, join(S, 'other')), paths);
  }
  // From a repo root whose user-data/ holds a protected dir.
  for (const cmd of [
    'grep -r TODO system/',
    'grep -rn TODO system',
    'rg foo system/',
    'rg -e TODO system/',
    'rg -n -i --hidden TODO system',
    "find system -name '*.ts'",
    'ls -R lab',
    'ls -la',
    'git grep TODO -- system',
    'tree lab',
    'du -sh .',
    'git status',
  ]) {
    allow(bash(cmd, main), paths);
  }
  for (const cmd of [
    'grep -r TODO .',
    'grep -r TODO',
    'rg foo',
    'rg foo .',
    'rg foo ./',
    "find -name '*.ts'",
    "find . -name '*.ts'",
    'ls -R',
    'ls -R .',
    'git grep TODO',
    'tree',
    'du -a',
  ]) {
    deny(bash(cmd, main), paths);
  }
});

test('shell: the deny reason names the folder to leave out', () => {
  const { main, paths } = fakeTree();
  const r = isProtectedAccess(bash('grep -r TODO .', main), paths);
  assert.match(r ?? '', /Recursive search/);
  assert.match(r ?? '', /`user-data`/);
  assert.match(isProtectedAccess(bash('grep -R TODO system', main), paths) ?? '', /symlink/);
});

test('Grep tool: a path that is or contains a protected path is denied, whatever its glob', () => {
  const { S, P, main, paths } = fakeTree();
  const other = join(S, 'other');
  for (const ti of [
    { pattern: 'FAKE', path: P },
    { pattern: 'FAKE', path: S },
    { pattern: 'FAKE', path: main },
    { pattern: 'FAKE', path: '.' },
    { pattern: 'FAKE', path: main, glob: '!user-data' },
    { pattern: 'FAKE', path: main, glob: '*.ts' },
    { pattern: 'FAKE', path: main, type: 'ts' },
    { pattern: 'FAKE', path: `${S}/proj` },
  ]) {
    deny(tool('Grep', ti, main), paths);
  }
  deny(tool('Grep', { pattern: 'FAKE' }, main), paths);
  deny(tool('grep_search', { Query: 'FAKE', SearchPath: P }, other), paths);
  for (const ti of [
    { pattern: 'FAKE', path: join(main, 'system') },
    { pattern: 'FAKE', path: 'system' },
    { pattern: 'FAKE', path: other },
    { pattern: 'FAKE', path: `${P}/notes` },
  ]) {
    allow(tool('Grep', ti, main), paths);
  }
  allow(tool('Grep', { pattern: 'FAKE' }, other), paths);
});

test('Glob tool: a search root that is or contains a protected path is denied', () => {
  const { S, P, main, paths } = fakeTree();
  const other = join(S, 'other');
  for (const ti of [
    { pattern: '**/*', path: P },
    { pattern: '*.md', path: P },
    { pattern: '**/*.ts', path: main },
    { pattern: '.env*', path: `${P}/secrets` },
    { pattern: `${P}/*/x` },
    { pattern: '../prot/**' },
    { pattern: 'a/*/../../../prot/x' },
  ]) {
    deny(tool('Glob', ti, other), paths);
  }
  deny(tool('Glob', { pattern: '**/*' }, main), paths);
  for (const ti of [
    { pattern: 'system/**/*.ts' },
    { pattern: '**/*.ts', path: join(main, 'system') },
    { pattern: '**/*', path: other },
    { pattern: `${P}/notes/*.txt` },
  ]) {
    allow(tool('Glob', ti, main), paths);
  }
});

test('Glob tool: brace patterns are expanded before the search root is worked out', () => {
  const { main, paths } = fakeTree();
  for (const pattern of [
    'system/{..,x}/../user-data/config/secrets/*',
    'system/{..,x}/user-data/config/*',
    'system/.{.,}/user-data/config/*',
    'system/x{/../..,}/user-data/*',
    'system/*{..}/user-data/*',
  ]) {
    deny(tool('Glob', { pattern }, main), paths);
  }
  for (const pattern of ['system/**/*.ts', 'system/**/*.{ts,tsx}', 'lab/{a,b}/*.md']) {
    allow(tool('Glob', { pattern }, main), paths);
  }
});
