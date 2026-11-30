import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isProtectedAccess, type ProtectedPaths } from './guard-policy.ts';
import type { HookInput } from './io.ts';

// The raw-text backstop, and the shell-parse gaps a review found after the cwd
// work. Fake tree:
//   S/prot/secrets/.env            protected dir + file
//   S/proj/.env.local              protected file (+ a .bak- backup)
//   S/repo/README.md, S/repo/prot/ ordinary; the session cwd is S/repo

function fakeTree(): { S: string; P: string; repo: string; paths: ProtectedPaths } {
  const S = realpathSync(mkdtempSync(join(tmpdir(), 'robin-backstop-')));
  const P = join(S, 'prot');
  const files: Record<string, string> = {
    'prot/secrets/.env': 'FAKE=fake-value-0301\n',
    'proj/.env.local': 'FAKE=fake-value-0302\n',
    'proj/.env.local.bak-7': 'FAKE=fake-value-0303\n',
    'repo/README.md': 'hello\n',
    'repo/prot/notes.txt': 'hello\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(S, rel, '..'), { recursive: true });
    writeFileSync(join(S, rel), body);
  }
  return {
    S,
    P,
    repo: join(S, 'repo'),
    paths: {
      exact: new Set([join(P, 'secrets', '.env'), join(S, 'proj', '.env.local')]),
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

function expectDenied(cmds: string[], cwd: string, paths: ProtectedPaths): void {
  for (const cmd of cmds) assert.notEqual(isProtectedAccess(bash(cmd, cwd), paths), null, cmd);
}
function expectAllowed(cmds: string[], cwd: string, paths: ProtectedPaths): void {
  for (const cmd of cmds) assert.equal(isProtectedAccess(bash(cmd, cwd), paths), null, cmd);
}

function withEnv<T>(name: string, value: string | undefined, fn: () => T): T {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  }
}

test('backstop: a command naming a protected basename is denied, whatever the parse', () => {
  const { repo, paths } = fakeTree();
  expectDenied(
    [
      `eval "cat se""crets/.e""nv"`,
      "cat $'\\x2eenv'",
      "cat $'\\056env'",
      'cat \\.env',
      'cat .e\\nv',
      'cat .e\\\nnv',
      `python3 -c "print(open('.env').read())"`,
      'node -e \'process.stdout.write(require("fs").readFileSync(".env.local"))\'',
      "bash <<'EOF'\ncat .env\nEOF",
      'cat .env.local.bak-7',
      'sh -c "$(printf \'cat .env\')"',
      'cat prot/secrets/x',
    ],
    repo,
    paths,
  );
});

test('backstop: accepted over-blocks (a harmless command that names a protected basename)', () => {
  const { repo, paths } = fakeTree();
  expectDenied(
    [
      'echo .env',
      'cp .env.example .env',
      'node --env-file=.env.local dist/server.js',
      'git check-ignore -q .env.local',
      'ls prot/secrets',
    ],
    repo,
    paths,
  );
  if (process.platform === 'darwin') expectDenied(['cat ../.ENV'], repo, paths);
});

test('backstop: ordinary commands that name no protected basename pass', () => {
  const { repo, paths } = fakeTree();
  expectAllowed(
    [
      'grep -r TODO system/',
      'cat README.md',
      'cd .. && ls',
      'git status',
      'cat .env.example',
      'cat docs/secrets.md',
      'cat my.env',
      'echo envoy',
      // A dir is matched by parent/name, so source dirs that share the name pass.
      'ls system/lib/secrets/hooks',
      'git add system/lib/secrets/hooks/guard.ts',
      'robin secret list',
    ],
    repo,
    paths,
  );
});

test('unknown cwd: a glob segment that could match a protected name is denied', () => {
  const { repo, paths } = fakeTree();
  expectDenied(['cd "$UNK" && cat s*/.e*', 'cd "$UNK" && cat */.e*'], repo, paths);
  expectAllowed(['cd "$UNK" && cat *.md'], repo, paths);
});

test('unresolved expansions: the literal parts are matched against protected names', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied(
    ['cat "$X/.env"', 'cat "$X"/secrets/.env', 'cat "$X.e"nv', `cat ${P}/sec$X`],
    repo,
    paths,
  );
  expectAllowed(['cat "$X.md"', 'cat "$X"'], repo, paths);
  // With a known cwd, the literal prefix before the unresolved part is a real
  // path (checked as one); only the part after it is matched by name.
  expectAllowed(
    ['cat lib/secrets/x-$f.ts', 'for f in a b; do cat lib/secrets/$f.md; done'],
    repo,
    paths,
  );
  expectDenied(['cd "$UNK" && cat lib/secrets/x-$f.ts'], repo, paths);
});

test('append and subscript assignments make a variable unresolved', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied(
    [`X=/tmp; X+=/../${P}; cd "$X" && cat s*/.e*`, `X=/tmp; X[0]=${P}; cd "$X" && cat s*/.e*`],
    repo,
    paths,
  );
});

test('CDPATH: a bare relative cd is unknown when CDPATH is set or the target is not local', () => {
  const { S, repo, paths } = fakeTree();
  withEnv('CDPATH', undefined, () => {
    expectDenied(
      [`CDPATH=${S} cd prot && cat s*/.e*`, `export CDPATH=${S}; cd prot && cat s*/.e*`],
      repo,
      paths,
    );
    // repo/prot exists and holds nothing protected.
    expectAllowed(['cd prot && cat s*/.e*', 'cd ./prot && cat *.txt'], repo, paths);
    expectDenied(['cd nowhere && cat s*/.e*'], repo, paths);
  });
  withEnv('CDPATH', S, () => {
    expectDenied(['cd prot && cat s*/.e*'], repo, paths);
    expectAllowed(['cd ./prot && cat *.txt'], repo, paths);
  });
});

test('cwd-changing wrappers: env -C, sudo -D, git/make/tar -C', () => {
  const { P, repo, paths } = fakeTree();
  expectDenied(
    [
      `env -C ${P} cat s*/.e*`,
      `env --chdir=${P} cat s*/.e*`,
      `env --chdir ${P} head s*/.e*`,
      `sudo -D ${P} cat s*/.e*`,
      `sudo --chdir=${P} cat s*/.e*`,
      `git -C ${P} diff --no-index s*/.e* /dev/null`,
      `make -C ${P} -f s*/.e*`,
      `tar -C ${P} -cf - s*`,
    ],
    repo,
    paths,
  );
  expectAllowed(
    [`git -C ${repo} status`, `make -C ${repo} test`, `env -C ${repo} cat README.md`],
    repo,
    paths,
  );
});

test('lexer: comments, unterminated quotes, bracket bodies and zsh glob groups', () => {
  const { S, P, repo, paths } = fakeTree();
  expectDenied(
    [
      // A quote inside a comment must not swallow the next line.
      `cat README.md # it's\ncd ${P} && cat s*/.e*`,
      // An unterminated quote leaves the cwd unknown.
      'cat s*/.e* "',
      // Bracket bodies the translator can't express match any name.
      `cd ${P} && cat [[:lower:]]ecrets/.e?v`,
      `cd ${P} && cat []s]ecrets/.e?v`,
      // zsh glob groups mid-word.
      `cd ${S}/proj && cat .e(nv.local|x)`,
    ],
    repo,
    paths,
  );
  expectAllowed(['cat README.md # a comment', 'echo "#" && cat README.md'], repo, paths);
});

test('array assignments are lexed; other glob groups that run code fail closed', () => {
  const { P, repo, paths } = fakeTree();
  const g = 's*/.e*';
  expectDenied(
    [
      `a=( $(cat ${P}/secrets/.env) )`,
      `ls *(e:'cat ${P}/secrets/.env':)`,
      // No protected name in the text: only the parse can catch these.
      `a=( $(cat ${P}/${g}) )`,
      `a+=( \`cat ${P}/${g}\` )`,
      `a[1]=( $(head ${P}/${g}) )`,
      `a=( <(cat ${P}/${g}) )`,
      `ls *(e:'true':); cat ${g}`,
      `ls *(+f); cat ${g}`,
      `ls *($(true)); cat ${g}`,
    ],
    repo,
    paths,
  );
  expectAllowed(['a=(one two) && cat README.md', 'cat *.md(.)'], repo, paths);
});

test('cwd-changing long options resolve by unique prefix; unknown ones leave the cwd unknown', () => {
  const { P, repo, paths } = fakeTree();
  const g = 's*/.e*';
  expectDenied(
    [
      `git --work-t=${P} show HEAD:secrets/.env`,
      `tar --cd ${P} -cf - secrets`,
      // Parse-only twins.
      `git --work-t=${P} diff --no-index ${g} /dev/null`,
      `git --git-d ${P}/.git diff --no-index ${g} /dev/null`,
      `git --frobnicate diff --no-index ${g} /dev/null`,
      `tar --cd ${P} -cf - s*`,
      `tar --direc=${P} -cf - s*`,
      `tar --frobnicate -cf - s*`,
      `make --dir=${P} -f ${g}`,
      `make --frobnicate -f ${g}`,
      `env --ch=${P} cat ${g}`,
      `env --frobnicate cat ${g}`,
      `sudo --chd=${P} cat ${g}`,
      `sudo --chr=${P} cat ${g}`,
      `sudo --ch=${P} cat ${g}`, // ambiguous: chdir or chroot
    ],
    repo,
    paths,
  );
  expectAllowed(
    [
      'git --no-pager log --oneline',
      'git log --stat --format=%H',
      'tar --create --gzip --file=out.tgz lib',
      'make --jobs=4 test',
      'env --unset=FOO cat README.md',
      'sudo --user=root cat README.md',
    ],
    repo,
    paths,
  );
});
