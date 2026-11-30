import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  expireStaleCandidates,
  insertBeliefCandidate,
  resolveBeliefCandidate,
} from '../memory/belief-candidate.ts';
import { closeDb, openDb, type RobinDb } from '../memory/db.ts';
import { allMigrations, applyMigrations } from '../memory/migrations/index.ts';
import { composeLearningDigest, type DreamResult, renderLearningDigest } from './dream.ts';

function freshDb(): RobinDb {
  const dir = mkdtempSync(join(tmpdir(), 'robin-cand-flow-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

function baseResult(): DreamResult {
  return {
    predictionsResolved: 0,
    brierDeltaSum: 0,
    journalGenerated: false,
    entitiesSummarized: 0,
    arcsCreated: 0,
    candidatesExpired: 0,
    conflictsExpired: 0,
    candidatesDeduped: 0,
    topicsMerged: 0,
    staleFlagsRaised: 0,
    staleBeliefsFlagged: 0,
    beliefsRefreshed: 0,
    claimsRetried: 0,
    claimsRecovered: 0,
    docsIngested: 0,
    correctionsApplied: 0,
    beliefsRetracted: 0,
    candidatesPromoted: 0,
    candidatesConflicted: 0,
    candidatesMerged: 0,
    depthInsightsGenerated: 0,
    digestGenerated: false,
    hygieneRelationsDeleted: 0,
    hygieneEntitiesDeleted: 0,
    hygieneEntitiesAutoCulled: 0,
    hygieneBlocklistGrown: 0,
  };
}

test('digest renders the candidate flow line in the exact format', () => {
  const db = freshDb();
  const now = new Date();
  const mk = (topic: string, claim: string, hold?: 'operator') =>
    insertBeliefCandidate(db, { topic, claim, ...(hold ? { hold } : {}) }).id;
  const a = mk('baking.rye.hydration', 'Rye dough runs at 80 percent');
  mk('baking.oven.steam', 'Uses a steam tray for loaves');
  mk('baking.starter.feed', 'Feeds the starter twice a day', 'operator');
  const manual = mk('baking.salt.type', 'Uses flaky sea salt in focaccia');
  resolveBeliefCandidate(db, null, a, 'promote');
  resolveBeliefCandidate(db, null, manual, 'reject');

  // Expired by the pending pass (old row, expired now).
  db.prepare(
    `INSERT INTO belief_candidates (topic, claim, status, created_at)
     VALUES ('baking.old.one', 'old pending claim', 'pending', datetime('now','-30 days'))`,
  ).run();
  expireStaleCandidates(db, 14, now);
  // Expired by the conflict pass, plus an old expiry outside the 24h window.
  db.prepare(
    `INSERT INTO belief_candidates (topic, claim, status, created_at, resolved_at, resolved_reason)
     VALUES ('baking.old.two', 'old conflict claim', 'rejected', datetime('now','-60 days'),
             datetime('now'), 'stale-conflict-expiry'),
            ('baking.old.three', 'older pending claim', 'rejected', datetime('now','-60 days'),
             datetime('now','-5 days'), 'stale-pending-expiry')`,
  ).run();

  // Counters are deliberately zero: the line must come from stored rows.
  const text = renderLearningDigest(composeLearningDigest(db, baseResult(), now));
  assert.ok(text.includes('- Candidates (24h): 4 in, 1 promoted, 2 expired; 1 held pending'), text);
  closeDb(db);
});

test('digest candidate flow never throws when belief_candidates is missing', () => {
  const db = freshDb();
  db.exec('DROP TABLE belief_candidates');
  assert.doesNotThrow(() => composeLearningDigest(db, baseResult(), new Date()));
  closeDb(db);
});
