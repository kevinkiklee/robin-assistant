import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

test('robin doctor: runs against a fresh user-data and reports JSON', () => {
  const userData = mkdtempSync(join(tmpdir(), 'robin-doctor-int-'));
  const home = join(userData, 'home');
  mkdirSync(home);
  // Off macOS, auto-land has no OS sandbox and doctor warns while it's on (by
  // design). A fresh Linux install is expected to turn it off, so this one does.
  if (process.platform !== 'darwin') {
    mkdirSync(join(userData, 'config'), { recursive: true });
    writeFileSync(join(userData, 'config', 'policies.yaml'), 'agent:\n  auto_land: false\n');
  }
  // `pnpm robin` hardcodes ROBIN_USER_DATA_DIR=./user-data in package.json which
  // clobbers our test env. Invoke the CLI source directly through tsx so the
  // test actually runs against the fresh tmp dir it just created. Isolate HOME
  // and XDG_CONFIG_HOME too so invariants like `agy.plugin_healthy` don't read
  // the developer's live `~/.gemini/config/plugins/robin` and trip on a
  // ROBIN_USER_DATA_DIR mismatch against this throwaway dir.
  const cliPath = resolve(import.meta.dirname, '..', '..', 'surfaces', 'cli', 'index.ts');
  const out = execFileSync('node', ['--import', 'tsx', cliPath, 'doctor', '--json'], {
    env: {
      ...process.env,
      ROBIN_USER_DATA_DIR: userData,
      XDG_CONFIG_HOME: join(userData, 'xdg-config'),
      HOME: home,
    },
    encoding: 'utf8',
  });
  // pnpm wraps stdout; find the JSON braces
  const start = out.indexOf('{');
  const end = out.lastIndexOf('}');
  interface DoctorCheck {
    name: string;
    status: 'ok' | 'warn' | 'fail';
  }
  interface DoctorReport {
    robin_version: string;
    checks: DoctorCheck[];
    summary: { fail: number };
  }
  const json = JSON.parse(out.slice(start, end + 1)) as DoctorReport;
  assert.equal(typeof json.robin_version, 'string');
  assert.ok(Array.isArray(json.checks));
  assert.equal(
    json.summary.fail,
    0,
    `unexpected failures: ${JSON.stringify(json.checks.filter((c) => c.status === 'fail'))}`,
  );
});
