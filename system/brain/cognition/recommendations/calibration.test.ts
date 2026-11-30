import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from '../../memory/db.ts';
import { allMigrations, applyMigrations } from '../../memory/migrations/index.ts';
import { calibrate, domainCaps, type RecommendationsCalibration } from './calibration.ts';
import { insertRecommendation, listRecommendations, resolveRecommendation } from './store.ts';

const OPTS = { minResolved: 20, lowRatio: 0.5, lowCap: 1 };

function cal(over: Partial<RecommendationsCalibration>): RecommendationsCalibration {
  return {
    open: 0,
    acted: 0,
    expired: 0,
    declined: 0,
    actedRate: null,
    byDomain: [],
    hold: { held: 0, contrary: 0, lapsed: 0, open: 0 },
    suppressed: 0,
    ...over,
  };
}

test('a low-acted domain with enough history is capped at 1', () => {
  // baking: 2 acted of 40; knitting: 20 acted of 40 → overall 22/80 = 0.275; baking 0.05 < 0.1375
  const c = cal({
    actedRate: 22 / 80,
    byDomain: [
      { domain: 'baking', acted: 2, resolved: 40 },
      { domain: 'knitting', acted: 20, resolved: 40 },
    ],
  });
  assert.deepEqual(domainCaps(c, OPTS), { baking: 1 });
});

test('a domain under minResolved is never capped', () => {
  const c = cal({
    actedRate: 0.5,
    byDomain: [
      { domain: 'baking', acted: 0, resolved: 19 },
      { domain: 'knitting', acted: 40, resolved: 41 },
    ],
  });
  assert.deepEqual(domainCaps(c, OPTS), {});
});

test('domainCaps is empty when the overall acted rate is null', () => {
  const c = cal({ actedRate: null, byDomain: [{ domain: 'baking', acted: 0, resolved: 50 }] });
  assert.deepEqual(domainCaps(c, OPTS), {});
});

test('a domain exactly at the threshold ratio is not capped', () => {
  const c = cal({ actedRate: 0.4, byDomain: [{ domain: 'baking', acted: 8, resolved: 40 }] });
  // 0.2 is not < 0.5 * 0.4
  assert.deepEqual(domainCaps(c, OPTS), {});
});

test('follow-up rows never enter calibrate (kind filter upstream)', () => {
  // calibrate adds no kind filter of its own: the default listing already excludes follow-ups.
  const dir = mkdtempSync(join(tmpdir(), 'robin-calibration-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  const rec = insertRecommendation(db, {
    subject: 'Sourdough starter',
    claim: 'try a rye starter',
    verdict: 'try',
    domain: 'creative',
  });
  resolveRecommendation(db, rec.id, { status: 'acted', outcome: 'acted' });
  const followup = insertRecommendation(db, {
    subject: 'Wool swatch',
    claim: 'follow up on the swatch',
    domain: 'creative',
    kind: 'followup',
  });
  resolveRecommendation(db, followup.id, { status: 'expired', outcome: 'not_acted' });

  const c = calibrate(listRecommendations(db));
  assert.equal(c.acted, 1);
  assert.equal(c.expired, 0);
  assert.deepEqual(c.byDomain, [{ domain: 'creative', acted: 1, resolved: 1 }]);
  closeDb(db);
});
