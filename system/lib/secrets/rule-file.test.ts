import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setOperatorProfileForTests } from '../operator-profile.ts';
import {
  AGY_RULE_FILE_TEXT,
  installAgyRuleFile,
  installRuleFile,
  RULE_FILE_TEXT,
  renderAgyRuleFile,
  renderRuleFile,
  uninstallAgyRuleFile,
} from './rule-file.ts';

test('RULE_FILE_TEXT and AGY_RULE_FILE_TEXT enforce automated zero-friction flow, free auto-create, and secret check', () => {
  for (const text of [RULE_FILE_TEXT, AGY_RULE_FILE_TEXT]) {
    assert.match(text, /auto-create free\/non-billing API keys without pausing/i);
    assert.match(text, /robin secret check/);
    assert.match(text, /robin secret mint/);
  }
  assert.match(AGY_RULE_FILE_TEXT, /copyNow from begin/);
  assert.match(AGY_RULE_FILE_TEXT, /select_page/);
  assert.equal(renderRuleFile().includes('{{operator}}'), false);
  assert.equal(renderAgyRuleFile().includes('{{operator}}'), false);
});

test('AGY_RULE_FILE_TEXT includes agy-specific guidance, caveats, and template', () => {
  assert.ok(!AGY_RULE_FILE_TEXT.startsWith('---'), 'AGENTS.md must not have frontmatter');
  assert.ok(AGY_RULE_FILE_TEXT.includes('{{operator}}'));
  assert.ok(AGY_RULE_FILE_TEXT.includes('run_command'));
  assert.ok(AGY_RULE_FILE_TEXT.includes('chrome-devtools'));
  assert.ok(AGY_RULE_FILE_TEXT.includes('--wait'));
  assert.match(AGY_RULE_FILE_TEXT, /PostToolUse.*does NOT redact/i);
  assert.match(AGY_RULE_FILE_TEXT, /onFailure.*block/i);
  assert.ok(Buffer.byteLength(AGY_RULE_FILE_TEXT, 'utf8') < 24_000);
});

test('installAgyRuleFile writes plugin AGENTS.md with operator filled in', () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-rule-'));
  setOperatorProfileForTests({
    name: 'Sam Rivera',
    context: null,
    aliases: [],
    privateTerms: [],
    home: null,
  });
  try {
    const path = installAgyRuleFile(root);
    assert.equal(path, join(root, '.gemini', 'config', 'plugins', 'robin', 'rules', 'AGENTS.md'));
    const text = readFileSync(path, 'utf8');
    assert.equal(text, AGY_RULE_FILE_TEXT.replaceAll('{{operator}}', 'Sam Rivera'));
    assert.ok(!text.includes('{{operator}}'));
    assert.match(text, /Never ask Sam Rivera to paste a key/);
    assert.ok(text.includes('run_command'));
    assert.ok(text.includes('chrome-devtools'));
    assert.ok(text.includes('--wait'));
    assert.match(text, /PostToolUse.*does NOT redact/i);
  } finally {
    setOperatorProfileForTests(null);
  }
});

test('uninstallAgyRuleFile removes AGENTS.md idempotently without touching Claude rule file', () => {
  const root = mkdtempSync(join(tmpdir(), 'robin-agy-rule-'));
  setOperatorProfileForTests({
    name: 'Sam Rivera',
    context: null,
    aliases: [],
    privateTerms: [],
    home: null,
  });
  try {
    const claudePath = installRuleFile(root);
    const claudeBefore = readFileSync(claudePath, 'utf8');
    const agyPath = installAgyRuleFile(root);

    assert.equal(uninstallAgyRuleFile(root), true);
    assert.equal(existsSync(agyPath), false);
    assert.equal(uninstallAgyRuleFile(root), false);
    assert.equal(readFileSync(claudePath, 'utf8'), claudeBefore);
  } finally {
    setOperatorProfileForTests(null);
  }
});
