import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isProtectedAccess, PROTECTED_READ_REASON, type ProtectedPaths } from './guard-policy.ts';
import type { HookInput } from './io.ts';

// Shell cwd tracking: `cd` flags, `pushd`/`popd`, subshells and brace groups,
// and `cd` targets that are variables or computed. Fake tree:
//   S/prot/secrets/.env   protected (dir + file)
//   S/prot/README.md      ordinary
//   S/repo/README.md      ordinary; the session cwd

function fakeTree(): { S: string; P: string; repo: string; paths: ProtectedPaths } {
  const S = realpathSync(mkdtempSync(join(tmpdir(), 'robin-cwd-')));
  const P = join(S, 'prot');
  mkdirSync(join(P, 'secrets'), { recursive: true });
  writeFileSync(join(P, 'secrets', '.env'), 'FAKE=fake-value-0101\n');
  writeFileSync(join(P, 'README.md'), 'hello\n');
  const repo = join(S, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  return {
    S,
    P,
    repo,
    paths: {
      exact: new Set([join(P, 'secrets', '.env')]),
      dirs: new Set([join(P, 'secrets')]),
    },
  };
}

const bash = (command: string, cwd: string): HookInput => ({
  session_id: 's1',
  tool_name: 'Bash',
  tool_input: { command },
  cwd,
});

// Most commands below name `secrets` or `.env`, so the raw-text backstop also
// refuses them; any deny passes. The parse-only test at the end names nothing.
function expectDenied(cmds: string[], cwd: string, paths: ProtectedPaths): void {
  for (const cmd of cmds) assert.notEqual(isProtectedAccess(bash(cmd, cwd), paths), null, cmd);
}

function expectAllowed(cmds: string[], cwd: string, paths: ProtectedPaths): void {
  for (const cmd of cmds) assert.equal(isProtectedAccess(bash(cmd, cwd), paths), null, cmd);
}

function withHome<T>(home: string, fn: () => T): T {
  const old = process.env.HOME;
  process.env.HOME = home;
  try {
    return fn();
  } finally {
    process.env.HOME = old;
  }
}

test('cd flags: -P, -L, combined flags and -- still move the cwd', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied(
    [
      `cd -P ${P} && cat secrets/.env`,
      `cd -L ${P} && cat secrets/.env`,
      `cd -- ${P} && cat secrets/.env`,
      `cd -P -- ${P} && cat secrets/.env`,
      `cd -LP ${P} && head secrets/.env`,
      `cd -P ${P}/secrets && cat .env`,
      `builtin cd -P ${P} && cat secrets/.env`,
    ],
    repo,
    paths,
  );
});

test('pushd moves the cwd like cd; popd leaves it unknown', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied(
    [
      `pushd ${P} && cat secrets/.env`,
      `pushd ${P} >/dev/null && cat secrets/.env`,
      `pushd -- ${P} && cat secrets/.env`,
      `pushd ${P}; popd; cat secrets/.env`,
      `popd && cat secrets/.env`,
    ],
    repo,
    paths,
  );
  expectAllowed(['pushd /tmp && popd', `pushd ${P} && cat README.md && popd`], repo, paths);
});

test('subshells, brace groups and nested shells track the cd inside them', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied(
    [
      `(cd ${P} && cat secrets/.env)`,
      `(cd ${P}; cat secrets/.env)`,
      `{ cd ${P}; cat secrets/.env; }`,
      `true && (cd ${P} && cat secrets/.env) || echo no`,
      `if cd ${P}; then cat secrets/.env; fi`,
      `bash -c "cd ${P} && cat secrets/.env"`,
      `sh -c 'cd ${P}; cat secrets/.env'`,
      `echo "$(cd ${P} && cat secrets/.env)"`,
    ],
    repo,
    paths,
  );
});

test('a cd target from an earlier literal assignment or $HOME is resolved', () => {
  const { S, P, repo, paths } = fakeTree();
  expectDenied(
    [
      `X=${P}; cd "$X" && cat secrets/.env`,
      `X=${P} && cd $X && cat secrets/.env`,
      `X="${P}"; cd \${X} && cat secrets/.env`,
      `X=${P}; cat "$X/secrets/.env"`,
    ],
    repo,
    paths,
  );
  withHome(S, () => {
    expectDenied(
      [
        'cd "$HOME/prot" && cat secrets/.env',
        'cd ~/prot && cat secrets/.env',
        'cd $HOME/prot/secrets && cat .env',
        'cat ~/prot/secrets/.env',
      ],
      repo,
      paths,
    );
  });
});

test('a computed or unknown cd target makes the cwd unknown: protected names are denied', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied(
    [
      `cd $(dirname ${P}/secrets) && cat .env`,
      `cd $(dirname ${P}/x) && cat secrets/.env`,
      `cd \`echo ${P}\` && cat secrets/.env`,
      'cd "$REPO" && cat secrets/.env',
      'cd "$REPO" && cat .env',
      'cd "$REPO" && cat ./config/secrets/../secrets/.env',
      'cd "$REPO/x" && grep KEY .env',
      'cd ~someone && cat secrets/.env',
      'cd "$REPO" && cd secrets && cat README.md',
      'source ./env.sh && cat .env',
      // A variable rebound under a condition, or twice, is not trusted.
      `X=/tmp; if true; then X=${P}; fi; cd $X && cat secrets/.env`,
      `X=/tmp; X=${P}; cd $X && cat secrets/.env`,
      `X=/tmp; for X in ${P}; do cd $X && cat secrets/.env; done`,
      // An unresolved prefix in a reader argument still names the file.
      'cat "$SOMEWHERE/secrets/.env"',
    ],
    repo,
    paths,
  );
  expectAllowed(
    [
      'cd "$REPO" && cat README.md',
      'cd "$REPO" && cat docs/notes.md',
      `cd $(git rev-parse --show-toplevel) && cat README.md`,
      'cd .. && ls',
      'cd - && ls',
    ],
    repo,
    paths,
  );
});

test('a shell glob that could expand to a protected path is denied', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied(
    [
      `cat ${P}/*/.env`,
      `cat ${P}/s[e]crets/.env`,
      `cat ${P}/{secrets,other}/.env`,
      `cd ${P} && cat */.env`,
      `head ${P}/sec*/*`,
      // Anything inside a protected dir is protected, so a glob that descends into one is refused.
      `cat ${P}/*/README.md`,
    ],
    repo,
    paths,
  );
  expectAllowed([`cat ${P}/*.md`, 'cat *.md', `cat ${P}/README.*`], repo, paths);
});

test('known-cwd cases that were already handled still are, and ordinary reads pass', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied([`cd ${P} && cat secrets/.env`, `cd ${P}/secrets && cat .env`], repo, paths);
  expectAllowed(
    [
      `cd ${P} && cat README.md`,
      'cat README.md',
      `cd -P ${repo} && cat README.md`,
      `X=${repo}; cd "$X" && cat README.md`,
      'grep -n TODO README.md',
    ],
    repo,
    paths,
  );
});

test('parse alone: the cwd is followed when the text names no protected file', () => {
  const { S, P, repo, paths } = fakeTree();
  const g = 's*/.e*';
  for (const cmd of [
    `cd -P ${P} && cat ${g}`,
    `cd -- ${P} && cat ${g}`,
    `pushd ${P} && cat ${g}`,
    `(cd ${P} && cat ${g})`,
    `{ cd ${P}; cat ${g}; }`,
    `bash -c "cd ${P} && cat ${g}"`,
    `X=${P}; cd "$X" && cat ${g}`,
    `cd $(dirname ${P}/x) && cat ${g}`,
    'popd && cat s*/.e*',
  ]) {
    assert.equal(isProtectedAccess(bash(cmd, repo), paths), PROTECTED_READ_REASON, cmd);
  }
  withHome(S, () => {
    assert.equal(
      isProtectedAccess(bash(`cd ~/prot && cat ${g}`, repo), paths),
      PROTECTED_READ_REASON,
    );
  });
});
