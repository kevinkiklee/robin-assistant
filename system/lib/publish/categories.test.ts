import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classify } from './categories.ts';
import {
  CATEGORIES,
  readPublishConfig,
  setPublishConfigForTests,
  UNCATEGORIZED,
} from './config.ts';

setPublishConfigForTests({});

test('valid category, no visibility', () => {
  const r = classify('Guides', undefined);
  assert.deepEqual(r, { ok: true, category: 'Guides', warnings: [] });
});

test('legacy visibility: public is accepted as a no-op', () => {
  const r = classify('Essays', 'public');
  assert.deepEqual(r, { ok: true, category: 'Essays', warnings: [] });
});

test('visibility: private → reject (private pages removed)', () => {
  const r = classify('Guides', 'private');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /removed/);
});

test('missing category → Uncategorized + warning', () => {
  const r = classify(undefined, undefined);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.category, UNCATEGORIZED);
    assert.equal(r.warnings.length, 1);
  }
});

test('empty-string category → Uncategorized + warning', () => {
  const r = classify('', '');
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.category, UNCATEGORIZED);
});

test('unknown category → reject', () => {
  const r = classify('Baking', undefined);
  assert.equal(r.ok, false);
});

test('invalid visibility → reject', () => {
  const r = classify('Essays', 'secret');
  assert.equal(r.ok, false);
});

test('non-string category → reject', () => {
  const r = classify(42, undefined);
  assert.equal(r.ok, false);
});

test('publish.yaml overrides categories, legacy_hosts, and extra_attachments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pub-cfg-'));
  try {
    // Missing file → defaults
    const def = readPublishConfig(dir);
    assert.deepEqual(def.categories, CATEGORIES);
    assert.deepEqual(def.legacyHosts, []);
    assert.equal(def.extraAttachments.size, 0);

    mkdirSync(join(dir, 'config'), { recursive: true });
    writeFileSync(
      join(dir, 'config', 'publish.yaml'),
      [
        'categories:',
        '  - Baking',
        '  - Knitting',
        'legacy_hosts:',
        '  - https://old.example.com/',
        'extra_attachments:',
        '  stl: application/octet-stream',
        '  html: text/html',
      ].join('\n'),
    );
    const custom = readPublishConfig(dir);
    assert.deepEqual(custom.categories, ['Baking', 'Knitting']);
    assert.deepEqual(custom.legacyHosts, ['https://old.example.com']);
    assert.equal(custom.extraAttachments.get('stl'), 'application/octet-stream');
    assert.equal(custom.extraAttachments.has('html'), false, 'HTML attachments stay forbidden');

    setPublishConfigForTests(custom);
    assert.deepEqual(classify('Baking', undefined), {
      ok: true,
      category: 'Baking',
      warnings: [],
    });
    assert.equal(classify('Guides', undefined).ok, false);
  } finally {
    setPublishConfigForTests({});
    rmSync(dir, { recursive: true, force: true });
  }
});
