import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { closeDb, openDb } from './db.ts';
import { addRelation, upsertEntity } from './entity.ts';
import { mergeEntities, resolveEntityRef } from './merge.ts';
import { allMigrations, applyMigrations } from './migrations/index.ts';

function freshDb() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'merge-test-')), 'test.db'));
  applyMigrations(db, allMigrations);
  return db;
}

const count = (db: ReturnType<typeof freshDb>) =>
  (db.prepare('SELECT COUNT(*) c FROM entities').get() as { c: number }).c;

test('mergeEntities: dry run computes scale and mutates nothing', () => {
  const db = freshDb();
  const keep = upsertEntity(db, 'person', 'Sam Rivera');
  const drop = upsertEntity(db, 'person', 'Sam J. Rivera');
  const s = upsertEntity(db, 'service', 'SoundWave');
  addRelation(db, keep.id, 'uses', s.id);
  addRelation(db, drop.id, 'uses', s.id); // dup after merge
  addRelation(db, keep.id, 'knows', drop.id); // self-loop after merge
  addRelation(db, drop.id, 'owns', s.id); // distinct predicate, preserved

  const before = count(db);
  const plan = mergeEntities(db, [{ keep: keep.id, drops: [drop.id] }]); // no apply
  assert.equal(plan.applied, false);
  assert.equal(plan.totals.entitiesRemoved, 1);
  assert.equal(plan.totals.relationsRepointed, 3);
  assert.equal(plan.totals.relationsDeduped, 1);
  assert.equal(plan.totals.selfLoopsRemoved, 1);
  // nothing changed
  assert.equal(count(db), before);
  assert.ok(db.prepare('SELECT 1 FROM entities WHERE id=?').get(drop.id), 'drop still present');
  closeDb(db);
});

test('mergeEntities: apply re-points, dedups, removes self-loops, coalesces profile', () => {
  const db = freshDb();
  const keep = upsertEntity(db, 'person', 'Sam Rivera'); // no profile
  const drop = upsertEntity(db, 'person', 'Sam J. Rivera', 'The primary user.');
  const s = upsertEntity(db, 'service', 'SoundWave');
  const other = upsertEntity(db, 'thing', 'Acme Notes');
  addRelation(db, keep.id, 'uses', s.id);
  addRelation(db, drop.id, 'uses', s.id); // collapses into the above
  addRelation(db, keep.id, 'knows', drop.id); // becomes self-loop, removed
  addRelation(db, drop.id, 'owns', other.id); // re-pointed, preserved

  const plan = mergeEntities(db, [{ keep: keep.id, drops: [drop.id] }], { apply: true });
  assert.equal(plan.applied, true);

  assert.equal(
    db.prepare('SELECT 1 FROM entities WHERE id=?').get(drop.id),
    undefined,
    'drop deleted',
  );
  const keepProfile = (
    db.prepare('SELECT profile FROM entities WHERE id=?').get(keep.id) as {
      profile: string | null;
    }
  ).profile;
  assert.equal(keepProfile, 'The primary user.', 'profile coalesced from drop');

  const rels = db
    .prepare('SELECT predicate, object_id FROM relations WHERE subject_id=? OR object_id=?')
    .all(keep.id, keep.id) as Array<{ predicate: string; object_id: number }>;
  const triples = rels.map((r) => `${r.predicate}->${r.object_id}`).sort();
  assert.deepEqual(
    triples,
    [`owns->${other.id}`, `uses->${s.id}`],
    'one uses (deduped), owns kept, no self-loop',
  );
  closeDb(db);
});

test('mergeEntities: resolves <type>:<name> refs', () => {
  const db = freshDb();
  const keep = upsertEntity(db, 'project', 'widget-kit');
  upsertEntity(db, 'project', 'widgetkit');
  const resolved = resolveEntityRef(db, 'project:widget-kit');
  assert.equal(resolved.id, keep.id);
  const plan = mergeEntities(db, [{ keep: 'project:widget-kit', drops: ['project:widgetkit'] }], {
    apply: true,
  });
  assert.equal(plan.totals.entitiesRemoved, 1);
  assert.equal(count(db), 1);
  closeDb(db);
});

test('mergeEntities: rejects chained merges, self-drop, and duplicate drops', () => {
  const db = freshDb();
  const a = upsertEntity(db, 'thing', 'A');
  const b = upsertEntity(db, 'thing', 'B');
  const c = upsertEntity(db, 'thing', 'C');
  // chained: B is both a keep and a drop
  assert.throws(
    () =>
      mergeEntities(db, [
        { keep: a.id, drops: [b.id] },
        { keep: b.id, drops: [c.id] },
      ]),
    /chained merges/,
  );
  // keep listed as its own drop
  assert.throws(() => mergeEntities(db, [{ keep: a.id, drops: [a.id] }]), /its own drop/);
  // same drop in two groups
  assert.throws(
    () =>
      mergeEntities(db, [
        { keep: a.id, drops: [c.id] },
        { keep: b.id, drops: [c.id] },
      ]),
    /more than one group/,
  );
  // unknown ref
  assert.throws(() => mergeEntities(db, [{ keep: a.id, drops: [999999] }]), /no entity with id/);
  closeDb(db);
});

test('mergeEntities: dedup keeps the survivor dates and fills gaps from the newest duplicate', () => {
  const db = freshDb();
  const keep = upsertEntity(db, 'person', 'Sam Rivera');
  const drop = upsertEntity(db, 'person', 'Sam J. Rivera');
  const acme = upsertEntity(db, 'organization', 'Acme');
  const nora = upsertEntity(db, 'person', 'Nora');
  addRelation(db, keep.id, 'works_at', acme.id, undefined, { validTo: '2020-01-01' });
  addRelation(db, drop.id, 'works_at', acme.id, undefined, {
    validFrom: '2018-01-01',
    validTo: '2022-02-02',
  });
  addRelation(db, keep.id, 'knows', nora.id);
  addRelation(db, drop.id, 'knows', nora.id, undefined, { validFrom: '2015-05-05' });
  mergeEntities(db, [{ keep: keep.id, drops: [drop.id] }], { apply: true });
  const row = (p: string) =>
    db.prepare('SELECT valid_from AS f, valid_to AS t FROM relations WHERE predicate = ?').all(p);
  assert.deepEqual(
    (row('works_at') as object[]).map((r) => ({ ...r })),
    [{ f: '2018-01-01', t: '2020-01-01' }],
  );
  assert.deepEqual(
    (row('knows') as object[]).map((r) => ({ ...r })),
    [{ f: '2015-05-05', t: null }],
  );
  closeDb(db);
});
