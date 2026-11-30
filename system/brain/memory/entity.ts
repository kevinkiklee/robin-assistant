import { clockDate, clockIso } from '../../lib/clock.ts';
import type { RobinDb } from './db.ts';
import { normalizeEntityName } from './normalize.ts';

export interface EntityRow {
  id: number;
  type: string;
  canonical_name: string;
  profile: string | null;
  profile_generated_at: string | null;
  created_at: string;
  updated_at: string;
}

const VALID_ENTITY_TYPES = new Set([
  'person',
  'place',
  'restaurant',
  'organization',
  'company',
  'service',
  'product',
  'gear',
  'camera',
  'lens',
  'financial_account',
  'medication',
  'event',
  'project',
  'library',
  'tool',
  'book',
  'film',
  'album',
  'artist',
  'species',
  'topic',
  'thing',
]);

export function normalizeEntityType(raw: string): string {
  const lower = raw.toLowerCase().trim();
  if (VALID_ENTITY_TYPES.has(lower)) return lower;
  return 'thing';
}

export function upsertEntity(
  db: RobinDb,
  type: string,
  canonicalName: string,
  profile?: string,
): EntityRow {
  const trimmed = canonicalName.trim();
  // Per-instance alias resolution (entity_aliases): collapse known name variants
  // to one canonical entity+type BEFORE dedup — e.g. "S. Rivera" / "Rivera, Sam"
  // / "Sam" → "Sam Rivera" (person). The LLM disambiguation is flaky on
  // initial / name-subset forms, so well-known entities (especially the
  // owner) kept re-forking into duplicates that needed manual merges. The alias
  // DATA is per-user (seeded into the instance DB, never shipped); the mechanism
  // is generic. Alias keys are stored in normalizeEntityName form (migration 033),
  // so a punctuated variant of a registered alias still resolves.
  const alias = db
    .prepare('SELECT canonical_name, canonical_type FROM entity_aliases WHERE alias = ?')
    .get(normalizeEntityName(trimmed)) as
    | { canonical_name: string; canonical_type: string | null }
    | undefined;
  const name = alias?.canonical_name ?? trimmed;
  type = normalizeEntityType(alias?.canonical_type ?? type);
  // Deduplicate on the NORMALIZED name (case, punctuation, separators, and
  // whitespace folded), regardless of type. Deterministic backstop behind the
  // LLM disambiguation step: collapses variants disambiguation misses —
  // "Lakeport Roth IRA" / "Lakeport Roth (IRA)", "quillnote" (project) / "QuillNote"
  // (tool). Prefer an exact (type, name) match; otherwise reuse the oldest
  // same-normalized-name entity (first-seen type wins). The lower() fallback
  // covers rows whose normalized_name is NULL (written outside upsertEntity).
  const nameNorm = normalizeEntityName(name);
  const exact = db
    .prepare(`SELECT * FROM entities WHERE type = ? AND canonical_name = ?`)
    .get(type, name) as EntityRow | undefined;
  const existing =
    exact ??
    (db
      .prepare(`SELECT * FROM entities WHERE normalized_name = ? ORDER BY id LIMIT 1`)
      .get(nameNorm) as EntityRow | undefined) ??
    (db
      .prepare(`SELECT * FROM entities WHERE lower(canonical_name) = lower(?) ORDER BY id LIMIT 1`)
      .get(name) as EntityRow | undefined);
  if (existing) {
    if (profile && profile !== existing.profile) {
      db.prepare(
        `UPDATE entities SET profile = ?, profile_generated_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
      ).run(profile, existing.id);
      return {
        ...existing,
        profile,
        profile_generated_at: clockIso(),
        updated_at: clockIso(),
      };
    }
    return existing;
  }
  const info = db
    .prepare(
      profile != null
        ? `INSERT INTO entities (type, canonical_name, normalized_name, profile, profile_generated_at) VALUES (?, ?, ?, ?, datetime('now'))`
        : `INSERT INTO entities (type, canonical_name, normalized_name, profile) VALUES (?, ?, ?, ?)`,
    )
    .run(type, name, nameNorm, profile ?? null);
  return db
    .prepare('SELECT * FROM entities WHERE id = ?')
    .get(Number(info.lastInsertRowid)) as EntityRow;
}

export function findEntity(db: RobinDb, query: string, type?: string): EntityRow[] {
  // Search the normalized column too: this feeds the disambiguation candidate
  // list, and a raw substring LIKE misses punctuation variants ("Lakeport Roth IRA"
  // never matches "Lakeport Roth (IRA)") — the first layer of the duplicate leak.
  const normQuery = `%${normalizeEntityName(query)}%`;
  if (type) {
    return db
      .prepare(`
      SELECT * FROM entities WHERE type = ? AND (canonical_name LIKE ? OR normalized_name LIKE ?) ORDER BY canonical_name LIMIT 20
    `)
      .all(type, `%${query}%`, normQuery) as EntityRow[];
  }
  return db
    .prepare(`
    SELECT * FROM entities WHERE canonical_name LIKE ? OR normalized_name LIKE ? ORDER BY canonical_name LIMIT 20
  `)
    .all(`%${query}%`, normQuery) as EntityRow[];
}

export function getEntity(db: RobinDb, id: number): EntityRow | null {
  const row = db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as EntityRow | undefined;
  return row ?? null;
}

/** A real calendar date in YYYY-MM-DD form, else null (dates come from model output; never throw). */
export function validDateOrNull(s: string | null | undefined): string | null {
  const m = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s) : null;
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s ? (s as string) : null;
}

function localToday(): string {
  const d = clockDate();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/**
 * SQL predicate for display readers: true unless the relation has ended
 * (`valid_to` on or before today, local date, same clock as beliefs). A future
 * `valid_from` still shows. Pass `''` for a table without an alias. Merge and
 * hygiene do not use this: they read every row. Evaluated per call (the date is
 * baked into the string): never hoist it into a module-level prepared statement.
 */
export function relationLiveSql(alias = 'r'): string {
  const col = alias ? `${alias}.valid_to` : 'valid_to';
  return `(${col} IS NULL OR ${col} > '${localToday()}')`;
}

export function addRelation(
  db: RobinDb,
  subjectId: number,
  predicate: string,
  objectId: number,
  sourceEventId?: number,
  dates?: { validFrom?: string | null; validTo?: string | null },
): number {
  const normalized = predicate.trim().replace(/\s+/g, '_').toLowerCase();
  const info = db
    .prepare(`
    INSERT INTO relations (subject_id, predicate, object_id, ts, source_event_id, valid_from, valid_to)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
    .run(
      subjectId,
      normalized,
      objectId,
      clockIso(),
      sourceEventId ?? null,
      validDateOrNull(dates?.validFrom),
      validDateOrNull(dates?.validTo),
    );
  return Number(info.lastInsertRowid);
}

const PROFILE_STALE_DAYS = 30;

/**
 * Deterministic relation summary — the no-LLM fallback served when an entity
 * profile is stale (spec §C4). Pulls the 5 most recent relations and formats
 * them as human-readable lines. Returns null when the entity has no relations.
 */
function relationSummary(db: RobinDb, entityId: number, name: string): string | null {
  const rows = db
    .prepare(
      `SELECT r.predicate,
              CASE WHEN r.subject_id = ? THEN obj.canonical_name ELSE sub.canonical_name END AS other,
              CASE WHEN r.subject_id = ? THEN 'subject' ELSE 'object' END AS role
         FROM relations r
         JOIN entities sub ON sub.id = r.subject_id
         JOIN entities obj ON obj.id = r.object_id
        WHERE (r.subject_id = ? OR r.object_id = ?) AND ${relationLiveSql()}
        ORDER BY r.ts DESC LIMIT 5`,
    )
    .all(entityId, entityId, entityId, entityId) as Array<{
    predicate: string;
    other: string;
    role: string;
  }>;
  if (rows.length === 0) return null;
  const lines = rows.map((o) =>
    o.role === 'subject'
      ? `${name} ${o.predicate} ${o.other}`
      : `${o.other} ${o.predicate} ${name}`,
  );
  return `recent relations: ${lines.join('; ')}`;
}

/**
 * Read-side staleness gate (spec §C4): a profile older than 30 days must not be
 * served as current truth. Stale (or unstamped) profiles are swapped for a
 * deterministic relation summary and marked `profile_stale` so consumers know the
 * synthesized text was withheld. Fresh profiles pass through untouched. NULL
 * profiles pass through untouched (nothing to replace).
 *
 * Timestamp comparison: `datetime(profile_generated_at) >= datetime(cutoff)` via
 * SQLite so sqlite-format stored values and ISO cutoff strings compare correctly
 * regardless of trailing 'Z' or 'T' separator differences (decision 8).
 */
export function withFreshProfile(
  db: RobinDb,
  row: EntityRow,
  now: () => Date = () => clockDate(),
): EntityRow & { profile_stale?: boolean } {
  if (!row.profile) return row;
  const cutoff = new Date(now().getTime() - PROFILE_STALE_DAYS * 86_400_000).toISOString();
  const fresh =
    row.profile_generated_at !== null &&
    (
      db
        .prepare(`SELECT datetime(?) >= datetime(?) AS ok`)
        .get(row.profile_generated_at, cutoff) as { ok: number }
    ).ok === 1;
  if (fresh) return row;
  return { ...row, profile: relationSummary(db, row.id, row.canonical_name), profile_stale: true };
}

export function relatedEntities(db: RobinDb, entityId: number, hops: number = 1): EntityRow[] {
  if (hops < 1) return [];
  const oneHop = db
    .prepare(`
    SELECT DISTINCT e.* FROM entities e
      JOIN relations r ON (r.subject_id = ? AND r.object_id = e.id)
                       OR (r.object_id = ? AND r.subject_id = e.id)
     WHERE e.id != ? AND ${relationLiveSql()}
  `)
    .all(entityId, entityId, entityId) as EntityRow[];
  if (hops === 1) return oneHop;
  const seen = new Set([entityId, ...oneHop.map((e) => e.id)]);
  const further: EntityRow[] = [];
  for (const e of oneHop) {
    const next = relatedEntities(db, e.id, 1);
    for (const n of next) {
      if (!seen.has(n.id)) {
        seen.add(n.id);
        further.push(n);
      }
    }
  }
  return [...oneHop, ...further];
}

/**
 * Before duplicate (subject, predicate, object) relations are collapsed to their
 * MIN(id) survivor, copy dates onto it: the survivor keeps its own non-null value,
 * otherwise it takes the non-null value of the newest duplicate (highest id).
 * Ratchet: when the newest duplicate has no `valid_to` and was written after the
 * survivor's `valid_to`, the relation was restated after it ended, so the survivor's
 * `valid_to` is cleared (live again).
 * `entityId` limits this to groups touching that entity (merge); omit for all (hygiene).
 */
export function coalesceRelationDates(db: RobinDb, entityId?: number): void {
  const newest = (col: string) =>
    `(SELECT d.${col} FROM relations d
       WHERE d.subject_id = relations.subject_id AND d.predicate = relations.predicate
         AND d.object_id = relations.object_id AND d.id != relations.id AND d.${col} IS NOT NULL
       ORDER BY d.id DESC LIMIT 1)`;
  const scope = entityId === undefined ? '' : 'AND (subject_id = ? OR object_id = ?)';
  db.prepare(
    `UPDATE relations
        SET valid_from = COALESCE(valid_from, ${newest('valid_from')}),
            valid_to = COALESCE(valid_to, ${newest('valid_to')})
      WHERE id IN (SELECT MIN(id) FROM relations GROUP BY subject_id, predicate, object_id HAVING COUNT(*) > 1)
        ${scope}`,
  ).run(...(entityId === undefined ? [] : [entityId, entityId]));
  db.prepare(
    `UPDATE relations
        SET valid_to = NULL
      WHERE valid_to IS NOT NULL
        AND id IN (SELECT MIN(id) FROM relations GROUP BY subject_id, predicate, object_id HAVING COUNT(*) > 1)
        AND EXISTS (
          SELECT 1 FROM relations n
           WHERE n.subject_id = relations.subject_id AND n.predicate = relations.predicate
             AND n.object_id = relations.object_id AND n.id != relations.id
             AND n.id = (SELECT MAX(m.id) FROM relations m
                          WHERE m.subject_id = n.subject_id AND m.predicate = n.predicate
                            AND m.object_id = n.object_id)
             AND n.valid_to IS NULL AND substr(n.ts, 1, 10) > relations.valid_to)
        ${scope}`,
  ).run(...(entityId === undefined ? [] : [entityId, entityId]));
}
