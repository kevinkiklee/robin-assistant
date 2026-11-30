import assert from 'node:assert/strict';
import test from 'node:test';
import { detectArcs, summarizeHotEntities } from '../../cognition/dream.ts';
import { LLMDispatcher } from '../../llm/dispatcher.ts';
import type { LLMProvider } from '../../llm/types.ts';
import { openDb } from '../db.ts';
import type { EntityRow } from '../entity.ts';
import { addRelation, relatedEntities, upsertEntity, withFreshProfile } from '../entity.ts';
import { mergeEntities } from '../merge.ts';
import { allMigrations, applyMigrations } from './index.ts';

/** Local YYYY-MM-DD, `offsetDays` from today. */
function day(offsetDays: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function freshDb() {
  const db = openDb(':memory:');
  applyMigrations(db, allMigrations);
  return db;
}

test('046 adds valid_from and valid_to to relations, idempotently', () => {
  const db = openDb(':memory:');
  try {
    applyMigrations(db, allMigrations);
    const names = () =>
      (db.prepare(`PRAGMA table_info(relations)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
    assert.ok(names().includes('valid_from'));
    assert.ok(names().includes('valid_to'));
    const m = allMigrations.find((x) => x.version === 46);
    assert.ok(m, 'migration 46 missing');
    m.up(db);
    assert.equal(names().filter((n) => n === 'valid_to').length, 1);
  } finally {
    db.close();
  }
});

test('addRelation stores valid dates and nulls malformed ones without throwing', () => {
  const db = freshDb();
  try {
    const a = upsertEntity(db, 'person', 'Sam Rivera');
    const b = upsertEntity(db, 'organization', 'Acme');
    const ok = addRelation(db, a.id, 'works_at', b.id, undefined, {
      validFrom: '2020-01-31',
      validTo: '2021-02-03',
    });
    const bad = addRelation(db, a.id, 'knows', b.id, undefined, {
      validFrom: 'last spring',
      validTo: '2021-02-30',
    });
    const none = addRelation(db, a.id, 'owns', b.id);
    const row = (id: number) =>
      db.prepare(`SELECT valid_from, valid_to FROM relations WHERE id = ?`).get(id);
    assert.deepEqual(
      { ...(row(ok) as object) },
      { valid_from: '2020-01-31', valid_to: '2021-02-03' },
    );
    assert.deepEqual({ ...(row(bad) as object) }, { valid_from: null, valid_to: null });
    assert.deepEqual({ ...(row(none) as object) }, { valid_from: null, valid_to: null });
  } finally {
    db.close();
  }
});

test('relatedEntities hides relations ended yesterday or today, shows tomorrow and future-start', () => {
  const db = freshDb();
  try {
    const sam = upsertEntity(db, 'person', 'Sam Rivera');
    const past = upsertEntity(db, 'organization', 'Past Co');
    const today = upsertEntity(db, 'organization', 'Today Co');
    const later = upsertEntity(db, 'organization', 'Later Co');
    const future = upsertEntity(db, 'organization', 'Future Co');
    const open = upsertEntity(db, 'organization', 'Open Co');
    addRelation(db, sam.id, 'works_at', past.id, undefined, { validTo: day(-1) });
    addRelation(db, sam.id, 'works_at', today.id, undefined, { validTo: day(0) });
    addRelation(db, sam.id, 'works_at', later.id, undefined, { validTo: day(1) });
    addRelation(db, sam.id, 'works_at', future.id, undefined, { validFrom: day(30) });
    addRelation(db, sam.id, 'works_at', open.id);
    const names = relatedEntities(db, sam.id)
      .map((e) => e.canonical_name)
      .sort();
    assert.deepEqual(names, ['Future Co', 'Later Co', 'Open Co']);
    // Reverse direction is hidden too.
    assert.deepEqual(
      relatedEntities(db, past.id).map((e) => e.canonical_name),
      [],
    );
  } finally {
    db.close();
  }
});

test('stale-profile relation summary omits ended relations', () => {
  const db = freshDb();
  try {
    const sam = upsertEntity(db, 'person', 'Sam Rivera', 'old text');
    const gone = upsertEntity(db, 'organization', 'Gone Co');
    const here = upsertEntity(db, 'organization', 'Here Co');
    addRelation(db, sam.id, 'works_at', gone.id, undefined, { validTo: day(-2) });
    addRelation(db, sam.id, 'works_at', here.id);
    db.prepare(
      `UPDATE entities SET profile_generated_at = datetime('now','-40 days') WHERE id=?`,
    ).run(sam.id);
    const row = db.prepare('SELECT * FROM entities WHERE id = ?').get(sam.id) as EntityRow;
    const out = withFreshProfile(db, row);
    assert.equal(out.profile_stale, true);
    assert.match(out.profile ?? '', /Here Co/);
    assert.doesNotMatch(out.profile ?? '', /Gone Co/);
  } finally {
    db.close();
  }
});

test('mergeEntities still moves a relation that has ended', () => {
  const db = freshDb();
  try {
    const keep = upsertEntity(db, 'person', 'Sam Rivera');
    const drop = upsertEntity(db, 'person', 'Sam J. Rivera');
    const org = upsertEntity(db, 'organization', 'Acme');
    addRelation(db, drop.id, 'works_at', org.id, undefined, { validTo: day(-5) });
    const plan = mergeEntities(db, [{ keep: keep.id, drops: [drop.id] }], { apply: true });
    assert.equal(plan.applied, true);
    const row = db
      .prepare(`SELECT subject_id, valid_to FROM relations WHERE object_id = ?`)
      .get(org.id) as { subject_id: number; valid_to: string };
    assert.equal(row.subject_id, keep.id);
    assert.equal(row.valid_to, day(-5));
  } finally {
    db.close();
  }
});

function captureEvent(db: ReturnType<typeof freshDb>, ts: string): number {
  const c = db.prepare(`INSERT INTO events_content (ts, body) VALUES (?, ?)`).run(ts, 'body');
  const e = db
    .prepare(
      `INSERT INTO events (ts, kind, source, status, payload, content_ref) VALUES (?, 'session.captured', 'capture', 'ok', '{}', ?)`,
    )
    .run(ts, Number(c.lastInsertRowid));
  return Number(e.lastInsertRowid);
}

test('detectArcs ignores events whose only relations have ended', () => {
  const db = freshDb();
  try {
    const now = new Date();
    const a = upsertEntity(db, 'topic', 'A');
    const b = upsertEntity(db, 'topic', 'B');
    for (let i = 1; i <= 3; i++) {
      const ev = captureEvent(db, new Date(now.getTime() - i * 86_400_000).toISOString());
      addRelation(db, a.id, 'mentions', b.id, ev, { validTo: day(-1) });
    }
    assert.equal(detectArcs(db, now), 0);
  } finally {
    db.close();
  }
});

test('summarizeHotEntities leaves ended relations out of the prompt', async () => {
  const db = freshDb();
  try {
    const sam = upsertEntity(db, 'person', 'Sam', 'old profile');
    const ev = captureEvent(db, new Date().toISOString());
    const names = ['Lisbon', 'Porto', 'Tokyo'].map((n) => upsertEntity(db, 'place', n));
    const ended = upsertEntity(db, 'place', 'Oslo');
    for (const p of names) addRelation(db, sam.id, 'visited', p.id, ev);
    addRelation(db, sam.id, 'visited', ended.id, ev, { validTo: day(-1) });
    let prompt = '';
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: new Set(['summarize', 'reasoning']),
      meta: { contextWindow: 8000, inputPricePerM: 0, outputPricePerM: 0 },
      invoke: async (req) => {
        prompt = JSON.stringify(req.messages);
        return {
          text: 'profile',
          usage: { inputTokens: 0, outputTokens: 0 },
          costUsd: 0,
          latencyMs: 0,
          provider: 'mock',
        };
      },
    };
    const llm = new LLMDispatcher();
    llm.register('m', provider);
    llm.assign('summarize', 'm');
    const n = await summarizeHotEntities(db, llm, new Date(Date.now() - 1000).toISOString());
    assert.ok(n >= 1);
    assert.match(prompt, /Lisbon/);
    assert.doesNotMatch(prompt, /Oslo/);
  } finally {
    db.close();
  }
});
