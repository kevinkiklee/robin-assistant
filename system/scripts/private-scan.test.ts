import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { secretsPaths } from '../lib/secrets/store.ts';
import {
  readScanTermsCache,
  scanTermsCachePath,
  writeScanTermsCache,
} from './private-scan-terms.mjs';

const SCRIPT = fileURLToPath(new URL('./private-scan.mjs', import.meta.url));
const HAS_DICT = existsSync('/usr/share/dict/words') || existsSync('/usr/dict/words');

/** A scratch repo + user-data with an operator profile and a memory DB. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'robin-pscan-'));
  const repo = join(root, 'repo');
  const ud = join(root, 'ud');
  mkdirSync(repo);
  mkdirSync(join(ud, 'config'), { recursive: true });
  mkdirSync(join(ud, 'state', 'db'), { recursive: true });
  writeFileSync(
    join(ud, 'config', 'operator.yaml'),
    'name: Quill Operator\naliases: [qop]\nprivate_terms: [Zephyrton]\ntimezone: Pacific/Chatham  # brief\nhome: { lat: -43.9535, lng: -176.5597, label: Waitangi }\n',
  );
  execFileSync('sqlite3', [
    join(ud, 'state', 'db', 'robin.sqlite'),
    "CREATE TABLE entities (type TEXT, canonical_name TEXT); INSERT INTO entities VALUES ('person','Wilhelmina Fakeworth'),('person','Grant Fakeworth'),('medication','fakeprin'),('financial_account','Fakebank Checking ⋯7311');", // privacy-scan:allow
  ]);
  const g = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  g('init', '-q');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'test');
  // Hermetic against a global core.fsmonitor: its daemon needs FSEvents, and when
  // macOS runs out of them git prints "could not read IPC response" to stderr,
  // which these tests read as the scanner's output.
  g('config', 'core.fsmonitor', 'false');
  return { repo, ud, g };
}

function scan(repo: string, ud: string, ...args: string[]) {
  const r = spawnSync('node', [SCRIPT, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ROBIN_USER_DATA_DIR: ud },
  });
  return { code: r.status, out: r.stderr };
}

test('private-scan --staged: blocks profile terms, memory names, and personal shapes', () => {
  const { repo, ud, g } = fixture();
  const cases: Array<[string, RegExp]> = [
    ['// ask Quill about it', /term: Quill/],
    ['const handle = "qop";', /term: qop/],
    ['trip to Zephyrton', /term: Zephyrton/],
    ["upsertEntity(db, 'person', 'Wilhelmina Fakeworth')", /term: Wilhelmina Fakeworth/],
    ['takes fakeprin mornings', /term: fakeprin/],
    ['call 211-282-0199 later', /phone: 211-282-0199/], // privacy-scan:allow
    ['mail jo.fake@gmail.com', /personal-email/], // privacy-scan:allow
    ['card ending in 7311', /account-last4: ending in 7311/], // privacy-scan:allow
    ["process.env.TZ = 'Pacific/Chatham';", /term: Pacific\/Chatham/],
    ['const HOME = { lat: -43.95, lng: -176.56 };', /home-coords: -43\.95, -176\.56/],
    ['solarTimes(-43.97, -176.54, day)', /home-coords/],
  ];
  for (const [line, expected] of cases) {
    writeFileSync(join(repo, 'f.ts'), `${line}\n`);
    g('add', 'f.ts');
    const r = scan(repo, ud, '--staged');
    assert.equal(r.code, 1, line);
    assert.match(r.out, expected, line);
  }
});

test('private-scan --staged: fictional and placeholder values pass', () => {
  const { repo, ud, g } = fixture();
  writeFileSync(
    join(repo, 'f.ts'),
    [
      "const who = 'Sam Rivera';", // fictional
      'call (555) 555-0142', // 555 = fictional exchange
      'mail sam@example.com',
      'card ending in 1234 or ⋯0000',
      'const FAR = { lat: -43.5, lng: -176.56 }; // 50 km off: not home',
      "const tz = 'UTC'; v1.20 2.3",
      'call 211-282-0199 // privacy-scan:allow', // privacy-scan:allow
    ]
      // Dictionary words that start a person entity's name are skipped — only where the
      // host has a word list (macOS does; CI's Ubuntu image doesn't, so it errs strict).
      .concat(HAS_DICT ? ['a grant for the baker'] : [])
      .join('\n'),
  );
  g('add', 'f.ts');
  assert.deepEqual(scan(repo, ud, '--staged'), { code: 0, out: '' });
});

test('private-scan --range: only lines added in the range are checked', () => {
  const { repo, ud, g } = fixture();
  writeFileSync(join(repo, 'a.ts'), 'clean\n');
  g('add', 'a.ts');
  g('commit', '-qm', 'base');
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(join(repo, 'a.ts'), 'clean\nnew line names Zephyrton\n');
  g('commit', '-qam', 'leak', '--no-verify');
  writeFileSync(join(repo, 'a.ts'), 'clean\n');
  g('commit', '-qam', 'remove it again', '--no-verify');
  // Net diff is empty, but the leaking commit is still in what gets pushed.
  const r = scan(repo, ud, '--range', base, 'HEAD');
  assert.equal(r.code, 1);
  assert.match(r.out, /a\.ts @[0-9a-f]{7}:2: term: Zephyrton/);
});

test('private-scan --range: commit messages and author identities are checked', () => {
  const { repo, ud, g } = fixture();
  writeFileSync(join(repo, 'a.ts'), 'clean\n');
  g('add', 'a.ts');
  g('commit', '-qm', 'base');
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(join(repo, 'a.ts'), 'still clean\n');
  g('add', 'a.ts');
  execFileSync('git', ['commit', '-qm', 'fix: chat with Wilhelmina Fakeworth', '--no-verify'], {
    cwd: repo,
    env: { ...process.env, GIT_AUTHOR_EMAIL: 'jo.fake@gmail.com' }, // privacy-scan:allow
  });
  const r = scan(repo, ud, '--range', base, 'HEAD');
  assert.equal(r.code, 1);
  assert.match(r.out, /\(message\/author\).*term: Wilhelmina Fakeworth/);
  assert.match(r.out, /\(message\/author\).*personal-email/);
});

test('private-scan: no profile and no memory → nothing to match, exit 0', () => {
  const { repo, g } = fixture();
  writeFileSync(join(repo, 'f.ts'), 'call 555-0100\n');
  g('add', 'f.ts');
  const empty = mkdtempSync(join(tmpdir(), 'robin-pscan-empty-'));
  assert.equal(scan(repo, empty, '--staged').code, 0);
});

test('private-scan: a line copying the operator’s own notes is caught when added', () => {
  const { repo, ud, g } = fixture();
  mkdirSync(join(ud, 'content', 'profile'), { recursive: true });
  writeFileSync(
    join(ud, 'content', 'profile', 'prefs.md'),
    'Quill alphabetizes the spice rack every Sunday before lunch.\n',
  );
  mkdirSync(join(ud, 'content', 'knowledge'), { recursive: true });
  writeFileSync(
    join(ud, 'content', 'knowledge', 'quill-diary.md'),
    'Swam the cold lagoon at dawn twice weekly.\n',
  );
  writeFileSync(
    join(ud, 'config', 'operator.yaml'),
    'name: Quill Operator\nprivate_sources:\n  - content/knowledge/quill-*.md\n',
  );
  // No name, no shape — just the operator's own sentence.
  writeFileSync(join(repo, 'f.ts'), "const note = 'alphabetizes the spice rack every sunday';\n");
  g('add', 'f.ts');
  const r = scan(repo, ud, '--staged');
  assert.equal(r.code, 1);
  assert.match(r.out, /copied-memory-text: "alphabetizes the spice rack every sunday"/);
  // A private_sources glob is honoured too.
  writeFileSync(join(repo, 'f.ts'), '// swam the cold lagoon at dawn twice weekly\n');
  g('add', 'f.ts');
  assert.match(scan(repo, ud, '--staged').out, /copied-memory-text/);
  // Unrelated prose passes; whole-tree copied-text matching is opt-in (--deep).
  writeFileSync(join(repo, 'f.ts'), "const note = 'retry the request after a short delay';\n");
  g('add', 'f.ts');
  assert.equal(scan(repo, ud, '--staged').code, 0);
});

test('private-scan: deployment hostnames from the secrets file are private; apex and public APIs are not', () => {
  const { repo, ud, g } = fixture();
  mkdirSync(join(ud, 'config', 'secrets'), { recursive: true });
  writeFileSync(
    join(ud, 'config', 'secrets', '.env'),
    [
      'TUNNEL_PUBLIC_URL=https://relay.quillsite.test/mcp',
      'SITE_URL="https://quillsite.test"',
      'LLM_BASE_URL=https://api.anthropic.com/v1',
      'LOCAL_URL=http://127.0.0.1:41273',
      'API_TOKEN=not-a-url',
    ].join('\n'),
  );
  writeFileSync(join(repo, 'f.ts'), "const origin = 'https://relay.quillsite.test';\n");
  g('add', 'f.ts');
  const r = scan(repo, ud, '--staged');
  assert.equal(r.code, 1);
  assert.match(r.out, /term: relay\.quillsite\.test/);
  assert.ok(!r.out.includes('not-a-url'), 'secret values are never printed');
  writeFileSync(
    join(repo, 'f.ts'),
    "const site = 'https://quillsite.test'; const api = 'https://api.anthropic.com';\n",
  );
  g('add', 'f.ts');
  assert.equal(scan(repo, ud, '--staged').code, 0);
});

// The OS sandbox read-denies the secrets dir (EPERM); a 000 file stands in (EACCES).
const CAN_DENY = typeof process.getuid !== 'function' || process.getuid() !== 0;

function unreadableEnv(ud: string): string {
  mkdirSync(join(ud, 'config', 'secrets'), { recursive: true });
  const env = join(ud, 'config', 'secrets', '.env');
  writeFileSync(env, 'TUNNEL_PUBLIC_URL=https://relay.quillsite.test/mcp\nAPI_TOKEN=not-a-url\n');
  chmodSync(env, 0o000);
  return env;
}

test('private-scan: an unreadable secrets file falls back to the host cache', {
  skip: !CAN_DENY,
}, () => {
  const { repo, ud, g } = fixture();
  unreadableEnv(ud);
  mkdirSync(dirname(scanTermsCachePath(ud)), { recursive: true });
  writeFileSync(
    scanTermsCachePath(ud),
    JSON.stringify({
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      hosts: ['relay.quillsite.test'],
    }),
  );
  writeFileSync(join(repo, 'f.ts'), "const origin = 'https://relay.quillsite.test';\n");
  g('add', 'f.ts');
  const r = scan(repo, ud, '--staged');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /term: relay\.quillsite\.test/);
});

test('private-scan: unreadable secrets file and no cache fails closed with the fix', {
  skip: !CAN_DENY,
}, () => {
  const { repo, ud, g } = fixture();
  unreadableEnv(ud);
  writeFileSync(join(repo, 'f.ts'), 'clean\n');
  g('add', 'f.ts');
  const r = scan(repo, ud, '--staged');
  assert.equal(r.code, 3);
  assert.match(r.out, /robin secret restart/);
  // A corrupt cache counts as missing.
  mkdirSync(dirname(scanTermsCachePath(ud)), { recursive: true });
  writeFileSync(scanTermsCachePath(ud), '{not json');
  assert.equal(scan(repo, ud, '--staged').code, 3);
});

test('private-scan-terms: the cache holds hosts only, never values', () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-pscan-cache-'));
  mkdirSync(join(ud, 'config', 'secrets'), { recursive: true });
  writeFileSync(
    join(ud, 'config', 'secrets', '.env'),
    [
      'TUNNEL_PUBLIC_URL=https://relay.quillsite.test/mcp?k=fake-value-0410',
      'SITE_URL="https://quillsite.test"',
      'LLM_BASE_URL=https://api.anthropic.com/v1',
      'API_TOKEN=fake-value-0411',
    ].join('\n'),
  );
  const r = writeScanTermsCache(ud);
  assert.equal(r.path, scanTermsCachePath(ud));
  assert.equal(r.path, secretsPaths(ud).scanTerms);
  const raw = readFileSync(r.path, 'utf8');
  assert.ok(!raw.includes('fake-value'), 'no secret value in the cache');
  assert.deepEqual(readScanTermsCache(ud), ['relay.quillsite.test']);
  // No .env at all: an empty host list, not an error.
  const empty = mkdtempSync(join(tmpdir(), 'robin-pscan-cache-'));
  assert.deepEqual(writeScanTermsCache(empty).hosts, 0);
});

test('private-scan-terms: a sandboxed writer never replaces the cache with an empty one', {
  skip: !CAN_DENY,
}, () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-pscan-cache-'));
  mkdirSync(dirname(scanTermsCachePath(ud)), { recursive: true });
  const good = JSON.stringify({ version: 1, hosts: ['relay.quillsite.test'] });
  writeFileSync(scanTermsCachePath(ud), good);
  unreadableEnv(ud);
  assert.throws(() => writeScanTermsCache(ud), /EACCES|EPERM/);
  assert.equal(readFileSync(scanTermsCachePath(ud), 'utf8'), good);
});

const CACHE_BODY = JSON.stringify({ version: 1, hosts: ['relay.quillsite.test'] });

test('private-scan-terms: the cache and its temp files live in their own dir', () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-pscan-cache-'));
  const r = writeScanTermsCache(ud);
  assert.equal(dirname(r.path), join(ud, 'state', 'runtime', 'scan-terms'));
  assert.equal(dirname(r.path), secretsPaths(ud).scanTermsDir);
  // The temp file was renamed away; nothing else is left behind.
  assert.deepEqual(readdirSync(dirname(r.path)), ['private-scan-terms.json']);
});

test('private-scan-terms: the writer never follows a symlink', () => {
  // The destination is a symlink: refused, and its target is untouched.
  const ud = mkdtempSync(join(tmpdir(), 'robin-pscan-cache-'));
  const victim = join(ud, 'victim.txt');
  writeFileSync(victim, 'keep me\n');
  mkdirSync(dirname(scanTermsCachePath(ud)), { recursive: true });
  symlinkSync(victim, scanTermsCachePath(ud));
  assert.throws(() => writeScanTermsCache(ud), /not a regular file/);
  assert.equal(readFileSync(victim, 'utf8'), 'keep me\n');
  assert.deepEqual(readdirSync(dirname(scanTermsCachePath(ud))), ['private-scan-terms.json']);
  // The cache dir is a symlink to somewhere else: refused, nothing written there.
  const ud2 = mkdtempSync(join(tmpdir(), 'robin-pscan-cache-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'robin-pscan-elsewhere-'));
  mkdirSync(join(ud2, 'state', 'runtime'), { recursive: true });
  symlinkSync(elsewhere, dirname(scanTermsCachePath(ud2)));
  assert.throws(() => writeScanTermsCache(ud2), /not a directory/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('private-scan-terms: the reader refuses a symlinked cache or cache dir', () => {
  const ud = mkdtempSync(join(tmpdir(), 'robin-pscan-cache-'));
  const real = join(ud, 'real.json');
  writeFileSync(real, CACHE_BODY);
  mkdirSync(dirname(scanTermsCachePath(ud)), { recursive: true });
  symlinkSync(real, scanTermsCachePath(ud));
  assert.equal(readScanTermsCache(ud), null);
  const ud2 = mkdtempSync(join(tmpdir(), 'robin-pscan-cache-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'robin-pscan-elsewhere-'));
  writeFileSync(join(elsewhere, 'private-scan-terms.json'), CACHE_BODY);
  mkdirSync(join(ud2, 'state', 'runtime'), { recursive: true });
  symlinkSync(elsewhere, dirname(scanTermsCachePath(ud2)));
  assert.equal(readScanTermsCache(ud2), null);
});

test('private-scan: a symlinked cache fails closed (exit 3)', { skip: !CAN_DENY }, () => {
  const { repo, ud, g } = fixture();
  unreadableEnv(ud);
  const real = join(ud, 'real.json');
  writeFileSync(real, CACHE_BODY);
  mkdirSync(dirname(scanTermsCachePath(ud)), { recursive: true });
  symlinkSync(real, scanTermsCachePath(ud));
  writeFileSync(join(repo, 'f.ts'), 'clean\n');
  g('add', 'f.ts');
  const r = scan(repo, ud, '--staged');
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /robin secret restart/);
});

test('private-scan: citations of rewritten-away commits are refused; other hex passes', () => {
  const { repo, ud, g } = fixture();
  const retired = 'feedface0123456789abcdef0123456789abcdef';
  writeFileSync(join(ud, 'config', 'retired-commits.txt'), `# dropped history\n${retired}\n`);
  for (const ref of ['feedfac', 'feedface01', retired]) {
    writeFileSync(join(repo, 'f.md'), `- Fixed the brake rub (\`${ref}\`).\n`);
    g('add', 'f.md');
    const r = scan(repo, ud, '--staged');
    assert.equal(r.code, 1, ref);
    assert.match(r.out, /retired-commit/, ref);
  }
  writeFileSync(join(repo, 'f.md'), '- color #feedfa, digest 0feedface01, sha a1b2c3d.\n');
  g('add', 'f.md');
  assert.equal(scan(repo, ud, '--staged').code, 0);
});

const head = (repo: string, rev = 'HEAD') =>
  execFileSync('git', ['rev-parse', rev], { cwd: repo, encoding: 'utf8' }).trim();

test('private-scan: a binary it cannot read is refused until that exact blob is reviewed', () => {
  const { repo, ud, g } = fixture();
  writeFileSync(join(repo, 'deck.bin'), Buffer.from([0x25, 0x50, 0x00, 0x01, 0x02]));
  writeFileSync(join(repo, 'slides.pdf'), '%PDF-1.4 no NUL byte, still opaque\n');
  g('add', 'deck.bin', 'slides.pdf');
  const r = scan(repo, ud, '--staged');
  assert.equal(r.code, 1);
  assert.match(r.out, /deck\.bin: unreviewed-binary: blob [0-9a-f]{12}/);
  assert.match(r.out, /slides\.pdf: unreviewed-binary/);
  assert.match(r.out, /reviewed-binaries\.txt/);
  // Clearing one blob clears only that blob — editing the file needs a fresh review.
  writeFileSync(
    join(ud, 'config', 'reviewed-binaries.txt'),
    `# looked at 2026-11-02\n${head(repo, ':deck.bin')}\n${head(repo, ':slides.pdf')}  # deck\n`,
  );
  assert.equal(scan(repo, ud, '--staged').code, 0);
  assert.equal(scan(repo, ud, '--tracked').code, 0);
  writeFileSync(join(repo, 'deck.bin'), Buffer.from([0x25, 0x50, 0x00, 0x09]));
  g('add', 'deck.bin');
  assert.match(scan(repo, ud, '--staged').out, /deck\.bin: unreviewed-binary/);
  assert.match(scan(repo, ud, '--tracked').out, /deck\.bin: unreviewed-binary/);
});

test('private-scan --range: binaries in the pushed commits are refused too', () => {
  const { repo, ud, g } = fixture();
  writeFileSync(join(repo, 'a.ts'), 'clean\n');
  g('add', 'a.ts');
  g('commit', '-qm', 'base');
  const base = head(repo);
  writeFileSync(join(repo, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  g('add', 'shot.png');
  g('commit', '-qm', 'add a screenshot', '--no-verify');
  const r = scan(repo, ud, '--range', base, 'HEAD');
  assert.equal(r.code, 1);
  assert.match(r.out, /shot\.png @[0-9a-f]{7}: unreviewed-binary/);
});

test('private-scan --range from zero trusts only PRIVATE_SCAN_EXCLUDE, not remote-tracking refs', () => {
  const { repo, ud, g } = fixture();
  writeFileSync(join(repo, 'a.ts'), 'names Zephyrton\n');
  g('add', 'a.ts');
  g('commit', '-qm', 'leak', '--no-verify');
  // A stale tracking ref (say, the tip of a repo that was deleted) vouches for nothing.
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const zero = '0'.repeat(40);
  const r = scan(repo, ud, '--range', zero, 'HEAD');
  assert.equal(r.code, 1);
  assert.match(r.out, /term: Zephyrton/);
  const onServer = spawnSync('node', [SCRIPT, '--range', zero, 'HEAD'], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ROBIN_USER_DATA_DIR: ud, PRIVATE_SCAN_EXCLUDE: head(repo) },
  });
  assert.equal(onServer.status, 0, 'a commit the server already holds is not re-scanned');
});

test('private-scan --range: a line added while resolving a merge is scanned', () => {
  const { repo, ud, g } = fixture();
  writeFileSync(join(repo, 'a.ts'), 'one\n');
  g('add', 'a.ts');
  g('commit', '-qm', 'base');
  const base = head(repo);
  g('checkout', '-qb', 'side');
  writeFileSync(join(repo, 'b.ts'), 'side\n');
  g('add', 'b.ts');
  g('commit', '-qm', 'side');
  g('checkout', '-q', '-');
  writeFileSync(join(repo, 'c.ts'), 'main\n');
  g('add', 'c.ts');
  g('commit', '-qm', 'main');
  g('merge', '-q', '--no-ff', '--no-commit', 'side');
  writeFileSync(join(repo, 'a.ts'), 'one\nslipped in at merge: Zephyrton\n');
  g('add', 'a.ts');
  g('commit', '-qm', 'merge side', '--no-verify');
  const r = scan(repo, ud, '--range', base, 'HEAD');
  assert.equal(r.code, 1);
  assert.match(r.out, /a\.ts @[0-9a-f]{7}:2: term: Zephyrton/);
});
