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

test('shell: recursive grep, rg, ag and find over a parent of a protected dir are denied', () => {
  const { S, P, paths } = fakeTree();
  const other = join(S, 'other');
  for (const cmd of [
    `grep -r FAKE ${P}`,
    `grep -R FAKE ${P}`,
    `grep -rn FAKE ${P}`,
    `grep FAKE -r ${P}`,
    `grep --recursive FAKE ${P}`,
    `grep -d recurse FAKE ${P}`,
    `grep --directories=recurse FAKE ${P}`,
    `grep -r -e FAKE ${P}`,
    `egrep -r FAKE ${S}`,
    `grep -r FAKE /`,
    `rg FAKE ${P}`,
    `rg -e FAKE ${P}`,
    `rg --max-depth 5 FAKE ${P}`,
    `rg -i FAKE ${P} ${other}`,
    `ag FAKE ${P}`,
    `find ${P} -type f -exec cat {} +`,
    `find ${P} -type f -execdir head {} ;`,
    `find ${P} -type f | xargs cat`,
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

test('shell: exclusions are credited only when they exactly name the protected path', () => {
  const { S, P, paths } = fakeTree();
  const other = join(S, 'other');
  for (const cmd of [
    `grep -r --exclude-dir=secrets FAKE ${P}`,
    `grep -r FAKE ${P} --exclude-dir=secrets`,
    `rg -g '!secrets' FAKE ${P}`,
    `rg --glob='!secrets/' FAKE ${P}`,
    `rg -g '!**/secrets/**' FAKE ${P}`,
    `rg --iglob '!SECRETS' FAKE ${P}`,
    `grep -r --exclude=.env.local FAKE ${S}/proj`,
    `rg -g '!.env.local' FAKE ${S}/proj`,
    `rg -g '*.ts' FAKE ${S}/proj`,
    `grep -r --include=*.ts FAKE ${S}/proj`,
  ]) {
    allow(bash(cmd, other), paths);
  }
  for (const cmd of [
    `grep -r --exclude-dir=Secrets FAKE ${P}`, // grep matches names case-sensitively
    `grep -r --exclude-dir=sec* FAKE ${P}`, // a glob is not credited
    `grep -r --exclude-dir=secret FAKE ${P}`,
    `grep -r --exclude=secrets FAKE ${P}`, // --exclude skips files, not dirs
    `rg -g '!secret' FAKE ${P}`,
    `rg -g '!secrets/**' FAKE ${P}`, // anchored to the search root
    `rg -g '!secrets' -g 'sec*' FAKE ${P}`, // a positive glob can re-include it
    `rg -g '*.env' FAKE ${P}`,
    `grep -r --include=*.local FAKE ${S}/proj`,
    `grep -r --include=.env* FAKE ${S}/proj`,
    `grep -r --exclude=.env FAKE ${S}/proj`,
    `rg -g 'src/**' FAKE ${S}/proj`, // a path glob earns no include credit
  ]) {
    deny(bash(cmd, other), paths);
  }
});

test('shell: non-recursive and unrelated searches pass', () => {
  const { S, P, main, paths } = fakeTree();
  for (const cmd of [
    `grep FAKE ${P}/notes/file.txt`,
    `grep -r FAKE ${P}/notes`,
    `rg FAKE ${S}/other`,
    `find ${P} -name '*.txt'`,
    'cd .. && ls',
    'pushd /tmp && popd',
  ]) {
    allow(bash(cmd, join(S, 'other')), paths);
  }
  // From a repo root whose user-data/ holds a protected dir.
  for (const cmd of [
    'grep -r TODO system/',
    'grep -rn TODO system',
    'rg TODO system',
    'rg -e TODO system/',
    'grep -r --exclude-dir=user-data TODO .',
    "rg -g '!user-data' TODO",
    "rg -g '*.ts' TODO",
    'grep -r --include=*.ts TODO .',
    'git log | rg TODO',
    'rg TODO < notes.txt',
  ]) {
    allow(bash(cmd, main), paths);
  }
  for (const cmd of ['grep -r TODO .', 'rg TODO', 'rg TODO .', 'grep -r TODO', 'rg TODO ./']) {
    deny(bash(cmd, main), paths);
  }
});

test('shell: the deny reason names what to exclude', () => {
  const { main, paths } = fakeTree();
  const r = isProtectedAccess(bash('grep -r TODO .', main), paths);
  assert.match(r ?? '', /Recursive search/);
  assert.match(r ?? '', /--exclude-dir=user-data/);
});

test('Grep tool: an ancestor path is denied unless its glob keeps the search away', () => {
  const { S, P, main, paths } = fakeTree();
  const other = join(S, 'other');
  for (const ti of [
    { pattern: 'FAKE', path: P },
    { pattern: 'FAKE', path: S },
    { pattern: 'FAKE', path: main },
    { pattern: 'FAKE', path: main, glob: '*.env' },
    { pattern: 'FAKE', path: main, glob: '!secret' },
    { pattern: 'FAKE', path: `${S}/proj` },
  ]) {
    deny(tool('Grep', ti, other), paths);
  }
  deny(tool('Grep', { pattern: 'FAKE' }, main), paths);
  deny(tool('grep_search', { Query: 'FAKE', SearchPath: P }, other), paths);
  for (const ti of [
    { pattern: 'FAKE', path: join(main, 'system') },
    { pattern: 'FAKE', path: 'system' },
    { pattern: 'FAKE', path: main, glob: '!user-data' },
    { pattern: 'FAKE', path: main, glob: '*.ts' },
    { pattern: 'FAKE', path: P, glob: '!secrets' },
    { pattern: 'FAKE', path: other },
    { pattern: 'FAKE', path: `${P}/notes` },
  ]) {
    allow(tool('Grep', ti, main), paths);
  }
  allow(tool('Grep', { pattern: 'FAKE' }, other), paths);
});

test('Glob tool: a pattern that could list a protected file is denied', () => {
  const { S, P, main, paths } = fakeTree();
  for (const ti of [
    { pattern: '**/*', path: P },
    { pattern: '**/.env', path: main },
    { pattern: '*/.env', path: P },
    { pattern: '.env*', path: `${P}/secrets` },
    { pattern: `${P}/*/.env` },
    { pattern: '../prot/**' },
  ]) {
    deny(tool('Glob', ti, join(S, 'other')), paths);
  }
  deny(tool('Glob', { pattern: '**/*' }, main), paths);
  for (const ti of [
    { pattern: '**/*.ts', path: main },
    { pattern: '*.md', path: P },
    { pattern: '**/*.txt', path: P },
    { pattern: '**/*', path: join(S, 'other') },
  ]) {
    allow(tool('Glob', ti, main), paths);
  }
});
