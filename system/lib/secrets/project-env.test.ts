import assert from 'node:assert/strict';
import test from 'node:test';
import { ENV_NAME_SAMPLES, isProjectEnvFile, PROJECT_ENV_READ_DENY } from './project-env.ts';

test('isProjectEnvFile: env-shaped basenames', () => {
  for (const p of [
    '.env',
    '.env.local',
    '.env.development.local',
    '.env.production.local',
    '.env.test.local',
    '.env.production',
    '.env.development',
    '.env.test',
    '.env.staging',
    '.env.preview',
    'apps/web/.env.local',
    '/tmp/acme-site/.env',
    '~/acme-site/.env.local',
    'acme-site/.env/',
  ]) {
    assert.equal(isProjectEnvFile(p), true, p);
  }
});

test('isProjectEnvFile: templates and other names are not env files', () => {
  for (const p of [
    '.env.example',
    '.env.sample',
    '.env.template',
    '.env.defaults',
    '.env.schema',
    '.env.local.example',
    '.env.production.sample',
    'apps/web/.env.example',
    '.envrc',
    'env',
    '.environment',
    'acme.env',
    'process.env.KEY',
    '.env.',
    '.env..local',
    'src/env.ts',
    '.',
    '..',
    '',
  ]) {
    assert.equal(isProjectEnvFile(p), false, p);
  }
});

test('isProjectEnvFile: case-folded on darwin, exact elsewhere', () => {
  const darwin = process.platform === 'darwin';
  for (const p of ['.ENV', '.Env.Local', 'apps/web/.ENV.PRODUCTION']) {
    assert.equal(isProjectEnvFile(p), darwin, p);
  }
  assert.equal(isProjectEnvFile('.ENV.EXAMPLE'), false);
});

test('every sample name is an env file', () => {
  for (const n of ENV_NAME_SAMPLES) assert.equal(isProjectEnvFile(n), true, n);
});

test('the settings Read() rules are home-anchored, any depth, one per common name', () => {
  assert.ok(PROJECT_ENV_READ_DENY.length >= 6);
  for (const r of PROJECT_ENV_READ_DENY) {
    assert.match(r, /^Read\(~\/\*\*\/\.env[^()]*\)$/, r);
    const name = r.slice('Read(~/**/'.length, -1);
    // `.env.*.local` is a pattern; its concrete form is an env file.
    assert.equal(isProjectEnvFile(name.replace('*', 'staging')), true, r);
  }
  for (const n of ['.env', '.env.local', '.env.*.local']) {
    assert.ok(PROJECT_ENV_READ_DENY.includes(`Read(~/**/${n})`), n);
  }
  // Templates are never covered (no `.env.*` catch-all).
  assert.ok(!PROJECT_ENV_READ_DENY.includes('Read(~/**/.env.*)'));
});
