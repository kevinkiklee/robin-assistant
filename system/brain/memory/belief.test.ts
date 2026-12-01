import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setClock } from '../../lib/clock.ts';
import { setOperatorProfileForTests } from '../../lib/operator-profile.ts';
import {
  type BeliefRecord,
  believe,
  canonicalizeTopic,
  normalizeTopic,
  recallBelief,
} from './belief.ts';
import { closeDb, openDb } from './db.ts';
import { ingest } from './ingest.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';
import { CURATED_TIER, LOCAL_VEC_DIMS, writeLocalVec } from './vec-local.ts';
import { quantizeToInt8Json } from './vec-quantize.ts';

// Fixtures name the operator "Sam"; pin the profile so the name-aware topic and
// claim filters see it instead of whatever user-data/config/operator.yaml holds.
setOperatorProfileForTests({
  name: 'Sam',
  context: null,
  aliases: [],
  privateTerms: [],
  home: null,
});

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'robin-belief-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(db, allMigrations);
  return db;
}

test('belief: write then recall current truth', () => {
  const db = freshDb();
  believe(db, null, {
    topic: 'sleep.recovery',
    claim: 'dips after late nights',
    date: '2026-05-23',
  });
  const b = recallBelief(db, { topic: 'sleep.recovery' });
  assert.ok(b && !Array.isArray(b));
  assert.equal((b as BeliefRecord).claim, 'dips after late nights');
  closeDb(db);
});

test('belief: normalize collides _ and - and case', () => {
  assert.equal(normalizeTopic('Sleep.Recovery_X'), normalizeTopic('sleep.recovery-x'));
});

test('canonicalizeTopic strips negation and modifier tokens', () => {
  const cases: Array<[string, string]> = [
    ['no-bakery-apprenticeship', 'bakery-apprenticeship'],
    ['bakery-apprenticeship-claim', 'bakery-apprenticeship'],
    ['bakery-apprenticeship-status', 'bakery-apprenticeship'],
    ['not-moving-to-sf', 'moving-to-sf'],
    ['sams-current-employer', 'employer'],
    ['medications-examplamide', 'medications-examplamide'], // no stopwords → unchanged
    ['home-location', 'home-location'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(canonicalizeTopic(input), expected, input);
  }
});

test('canonicalizeTopic strips the operator name only when one is configured', () => {
  setOperatorProfileForTests({
    name: 'Sam Rivera',
    context: null,
    aliases: [],
    privateTerms: [],
    home: null,
  });
  try {
    // First name only, plus the apostrophe-less possessive.
    assert.equal(canonicalizeTopic('sam-city'), 'city');
    assert.equal(canonicalizeTopic('sams-city'), 'city');
    assert.equal(canonicalizeTopic('rivera-city'), 'rivera-city');
    setOperatorProfileForTests({
      name: null,
      context: null,
      aliases: [],
      privateTerms: [],
      home: null,
    });
    assert.equal(canonicalizeTopic('sam-city'), 'sam-city');
  } finally {
    setOperatorProfileForTests({
      name: 'Sam',
      context: null,
      aliases: [],
      privateTerms: [],
      home: null,
    });
  }
});

test('canonicalizeTopic never returns empty — all-stopword slugs fall back to the input', () => {
  assert.equal(canonicalizeTopic('no-claim'), 'no-claim');
  assert.equal(canonicalizeTopic('current-status'), 'current-status');
});

test('canonicalizeTopic is idempotent', () => {
  const once = canonicalizeTopic('no-bakery-apprenticeship-claim');
  assert.equal(canonicalizeTopic(once), once);
});

test('belief: opposing claim under a negated slug supersedes the same head', () => {
  const db = freshDb();
  const a = believe(db, null, {
    topic: 'bakery-apprenticeship',
    claim: 'Sam has a bakery apprenticeship',
    date: '2026-06-10',
  });
  const b = believe(db, null, {
    topic: 'no-bakery-apprenticeship',
    claim: 'Sam does not have a bakery apprenticeship',
    date: '2026-06-11',
  });
  assert.equal(b.supersededEventId, a.eventId); // one chain, not two heads
  assert.equal(b.topic, 'bakery-apprenticeship'); // stored canonical
  closeDb(db);
});

test('belief: modifier slug variant supersedes the canonical head', () => {
  const db = freshDb();
  const a = believe(db, null, {
    topic: 'sf-move',
    claim: 'Sam is moving to SF in July',
    date: '2026-06-10',
  });
  const b = believe(db, null, {
    topic: 'sf-move-status',
    claim: 'Sam is moving to SF in August',
    date: '2026-06-11',
  });
  assert.equal(b.supersededEventId, a.eventId);
  closeDb(db);
});

test('belief: slug collision with dissimilar claim does NOT merge — falls back to plain-normalized topic', () => {
  const db = freshDb();
  const a = believe(db, null, {
    topic: 'coffee',
    claim: 'Sam drinks two espressos every morning',
    date: '2026-06-10',
  });
  // 'coffee-status' canonicalizes to 'coffee' but the claim is unrelated text:
  const b = believe(db, null, {
    topic: 'coffee-status',
    claim: 'The Chemex carafe cracked and was thrown out yesterday',
    date: '2026-06-11',
  });
  assert.equal(b.supersededEventId, null);
  assert.equal(b.topic, 'coffee-status'); // kept distinct — false merges are worse than duplicates
  assert.notEqual(b.eventId, a.eventId);
  closeDb(db);
});

test('belief: same stored topic always supersedes regardless of claim text (existing contract)', () => {
  const db = freshDb();
  const a = believe(db, null, {
    topic: 'coffee',
    claim: 'Sam drinks two espressos every morning',
    date: '2026-06-10',
  });
  const b = believe(db, null, {
    topic: 'coffee',
    claim: 'Completely different text about coffee gear',
    date: '2026-06-11',
  });
  assert.equal(b.supersededEventId, a.eventId);
  closeDb(db);
});

test('belief: explicit supersedes bypasses the similarity gate (retraction path)', () => {
  const db = freshDb();
  const a = believe(db, null, {
    topic: 'no-bakery-apprenticeship',
    claim: 'Sam does not have a bakery apprenticeship',
    date: '2026-06-10',
  });
  const r = believe(db, null, {
    topic: 'bakery-apprenticeship',
    claim: '(retracted)',
    retracted: true,
    supersedes: a.eventId,
    date: '2026-06-11',
  });
  assert.equal(r.supersededEventId, a.eventId); // canonical-form topic match, no similarity check
  closeDb(db);
});

test('belief: canonicalized writes carry original_topic in the payload', () => {
  const db = freshDb();
  const b = believe(db, null, {
    topic: 'no-bakery-apprenticeship',
    claim: 'x y z',
    date: '2026-06-11',
  });
  const raw = db
    .prepare(`SELECT json_extract(payload,'$.original_topic') AS o FROM events WHERE id=?`)
    .get(b.eventId) as { o: string | null };
  assert.equal(raw.o, 'no-bakery-apprenticeship');
  closeDb(db);
});

test('belief: same-day re-write upserts (no new row, no self-supersede)', () => {
  const db = freshDb();
  believe(db, null, { topic: 't', claim: 'v1', date: '2026-05-23' });
  const b = believe(db, null, { topic: 't', claim: 'v2', date: '2026-05-23' });
  const rows = db.prepare(`SELECT COUNT(*) c FROM events WHERE kind='belief.update'`).get() as {
    c: number;
  };
  assert.equal(rows.c, 1);
  assert.equal(b.supersededEventId, null);
  const cur = recallBelief(db, { topic: 't' }) as BeliefRecord;
  assert.equal(cur.claim, 'v2');
  closeDb(db);
});

test('belief: cross-day write supersedes yesterday', () => {
  const db = freshDb();
  const a = believe(db, null, { topic: 't', claim: 'v1', date: '2026-05-23' });
  const b = believe(db, null, { topic: 't', claim: 'v2', date: '2026-05-24' });
  assert.equal(b.supersededEventId, a.eventId);
  const chain = recallBelief(db, { topic: 't', history: true }) as BeliefRecord[];
  assert.equal(chain.length, 2);
  closeDb(db);
});

test('belief: explicit supersedes with wrong topic throws', () => {
  const db = freshDb();
  const a = believe(db, null, { topic: 'a', claim: 'x', date: '2026-05-23' });
  assert.throws(() =>
    believe(db, null, { topic: 'b', claim: 'y', supersedes: a.eventId, date: '2026-05-23' }),
  );
  closeDb(db);
});

test('belief: enumerate latest per topic', () => {
  const db = freshDb();
  believe(db, null, { topic: 'a', claim: 'a1', date: '2026-05-23' });
  believe(db, null, { topic: 'b', claim: 'b1', date: '2026-05-23' });
  believe(db, null, { topic: 'a', claim: 'a2', date: '2026-05-24' });
  const all = recallBelief(db, {}) as BeliefRecord[];
  assert.equal(all.length, 2);
  const a = all.find((x: BeliefRecord) => x.topic === 'a');
  assert.ok(a);
  assert.equal(a.claim, 'a2');
  closeDb(db);
});

test('belief: retraction becomes head', () => {
  const db = freshDb();
  believe(db, null, { topic: 't', claim: 'real', date: '2026-05-23' });
  believe(db, null, { topic: 't', claim: 'no longer', retracted: true, date: '2026-05-24' });
  const cur = recallBelief(db, { topic: 't' }) as BeliefRecord;
  assert.equal(cur.retracted, true);
  closeDb(db);
});

test('belief: believe() blocks dev-artifact claims on the direct write path', () => {
  const db = freshDb();
  const r = believe(db, null, {
    topic: 'robin-integration-count',
    claim: "Sam's test instance has 3 integrations installed.",
    date: '2026-06-08',
  });
  assert.equal(r.eventId, -1);
  assert.equal(r.blocked, 'dev-artifact');
  // No row was written — the topic does not exist.
  assert.equal(recallBelief(db, { topic: 'robin-integration-count' }), null);
  const count = db.prepare(`SELECT COUNT(*) c FROM events WHERE kind='belief.update'`).get() as {
    c: number;
  };
  assert.equal(count.c, 0);
  closeDb(db);
});

test('belief: a retraction of a dev-artifact topic is always allowed through', () => {
  const db = freshDb();
  // Even though the claim text is a dev-artifact, retracting it must succeed so
  // existing machinery beliefs stay removable.
  const r = believe(db, null, {
    topic: 'surrealdb-transport',
    claim: 'SurrealDB was benchmarked over a local socket.',
    retracted: true,
    date: '2026-06-08',
  });
  assert.ok(r.eventId > 0);
  assert.equal(r.blocked, undefined);
  const cur = recallBelief(db, { topic: 'surrealdb-transport' }) as BeliefRecord;
  assert.equal(cur.retracted, true);
  closeDb(db);
});

test('belief: enumerate excludes topics whose latest head is retracted', () => {
  const db = freshDb();
  believe(db, null, { topic: 'live', claim: 'still true', date: '2026-05-23' });
  believe(db, null, { topic: 'dead', claim: 'was true', date: '2026-05-23' });
  believe(db, null, { topic: 'dead', claim: 'retracted', retracted: true, date: '2026-05-24' });
  const all = recallBelief(db, {}) as BeliefRecord[];
  const topics = all.map((b) => b.topic);
  assert.ok(topics.includes('live'));
  assert.ok(!topics.includes('dead'), 'retracted topic must not surface in enumerate');
  // The topic is still readable directly (the tombstone is preserved).
  const dead = recallBelief(db, { topic: 'dead' }) as BeliefRecord;
  assert.equal(dead.retracted, true);
  closeDb(db);
});

test('belief: enumerate skips a topic-less belief.update row', () => {
  const db = freshDb();
  believe(db, null, { topic: 'live', claim: 'still true', date: '2026-05-23' });
  db.prepare(
    `INSERT INTO events (ts, kind, source, status, payload) VALUES (?, 'belief.update', 'x', 'ok', '{}')`,
  ).run('2026-09-16T20:21:12.455Z');
  const all = recallBelief(db, {}) as BeliefRecord[];
  assert.deepEqual(
    all.map((b) => b.topic),
    ['live'],
  );
  closeDb(db);
});

test('belief: same-day explicit supersede APPENDS, never self-references (append-only)', () => {
  // Regression: a same-day retraction/re-confirm must not collapse onto the row
  // it supersedes via external_id upsert (which produced supersedes===own-id and
  // dropped history). The nightly freshness + corrections-replay passes hit this.
  const db = freshDb();
  const first = believe(db, null, {
    topic: 'sam.city',
    claim: 'lives in Lakeport',
    date: '2026-05-25',
  });
  const second = believe(db, null, {
    topic: 'sam.city',
    claim: 'lives in Lakeport',
    retracted: true,
    supersedes: first.eventId,
    date: '2026-05-25',
  });
  assert.notEqual(second.eventId, first.eventId);
  const history = recallBelief(db, { topic: 'sam.city', history: true }) as BeliefRecord[];
  assert.equal(
    history.length,
    2,
    'expected 2 history rows — the supersede appended, did not upsert',
  );
  const head = recallBelief(db, { topic: 'sam.city' }) as BeliefRecord;
  assert.equal(head.eventId, second.eventId);
  assert.equal(head.supersedes, first.eventId);
  assert.notEqual(head.supersedes, head.eventId);
  assert.equal(head.retracted, true);
  closeDb(db);
});

test('belief: same-day plain re-set still upserts in place (no history pileup)', () => {
  // The append-on-supersede fix must NOT break plain same-day idempotency: two
  // "set" calls (no explicit supersedes) on one topic/day collapse to one row.
  const db = freshDb();
  believe(db, null, { topic: 'mood', claim: 'ok', date: '2026-05-25' });
  believe(db, null, { topic: 'mood', claim: 'great', date: '2026-05-25' });
  const history = recallBelief(db, { topic: 'mood', history: true }) as BeliefRecord[];
  assert.equal(history.length, 1, 'same-day plain re-set should upsert, not append');
  assert.equal(history[0].claim, 'great');
  closeDb(db);
});

test('recall_belief: resolves negated/modified query slugs to the canonical head', () => {
  // The head is stored under the canonical slug 'bakery-apprenticeship'. A query
  // using a negated or modifier-tagged variant must canonicalize to the same slug
  // and return the one head — read symmetry with the write-time canonicalizer.
  const db = freshDb();
  believe(db, null, {
    topic: 'bakery-apprenticeship',
    claim: 'Sam has a bakery apprenticeship',
    date: '2026-06-10',
  });
  const viaNegation = recallBelief(db, { topic: 'no-bakery-apprenticeship' });
  const viaModifier = recallBelief(db, { topic: 'bakery-apprenticeship-claim' });
  assert.ok(viaNegation && !Array.isArray(viaNegation));
  assert.equal((viaNegation as BeliefRecord).topic, 'bakery-apprenticeship');
  assert.deepEqual(viaModifier, viaNegation);
  closeDb(db);
});

test('recall_belief: falls back to the plain-normalized topic for unmerged legacy heads', () => {
  // Simulate a pre-C1 legacy head: a belief.update written directly via ingest()
  // under a NON-canonical slug ('coffee-status', which canonicalizes to 'coffee').
  // No 'coffee' head exists, so the canonical lookup misses; the plain-normalized
  // fallback ('coffee-status') must still resolve it.
  const db = freshDb();
  ingest(db, null, {
    kind: 'belief.update',
    source: 'belief',
    content: 'Sam switched to a Chemex this month',
    payload: {
      topic: 'coffee-status',
      supersedes: null,
      confidence: null,
      sources: [],
      retracted: false,
      provenance: 'unknown',
      verified_at: '2026-05-01T00:00:00.000Z',
      external_id: 'belief:2026-05-01:coffee-status',
    },
  });
  // Sanity: the canonical slug has no head of its own.
  assert.equal(recallBelief(db, { topic: 'coffee' }), null);
  const legacy = recallBelief(db, { topic: 'coffee-status' });
  assert.ok(legacy && !Array.isArray(legacy));
  assert.equal((legacy as BeliefRecord).topic, 'coffee-status');
  assert.equal((legacy as BeliefRecord).claim, 'Sam switched to a Chemex this month');
  closeDb(db);
});

test('recall_belief: history mode follows the same two-step canonical lookup', () => {
  // Build a 2-event canonical chain (head stored under 'bakery-apprenticeship'),
  // then query history with a negated variant slug — history mode must canonicalize
  // and return BOTH rows, symmetric with single-head mode.
  const db = freshDb();
  const a = believe(db, null, {
    topic: 'bakery-apprenticeship',
    claim: 'Sam has a bakery apprenticeship',
    date: '2026-06-10',
  });
  believe(db, null, {
    topic: 'no-bakery-apprenticeship',
    claim: 'Sam does not have a bakery apprenticeship',
    date: '2026-06-11',
  });
  const viaNegation = recallBelief(db, {
    topic: 'bakery-apprenticeship-status',
    history: true,
  }) as BeliefRecord[];
  assert.equal(viaNegation.length, 2);
  // Newest first; the older row supersededEventId chains back to the first head.
  assert.equal(viaNegation[1].eventId, a.eventId);
  assert.equal(viaNegation[0].supersedes, a.eventId);
  closeDb(db);
});

test('recall_belief: history fallback resolves a legacy head under its plain-normalized slug', () => {
  // History-mode symmetry for legacy heads: a raw legacy belief under a
  // non-canonical slug must surface via the plain-normalized fallback when the
  // canonical lookup returns nothing.
  const db = freshDb();
  ingest(db, null, {
    kind: 'belief.update',
    source: 'belief',
    content: 'legacy text',
    payload: {
      topic: 'coffee-status',
      supersedes: null,
      confidence: null,
      sources: [],
      retracted: false,
      provenance: 'unknown',
      verified_at: '2026-05-01T00:00:00.000Z',
      external_id: 'belief:2026-05-01:coffee-status',
    },
  });
  const hist = recallBelief(db, { topic: 'coffee-status', history: true }) as BeliefRecord[];
  assert.equal(hist.length, 1);
  assert.equal(hist[0].topic, 'coffee-status');
  closeDb(db);
});

// --- valid_from + as-of recall ------------------------------------------------

function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function asOfHead(db: ReturnType<typeof freshDb>, topic: string, asOf: string) {
  return recallBelief(db, { topic, asOf }) as BeliefRecord | null;
}

test('belief valid_from: backdated write is the head with and without asOf', () => {
  const db = freshDb();
  believe(db, null, { topic: 'bike.frame', claim: 'rides a steel frame', validFrom: '2020-03-01' });
  const plain = recallBelief(db, { topic: 'bike.frame' }) as BeliefRecord;
  assert.equal(plain.validFrom, '2020-03-01');
  const past = asOfHead(db, 'bike.frame', '2021-01-01');
  assert.equal(past?.claim, 'rides a steel frame');
  assert.equal(past?.validFrom, '2020-03-01');
  assert.equal(asOfHead(db, 'bike.frame', '2020-02-29'), null, 'before the first belief');
  closeDb(db);
});

test('belief valid_from: a newer write supersedes now but not as of 2021', () => {
  const db = freshDb();
  believe(db, null, { topic: 'bike.frame', claim: 'rides a steel frame', validFrom: '2020-03-01' });
  believe(db, null, {
    topic: 'bike.frame',
    claim: 'rides a carbon frame',
    date: '2000-01-01',
  });
  assert.equal(asOfHead(db, 'bike.frame', localToday())?.claim, 'rides a carbon frame');
  assert.equal(asOfHead(db, 'bike.frame', '2021-01-01')?.claim, 'rides a steel frame');
  const undated = recallBelief(db, { topic: 'bike.frame' }) as BeliefRecord;
  assert.equal(undated.validFrom, undefined);
  assert.equal('validFrom' in undated, false, 'no validFrom key when unrecorded');
  assert.equal('validFrom' in JSON.parse(JSON.stringify(undated)), false);
  closeDb(db);
});

test('belief valid_from: as-of head that is retracted returns null', () => {
  const db = freshDb();
  believe(db, null, { topic: 'bike.frame', claim: 'rides a steel frame', validFrom: '2020-03-01' });
  believe(db, null, {
    topic: 'bike.frame',
    claim: 'rides a steel frame',
    retracted: true,
    validFrom: '2022-01-01',
    date: '2000-01-01',
  });
  assert.equal(asOfHead(db, 'bike.frame', '2021-06-01')?.claim, 'rides a steel frame');
  assert.equal(asOfHead(db, 'bike.frame', '2023-01-01'), null);
  closeDb(db);
});

test('belief valid_from: invalid dates throw and write nothing', () => {
  const db = freshDb();
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const tomorrow = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  for (const bad of ['2026-02-30', '2026-13-01', tomorrow, '03/01/2020']) {
    assert.throws(
      () => believe(db, null, { topic: 'bike.frame', claim: 'x frame', validFrom: bad }),
      new Error('valid_from must be a past or present YYYY-MM-DD date'),
      bad,
    );
  }
  const n = db.prepare(`SELECT COUNT(*) AS c FROM events WHERE kind='belief.update'`).get() as {
    c: number;
  };
  assert.equal(n.c, 0);
  closeDb(db);
});

test('belief valid_from: asOf without topic throws; history path unchanged', () => {
  const db = freshDb();
  assert.throws(() => recallBelief(db, { asOf: '2021-01-01' }), /asOf requires a topic/);
  believe(db, null, { topic: 'bike.frame', claim: 'rides a steel frame', validFrom: '2020-03-01' });
  const hist = recallBelief(db, { topic: 'bike.frame', history: true }) as BeliefRecord[];
  assert.equal(hist.length, 1);
  closeDb(db);
});

function writtenDaysAgo(days: number, fn: () => void) {
  setClock(() => Date.now() - days * 86_400_000);
  try {
    fn();
  } finally {
    setClock(null);
  }
}

function localDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

test('as-of: backdated correction written today is the newest-written pick', () => {
  const db = freshDb();
  writtenDaysAgo(30, () =>
    believe(db, null, { topic: 'knit.city', claim: 'Sam lives in Leeds', date: '2000-01-01' }),
  );
  believe(db, null, {
    topic: 'knit.city',
    claim: 'Sam lives in York',
    validFrom: '2019-01-01',
    date: '2000-01-02',
  });
  assert.equal(
    (recallBelief(db, { topic: 'knit.city' }) as BeliefRecord).claim,
    'Sam lives in York',
  );
  assert.equal(asOfHead(db, 'knit.city', localToday())?.claim, 'Sam lives in York');
  assert.equal(asOfHead(db, 'knit.city', '2020-06-01')?.claim, 'Sam lives in York');
  assert.equal(asOfHead(db, 'knit.city', '2018-06-01'), null);
  closeDb(db);
});

test('as-of: a later undated write wins from its own date on', () => {
  const db = freshDb();
  writtenDaysAgo(730, () =>
    believe(db, null, {
      topic: 'knit.city',
      claim: 'Sam lives in York',
      validFrom: '2019-01-01',
      date: '2000-01-01',
    }),
  );
  writtenDaysAgo(365, () =>
    believe(db, null, { topic: 'knit.city', claim: 'Sam lives in Leeds', date: '2000-01-02' }),
  );
  assert.equal(asOfHead(db, 'knit.city', localDaysAgo(548))?.claim, 'Sam lives in York');
  assert.equal(asOfHead(db, 'knit.city', localToday())?.claim, 'Sam lives in Leeds');
  closeDb(db);
});

test('as-of: invalid asOf values and as_of with history throw', () => {
  const db = freshDb();
  believe(db, null, { topic: 'knit.city', claim: 'Sam lives in York' });
  for (const bad of ['yesterday', '2025-02-30', '03/01/2025', '']) {
    assert.throws(
      () => recallBelief(db, { topic: 'knit.city', asOf: bad }),
      new Error('as_of must be a YYYY-MM-DD date'),
      JSON.stringify(bad),
    );
  }
  assert.throws(
    () => recallBelief(db, { topic: 'knit.city', asOf: '2025-01-01', history: true }),
    new Error('as_of cannot be combined with history'),
  );
  // a future date is allowed and behaves like today
  assert.equal(asOfHead(db, 'knit.city', '2999-01-01')?.claim, 'Sam lives in York');
  closeDb(db);
});

test('believe() drops vectors and nulls embedding for superseded and retracted beliefs', () => {
  const db = freshDb();
  const embedBoth = (eventId: number) => {
    const { content_ref } = db
      .prepare(`SELECT content_ref FROM events WHERE id = ?`)
      .get(eventId) as { content_ref: number };
    db.prepare(`UPDATE events_content SET embedding = ? WHERE id = ?`).run(
      Buffer.from([1]),
      content_ref,
    );
    db.prepare(`INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`).run(
      BigInt(content_ref),
      CURATED_TIER,
      quantizeToInt8Json(new Array(3072).fill(0.05)),
    );
    writeLocalVec(db, content_ref, new Array(LOCAL_VEC_DIMS).fill(0.03), { tier: CURATED_TIER });
    return content_ref;
  };
  const stateOf = (contentId: number) => ({
    emb: (
      db.prepare(`SELECT embedding FROM events_content WHERE id = ?`).get(contentId) as {
        embedding: Buffer | null;
      }
    ).embedding,
    gem: (
      db.prepare(`SELECT count(*) AS n FROM events_vec WHERE rowid = ?`).get(BigInt(contentId)) as {
        n: number;
      }
    ).n,
    loc: (
      db
        .prepare(`SELECT count(*) AS n FROM events_vec_local WHERE rowid = ?`)
        .get(BigInt(contentId)) as { n: number }
    ).n,
  });

  // 1. Implicit cross-day supersede drops old vectors
  const a = believe(db, null, {
    topic: 'bread.hydration',
    claim: 'targets 70% hydration',
    date: '2026-06-01',
  });
  const aCid = embedBoth(a.eventId);
  const b = believe(db, null, {
    topic: 'bread.hydration',
    claim: 'targets 76% hydration',
    date: '2026-06-02',
  });
  const bCid = embedBoth(b.eventId);
  assert.deepEqual(stateOf(aCid), { emb: null, gem: 0, loc: 0 });
  assert.equal(stateOf(bCid).gem, 1);
  assert.equal(stateOf(bCid).loc, 1);

  // 2. Explicit retraction drops both superseded head and retraction row vectors
  const r = believe(db, null, {
    topic: 'bread.hydration',
    claim: 'retracted hydration target',
    retracted: true,
    supersedes: b.eventId,
    date: '2026-06-02',
  });
  const rCid = (
    db.prepare(`SELECT content_ref FROM events WHERE id = ?`).get(r.eventId) as {
      content_ref: number;
    }
  ).content_ref;
  assert.deepEqual(stateOf(bCid), { emb: null, gem: 0, loc: 0 });
  assert.deepEqual(stateOf(rCid), { emb: null, gem: 0, loc: 0 });

  // 3. Same-day retraction without explicit supersedes (upserts in place) drops existing vectors
  const c = believe(db, null, {
    topic: 'tire.width',
    claim: 'rides 28mm tires',
    date: '2026-06-03',
  });
  const cCid = embedBoth(c.eventId);
  believe(db, null, {
    topic: 'tire.width',
    claim: 'retracted tire width',
    retracted: true,
    date: '2026-06-03',
  });
  assert.deepEqual(stateOf(cCid), { emb: null, gem: 0, loc: 0 });
  closeDb(db);
});

test('recallBelief({ topic }) and recallBelief({ limit }) query belief_heads and exclude retracted heads in enumerate', () => {
  const db = freshDb();
  believe(db, null, { topic: 'chain.lube', claim: 'uses wax', date: '2026-06-01' });
  believe(db, null, { topic: 'chain.lube', claim: 'uses hot melt wax', date: '2026-06-02' });
  believe(db, null, { topic: 'yarn.fiber', claim: 'merino wool', date: '2026-06-03' });
  believe(db, null, { topic: 'old.habit', claim: 'old note', date: '2026-06-01' });
  believe(db, null, {
    topic: 'old.habit',
    claim: 'retracted',
    retracted: true,
    date: '2026-06-04',
  });

  const sqlSeen: string[] = [];
  const origPrepare = db.prepare.bind(db);
  (db as { prepare: unknown }).prepare = (sql: string) => {
    sqlSeen.push(sql);
    return origPrepare(sql);
  };

  const single = recallBelief(db, { topic: 'chain-lube' }) as BeliefRecord;
  assert.equal(single.claim, 'uses hot melt wax');
  assert.equal(single.retracted, false);
  assert.ok(
    sqlSeen.some((s) => /\bFROM\s+belief_heads\b/i.test(s)),
    'single-topic recallBelief must query belief_heads',
  );

  const dead = recallBelief(db, { topic: 'old-habit' }) as BeliefRecord;
  assert.equal(dead.retracted, true);

  sqlSeen.length = 0;
  const all = recallBelief(db, { limit: 10 }) as BeliefRecord[];
  assert.deepEqual(
    all.map((b) => b.topic),
    ['yarn-fiber', 'chain-lube'],
  );
  assert.ok(
    sqlSeen.some((s) => /\bFROM\s+belief_heads\b/i.test(s)),
    'enumerate recallBelief must query belief_heads',
  );
  closeDb(db);
});

test('recallBelief falls back cleanly on pre-047 schema without belief_heads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'robin-belief-pre047-'));
  mkdirSync(join(dir, 'state', 'db'), { recursive: true });
  const db = openDb(join(dir, 'state', 'db', 'robin.sqlite'));
  applyMigrations(
    db,
    allMigrations.filter((m) => m.version < 47),
  );
  believe(db, null, { topic: 'oven.rack', claim: 'middle rack', date: '2026-06-01' });
  believe(db, null, { topic: 'oven.rack', claim: 'bottom rack', date: '2026-06-02' });
  const cur = recallBelief(db, { topic: 'oven.rack' }) as BeliefRecord;
  assert.equal(cur.claim, 'bottom rack');
  const all = recallBelief(db, { limit: 10 }) as BeliefRecord[];
  assert.equal(all.length, 1);
  assert.equal(all[0].claim, 'bottom rack');
  closeDb(db);
});
