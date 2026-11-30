import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CORE_NO_EMBED_KINDS,
  deniedKindSql,
  embeddableKindSql,
  noEmbedKinds,
  setExtraNoEmbedKindsForTests,
  shouldEmbed,
} from './embed-policy.ts';

// Isolate tests from whatever user-data/config/cognition.yaml contains.
setExtraNoEmbedKindsForTests([]);

test('embeds high-value recall kinds', () => {
  assert.equal(shouldEmbed('knowledge.doc'), true);
  assert.equal(shouldEmbed('belief.update'), true);
  assert.equal(shouldEmbed('conversation.claude-code'), true);
  assert.equal(shouldEmbed('journal.review'), true);
  assert.equal(shouldEmbed('biographer.extracted'), true);
});

test('skips operational ack kinds', () => {
  assert.equal(shouldEmbed('invariant.check'), false);
  assert.equal(shouldEmbed('daemon.start'), false);
  assert.equal(shouldEmbed('daemon.shutdown'), false);
});

test('skips any *.tick kind via suffix rule', () => {
  assert.equal(shouldEmbed('integration.tick'), false);
  assert.equal(shouldEmbed('integration.finance_quote.tick'), false);
  assert.equal(shouldEmbed('some.future.tick'), false);
});

test('skips built-in high-volume low-value integration records and telemetry', () => {
  assert.equal(shouldEmbed('integration.chrome.visit'), false);
  assert.equal(shouldEmbed('weather.current'), false);
  assert.equal(shouldEmbed('league.standings'), false);
  // Prose-bearing neighbours still embed.
  assert.equal(shouldEmbed('league.game'), true);
});

test('merges configured extension no_embed_kinds into shouldEmbed and SQL predicates', () => {
  setExtraNoEmbedKindsForTests(['ledger.transaction', 'sensor.sleep', 'radio.played']);
  try {
    assert.equal(shouldEmbed('ledger.transaction'), false);
    assert.equal(shouldEmbed('sensor.sleep'), false);
    assert.equal(shouldEmbed('radio.played'), false);
    assert.equal(shouldEmbed('sensor.summary'), true);

    const ok = embeddableKindSql('e.kind');
    const denied = deniedKindSql('e.kind');
    assert.deepEqual(new Set(ok.params), new Set(noEmbedKinds()));
    assert.deepEqual(new Set(denied.params), new Set(noEmbedKinds()));
    assert.ok(ok.params.includes('ledger.transaction'));
    assert.ok(denied.params.includes('sensor.sleep'));
  } finally {
    setExtraNoEmbedKindsForTests([]);
  }
});

test('CORE_NO_EMBED_KINDS membership matches shouldEmbed for exact kinds', () => {
  for (const kind of CORE_NO_EMBED_KINDS) {
    assert.equal(shouldEmbed(kind), false, `${kind} should not embed`);
  }
});

test('embeddableKindSql produces a predicate that excludes denied + .tick kinds', () => {
  const { sql, params } = embeddableKindSql('e.kind');
  // The predicate references the column and a .tick guard; params cover the exact denylist.
  assert.match(sql, /e\.kind NOT IN/);
  assert.match(sql, /NOT LIKE '%\.tick'/);
  assert.deepEqual(new Set(params), new Set(noEmbedKinds()));
});

test('deniedKindSql is the logical inverse of embeddableKindSql', () => {
  const { sql, params } = deniedKindSql('e.kind');
  assert.match(sql, /e\.kind IN/);
  assert.match(sql, /LIKE '%\.tick'/);
  assert.doesNotMatch(sql, /NOT IN/);
  assert.deepEqual(new Set(params), new Set(noEmbedKinds()));
});

test('the SQL predicates agree with shouldEmbed for suffix rules (*.tick, *.standings)', () => {
  const ok = embeddableKindSql('k');
  const denied = deniedKindSql('k');
  assert.match(ok.sql, /NOT LIKE '%\.tick'/);
  assert.match(ok.sql, /NOT LIKE '%\.standings'/);
  assert.match(denied.sql, /LIKE '%\.standings'/);
  assert.equal(shouldEmbed('league.standings'), false);
});
