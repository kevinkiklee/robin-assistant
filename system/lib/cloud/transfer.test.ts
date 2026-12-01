import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { closeDb, openDb, type RobinDb } from '../../brain/memory/db.ts';
import { ingest } from '../../brain/memory/ingest.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { contentTier, writeLocalVec } from '../../brain/memory/vec-local.ts';
import { quantizeToInt8Json } from '../../brain/memory/vec-quantize.ts';
import { dbFilePath } from '../paths.ts';
import {
  type ArgvRunner,
  EVENT_REFERENCE_EXEMPT,
  EVENT_REFERENCING_COLUMNS,
  MAC_ONLY_EVENT_SOURCES,
  MOVE_EXCLUDES,
  macOnlyEventSources,
  moveExcludes,
  restoreMacOnlyRows,
  scrubMacOnlyRows,
  shq,
  snapshotDb,
  sshRemote,
} from './transfer.ts';

function fakeRunner(code = 0) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const run: ArgvRunner = async (cmd, args) => {
    calls.push({ cmd, args });
    return { code, stdout: '', stderr: code === 0 ? '' : 'boom' };
  };
  return { calls, run };
}

/** A user-data dir whose DB is built through the real migrations. */
function fixture(): { userData: string; dbPath: string; db: RobinDb } {
  const userData = mkdtempSync(join(tmpdir(), 'robin-transfer-'));
  const dbPath = dbFilePath(userData);
  mkdirSync(join(userData, 'state', 'db'), { recursive: true });
  mkdirSync(join(userData, 'config'), { recursive: true });
  writeFileSync(
    join(userData, 'config', 'cloud.yaml'),
    'mac_only_event_sources:\n  - local_notes\n',
    'utf8',
  );
  const db = openDb(dbPath);
  applyMigrations(db, allMigrations);
  return { userData, dbPath, db };
}

/** Mark a content row embedded the way the embedder does: sentinel + int8 vec row. */
function embed(db: RobinDb, contentId: number): void {
  db.prepare(`UPDATE events_content SET embedding = x'01' WHERE id = ?`).run(contentId);
  db.prepare(`INSERT INTO events_vec(rowid, tier, embedding) VALUES (?, ?, vec_int8(?))`).run(
    BigInt(contentId),
    contentTier(db, contentId),
    quantizeToInt8Json(new Array(3072).fill(0.05)),
  );
  writeLocalVec(db, contentId, new Array(1024).fill(0.03));
}

/** 3 Mac-only events + 2 others, every one with embedded content. */
function seed(db: RobinDb): { macContent: number[]; otherContent: number[] } {
  const macContent: number[] = [];
  const otherContent: number[] = [];
  const mac = ['marzipan', 'quokka', 'zeppelin'];
  for (const [i, word] of mac.entries()) {
    const r = ingest(db, null, {
      kind: 'knowledge.archive',
      source: 'local_notes',
      content: `archived thread about ${word}`,
      payload: { thread: `t-${i}` },
    });
    embed(db, r.contentId as number);
    macContent.push(r.contentId as number);
  }
  for (const [i, word] of ['sourdough', 'cadence'].entries()) {
    const r = ingest(db, null, {
      kind: 'knowledge.doc',
      source: 'docs',
      content: `note about ${word}`,
      payload: { path: `content/knowledge/n-${i}.md` },
    });
    embed(db, r.contentId as number);
    otherContent.push(r.contentId as number);
  }
  return { macContent, otherContent };
}

function count(db: RobinDb, sql: string, ...params: unknown[]): number {
  return (db.prepare(sql).get(...params) as { c: number }).c;
}

const ftsHits = (db: RobinDb, word: string) =>
  count(db, `SELECT COUNT(*) AS c FROM events_content_fts WHERE events_content_fts MATCH ?`, word);

test('excludes are exact and merge optional config/cloud.yaml entries', () => {
  assert.deepEqual(MOVE_EXCLUDES, [
    'backups/',
    '**/.venv/',
    'state/chrome-profile/',
    'state/robin.db',
    'state/db/',
    'state/runtime/cloud-role.json',
    'state/runtime/cloud-rollback.json',
    'state/runtime/cloud-vm-ran.json',
    'state/runtime/*.lock',
    '**/*.pid',
    'observability/logs/',
    'agent-runs/',
  ]);
  assert.deepEqual(MAC_ONLY_EVENT_SOURCES, []);

  const emptyDir = mkdtempSync(join(tmpdir(), 'robin-cloud-cfg-empty-'));
  assert.deepEqual(moveExcludes(emptyDir), MOVE_EXCLUDES);
  assert.deepEqual(macOnlyEventSources(emptyDir), []);

  const cfgDir = mkdtempSync(join(tmpdir(), 'robin-cloud-cfg-'));
  mkdirSync(join(cfgDir, 'config'), { recursive: true });
  writeFileSync(
    join(cfgDir, 'config', 'cloud.yaml'),
    [
      'move_excludes:',
      '  - content/sources/local_notes/',
      '  - backups/',
      'mac_only_event_sources:',
      '  - local_notes',
      '',
    ].join('\n'),
    'utf8',
  );
  assert.deepEqual(moveExcludes(cfgDir), [...MOVE_EXCLUDES, 'content/sources/local_notes/']);
  assert.deepEqual(macOnlyEventSources(cfgDir), ['local_notes']);
});

test('push argv: archive + partial, one --exclude per entry, trailing-slash dirs, never --delete', async () => {
  const { calls, run } = fakeRunner();
  const remote = sshRemote('example-vm', run);
  assert.equal(remote.host, 'example-vm');
  await remote.push('/data/user-data', 'robin-assistant-v3/user-data', MOVE_EXCLUDES);
  assert.equal(calls.length, 1);
  const { cmd, args } = calls[0];
  assert.equal(cmd, 'rsync');
  assert.ok(args.includes('-a'));
  assert.ok(args.includes('--partial'));
  assert.ok(args.includes('--info=progress2'));
  const e = args.indexOf('-e');
  assert.ok(e >= 0);
  assert.equal(args[e + 1], 'ssh -o BatchMode=yes');
  for (const p of MOVE_EXCLUDES) assert.ok(args.includes(`--exclude=${p}`), p);
  assert.equal(args.filter((a) => a.startsWith('--exclude')).length, MOVE_EXCLUDES.length);
  assert.ok(!args.some((a) => a.startsWith('--del')), 'never --delete');
  assert.deepEqual(args.slice(-2), [
    '/data/user-data/',
    'example-vm:robin-assistant-v3/user-data/',
  ]);
});

test('pull argv mirrors push (remote source first), custom rsync binary, files have no slash', async () => {
  const { calls, run } = fakeRunner();
  const remote = sshRemote('example-vm', run, { rsync: '/opt/homebrew/bin/rsync' });
  await remote.pull('robin-assistant-v3/user-data/', '/data/user-data/', ['agent-runs/']);
  await remote.pushFile('/tmp/snap.sqlite', 'robin-assistant-v3/snap.sqlite');
  await remote.pullFile('robin-assistant-v3/snap.sqlite', '/tmp/back.sqlite');
  assert.equal(calls[0].cmd, '/opt/homebrew/bin/rsync');
  assert.deepEqual(calls[0].args.slice(-2), [
    'example-vm:robin-assistant-v3/user-data/',
    '/data/user-data/',
  ]);
  assert.ok(calls[0].args.includes('--exclude=agent-runs/'));
  assert.deepEqual(calls[1].args.slice(-2), [
    '/tmp/snap.sqlite',
    'example-vm:robin-assistant-v3/snap.sqlite',
  ]);
  assert.deepEqual(calls[2].args.slice(-2), [
    'example-vm:robin-assistant-v3/snap.sqlite',
    '/tmp/back.sqlite',
  ]);
  for (const c of calls) assert.ok(!c.args.some((a) => a.startsWith('--del')));
  assert.ok(!calls[0].args.includes('--backup'), 'no backup unless asked');
});

test('pull with backupDir keeps overwritten local files (rsync --backup --backup-dir)', async () => {
  const { calls, run } = fakeRunner();
  const remote = sshRemote('example-vm', run);
  await remote.pull('robin-assistant-v3/user-data', '/data/user-data', ['agent-runs/'], {
    backupDir: '/data/user-data.pre-rollback-x',
  });
  const a = calls[0].args;
  assert.ok(a.includes('--backup'));
  assert.ok(a.includes('--backup-dir=/data/user-data.pre-rollback-x'));
  assert.ok(a.indexOf('--backup-dir=/data/user-data.pre-rollback-x') < a.length - 2);
  assert.ok(!a.some((x) => x.startsWith('--del')));
});

test('a host that could parse as an option or change the target is refused', () => {
  for (const h of ['-oProxyCommand=x', 'a b', 'vm:path', '']) {
    assert.throws(() => sshRemote(h, fakeRunner().run), /invalid ssh host/, h);
  }
  assert.doesNotThrow(() => sshRemote('user@example-vm.local', fakeRunner().run));
});

test('a failed rsync rejects with its exit code', async () => {
  const { run } = fakeRunner(23);
  await assert.rejects(sshRemote('example-vm', run).push('/a', 'b', []), /exit 23.*boom/s);
});

test('exec quotes each remote arg (space and single quote survive the remote shell)', async () => {
  const { calls, run } = fakeRunner();
  const r = await sshRemote('example-vm', run).exec(['printf', '%s\\n', "it's a test", 'x']);
  assert.equal(r.code, 0);
  const { cmd, args } = calls[0];
  assert.equal(cmd, 'ssh');
  assert.deepEqual(args.slice(0, 4), ['-o', 'BatchMode=yes', 'example-vm', '--']);
  const remoteArgs = args.slice(4);
  assert.deepEqual(remoteArgs, [shq('printf'), shq('%s\\n'), shq("it's a test"), shq('x')]);
  // ssh joins argv with spaces and hands it to the remote shell; a POSIX sh must
  // reconstruct the original argv exactly.
  const out = execFileSync('sh', ['-c', remoteArgs.join(' ')], { encoding: 'utf8' });
  assert.equal(out, "it's a test\nx\n");
  assert.equal(shq(''), "''");
  assert.equal(shq("a'b"), `'a'\\''b'`);
});

test('snapshotDb writes a readable copy with the same rows while the source stays open', () => {
  const { userData, db } = fixture();
  seed(db);
  const out = join(userData, 'snap.sqlite');
  snapshotDb(userData, out);
  // Source connection still open and usable.
  ingest(db, null, { kind: 'knowledge.doc', source: 'docs', content: 'after snapshot' });
  const src = count(db, `SELECT COUNT(*) AS c FROM events`);
  closeDb(db);
  const snap = openDb(out);
  try {
    assert.equal(count(snap, `SELECT COUNT(*) AS c FROM events`), src - 1);
    assert.equal(count(snap, `SELECT COUNT(*) AS c FROM events_vec`), 5);
    assert.equal(ftsHits(snap, 'quokka'), 1);
  } finally {
    closeDb(snap);
  }
});

test('scrub removes Mac-only rows and their dependents', () => {
  const { userData, dbPath, db } = fixture();
  const { macContent, otherContent } = seed(db);
  closeDb(db);
  const snap = join(userData, 'snap.sqlite');
  snapshotDb(userData, snap);

  const r = scrubMacOnlyRows(snap, { liveDbPath: dbPath, userDataDir: userData });
  assert.equal(r.removed, 3);

  const s = openDb(snap);
  try {
    assert.equal(count(s, `SELECT COUNT(*) AS c FROM events WHERE source = 'local_notes'`), 0);
    assert.equal(count(s, `SELECT COUNT(*) AS c FROM events`), 2);
    for (const id of macContent) {
      assert.equal(count(s, `SELECT COUNT(*) AS c FROM events_content WHERE id = ?`, id), 0);
      assert.equal(count(s, `SELECT COUNT(*) AS c FROM events_vec WHERE rowid = ?`, BigInt(id)), 0);
      assert.equal(
        count(s, `SELECT COUNT(*) AS c FROM events_vec_local WHERE rowid = ?`, BigInt(id)),
        0,
      );
    }
    for (const w of ['marzipan', 'quokka', 'zeppelin', 'archived'])
      assert.equal(ftsHits(s, w), 0, w);
    for (const id of otherContent) {
      assert.equal(count(s, `SELECT COUNT(*) AS c FROM events_content WHERE id = ?`, id), 1);
      assert.equal(count(s, `SELECT COUNT(*) AS c FROM events_vec WHERE rowid = ?`, BigInt(id)), 1);
      assert.equal(
        count(s, `SELECT COUNT(*) AS c FROM events_vec_local WHERE rowid = ?`, BigInt(id)),
        1,
      );
    }
    // The local table holds exactly the survivors (rebuilt, not just deleted from).
    assert.equal(count(s, `SELECT COUNT(*) AS c FROM events_vec_local`), otherContent.length);
    assert.equal(ftsHits(s, 'sourdough'), 1);
    assert.equal(ftsHits(s, 'cadence'), 1);
    // vec.index_synced stays satisfied.
    assert.equal(
      count(s, `SELECT COUNT(*) AS c FROM events_content WHERE embedding IS NOT NULL`),
      count(s, `SELECT COUNT(*) AS c FROM events_vec`),
    );
    assert.equal(s.pragma('integrity_check', { simple: true }), 'ok');
  } finally {
    closeDb(s);
  }

  // The scrubbed text is gone from the file itself — no freed page or stale FTS
  // segment still carries it to the VM.
  const bytes = readFileSync(snap);
  for (const w of ['marzipan', 'quokka', 'zeppelin']) assert.ok(!bytes.includes(w), w);
  assert.ok(bytes.includes('sourdough'), 'control: surviving text is still in the file');
});

test('scrub refuses the live DB, also through a symlink', () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  closeDb(db);
  assert.throws(
    () => scrubMacOnlyRows(dbPath, { liveDbPath: dbPath, userDataDir: userData }),
    /live DB/,
  );
  const link = join(userData, 'alias.sqlite');
  symlinkSync(dbPath, link);
  assert.throws(
    () => scrubMacOnlyRows(link, { liveDbPath: dbPath, userDataDir: userData }),
    /live DB/,
  );
  const live = new Database(dbPath, { readonly: true });
  try {
    assert.equal(count(live, `SELECT COUNT(*) AS c FROM events WHERE source = 'local_notes'`), 3);
  } finally {
    live.close();
  }
});

test('restore brings them back', () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  closeDb(db);
  const snap = join(userData, 'snap.sqlite');
  snapshotDb(userData, snap);
  scrubMacOnlyRows(snap, { liveDbPath: dbPath, userDataDir: userData });

  const r = restoreMacOnlyRows(dbPath, snap, { userDataDir: userData });
  assert.equal(r.restored, 3);
  const s = openDb(snap);
  try {
    assert.equal(count(s, `SELECT COUNT(*) AS c FROM events WHERE source = 'local_notes'`), 3);
    assert.equal(
      count(
        s,
        `SELECT COUNT(*) AS c FROM events e JOIN events_content c ON c.id = e.content_ref
          WHERE e.source = 'local_notes' AND c.embedding IS NULL`,
      ),
      3,
      'content back, embeddings left for the embedder',
    );
    assert.equal(ftsHits(s, 'quokka'), 1);
    assert.equal(ftsHits(s, 'zeppelin'), 1);
    assert.equal(ftsHits(s, 'sourdough'), 1);
  } finally {
    closeDb(s);
  }

  const again = restoreMacOnlyRows(dbPath, snap, { userDataDir: userData });
  assert.equal(again.restored, 0);
  const s2 = openDb(snap);
  try {
    assert.equal(count(s2, `SELECT COUNT(*) AS c FROM events WHERE source = 'local_notes'`), 3);
    assert.equal(count(s2, `SELECT COUNT(*) AS c FROM events_content`), 5);
    assert.equal(ftsHits(s2, 'quokka'), 1);
    assert.equal(s2.pragma('integrity_check', { simple: true }), 'ok');
  } finally {
    closeDb(s2);
  }
});

test('restore never overwrites a row the VM created at a reused id', () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  // The newest event + content are Mac-only, so after the scrub SQLite hands
  // their ids to the next rows the VM writes.
  const tail = ingest(db, null, {
    kind: 'knowledge.archive',
    source: 'local_notes',
    content: 'archived thread about origami',
    payload: { thread: 't-tail' },
  });
  closeDb(db);
  const vmDb = join(userData, 'vm.sqlite');
  snapshotDb(userData, vmDb);
  scrubMacOnlyRows(vmDb, { liveDbPath: dbPath, userDataDir: userData });
  const vm = openDb(vmDb);
  const fresh = ingest(vm, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'vm wrote this',
  });
  closeDb(vm);
  assert.equal(fresh.eventId, tail.eventId, 'fixture: the VM reused the scrubbed id');

  const r = restoreMacOnlyRows(dbPath, vmDb, { userDataDir: userData });
  assert.equal(r.restored, 4);
  const s = openDb(vmDb);
  try {
    assert.equal(count(s, `SELECT COUNT(*) AS c FROM events WHERE source = 'local_notes'`), 4);
    assert.equal(ftsHits(s, 'origami'), 1);
    assert.equal(ftsHits(s, 'wrote'), 1, "the VM's row is intact");
    const vmRow = s.prepare(`SELECT source FROM events WHERE id = ?`).get(fresh.eventId) as {
      source: string;
    };
    assert.equal(vmRow.source, 'docs');
  } finally {
    closeDb(s);
  }
  assert.equal(
    restoreMacOnlyRows(dbPath, vmDb, { userDataDir: userData }).restored,
    0,
    'a second restore is a no-op',
  );
  assert.ok(existsSync(vmDb));
});

const eventIds = (db: RobinDb, source: string) =>
  (
    db.prepare(`SELECT id FROM events WHERE source = ? ORDER BY id`).all(source) as Array<{
      id: number;
    }>
  ).map((r) => r.id);

/** Two fictional entities for relations to point at. */
function entities(db: RobinDb): [number, number] {
  const ins = db.prepare(`INSERT INTO entities (type, canonical_name) VALUES (?, ?)`);
  return [
    Number(ins.run('person', 'Sam Rivera').lastInsertRowid),
    Number(ins.run('org', 'Acme').lastInsertRowid),
  ];
}

/** One derived row per EVENT_REFERENCING_COLUMNS table for `eventId`, carrying `word`. */
function addDerived(db: RobinDb, eventId: number, word: string, ents: [number, number]): void {
  db.prepare(
    `INSERT INTO relations (subject_id, predicate, object_id, ts, source_event_id)
     VALUES (?, 'knows', ?, '2026-01-01T00:00:00Z', ?)`,
  ).run(ents[0], ents[1], eventId);
  db.prepare(
    `INSERT INTO belief_candidates (topic, claim, source_event_id) VALUES ('baking', ?, ?)`,
  ).run(`${word} belief`, eventId);
  db.prepare(
    `INSERT INTO recommendations (subject, claim, domain, source_event_id)
     VALUES (?, ?, 'hobbies', ?)`,
  ).run(`${word} subject`, `${word} rec`, eventId);
  db.prepare(`INSERT INTO biographer_progress (source_event_id, total_chunks) VALUES (?, 2)`).run(
    eventId,
  );
  db.prepare(`INSERT INTO claim_failures (event_id, chunk_idx, chunk_body) VALUES (?, 0, ?)`).run(
    eventId,
    `${word} chunk`,
  );
  db.prepare(
    `INSERT INTO linear_issue_map (robin_ref, linear_issue_id, source_event_id) VALUES (?, ?, ?)`,
  ).run(`ref-${word}`, `issue-${word}`, eventId);
}

const derivedFor = (db: RobinDb, eventId: number): number[] =>
  EVENT_REFERENCING_COLUMNS.map(([t, c]) =>
    count(db, `SELECT COUNT(*) AS c FROM "${t}" WHERE "${c}" = ?`, eventId),
  );

test('every event-id column in the migrated schema is scrubbed or exempt', () => {
  const { db } = fixture();
  const cols = db
    .prepare(
      `SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p
        WHERE m.type = 'table' AND (p.name LIKE '%event_id' OR p.name LIKE '%event_ids')`,
    )
    .all() as Array<{ t: string; c: string }>;
  closeDb(db);
  const covered = new Set(EVENT_REFERENCING_COLUMNS.map(([t, c]) => `${t}.${c}`));
  for (const { t, c } of cols) {
    const key = `${t}.${c}`;
    assert.ok(
      covered.has(key) || key in EVENT_REFERENCE_EXEMPT,
      `${key} references events: add it to EVENT_REFERENCING_COLUMNS (or EVENT_REFERENCE_EXEMPT with a reason)`,
    );
  }
  // And the list names only real columns.
  const real = new Set(cols.map(({ t, c }) => `${t}.${c}`));
  for (const key of [...covered, ...Object.keys(EVENT_REFERENCE_EXEMPT)]) {
    assert.ok(real.has(key), `${key} is not in the schema`);
  }
});

test('scrub removes rows derived from Mac-only events and leaves the rest', () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  const ents = entities(db);
  const mac = eventIds(db, 'local_notes');
  const other = eventIds(db, 'docs');
  for (const [i, id] of mac.entries())
    addDerived(db, id, ['marzipan', 'quokka', 'zeppelin'][i], ents);
  for (const [i, id] of other.entries()) addDerived(db, id, ['brioche', 'fondant'][i], ents);
  closeDb(db);
  const snap = join(userData, 'snap.sqlite');
  snapshotDb(userData, snap);

  const r = scrubMacOnlyRows(snap, { liveDbPath: dbPath, userDataDir: userData });
  assert.deepEqual(r, { removed: 3, derived: 3 * EVENT_REFERENCING_COLUMNS.length });
  const s = openDb(snap);
  try {
    for (const id of mac) assert.deepEqual(derivedFor(s, id), [0, 0, 0, 0, 0, 0], `event ${id}`);
    for (const id of other) assert.deepEqual(derivedFor(s, id), [1, 1, 1, 1, 1, 1], `event ${id}`);
    assert.equal(count(s, `SELECT COUNT(*) AS c FROM entities`), 2, 'entities untouched');
    assert.equal(s.pragma('integrity_check', { simple: true }), 'ok');
  } finally {
    closeDb(s);
  }
  const bytes = readFileSync(snap);
  for (const w of ['marzipan', 'quokka', 'zeppelin']) assert.ok(!bytes.includes(w), w);
  for (const w of ['brioche', 'fondant']) assert.ok(bytes.includes(w), `control: ${w}`);
});

test('scrub skips derived tables an older schema lacks', () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  db.exec(`DROP TABLE linear_issue_map; DROP TABLE claim_failures`);
  closeDb(db);
  const snap = join(userData, 'snap.sqlite');
  snapshotDb(userData, snap);
  assert.deepEqual(scrubMacOnlyRows(snap, { liveDbPath: dbPath, userDataDir: userData }), {
    removed: 3,
    derived: 0,
  });
});

test("restore brings derived rows back, following an event that was re-id'd", () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  const ents = entities(db);
  const mac = eventIds(db, 'local_notes');
  for (const [i, id] of mac.entries())
    addDerived(db, id, ['marzipan', 'quokka', 'zeppelin'][i], ents);
  // Newest event + belief candidate are Mac-only, so the VM reuses both ids.
  const tail = ingest(db, null, {
    kind: 'knowledge.archive',
    source: 'local_notes',
    content: 'archived thread about origami',
    payload: { thread: 't-tail' },
  });
  addDerived(db, tail.eventId, 'origami', ents);
  const tailBelief = (
    db.prepare(`SELECT id FROM belief_candidates WHERE source_event_id = ?`).get(tail.eventId) as {
      id: number;
    }
  ).id;
  closeDb(db);

  const vmDb = join(userData, 'vm.sqlite');
  snapshotDb(userData, vmDb);
  scrubMacOnlyRows(vmDb, { liveDbPath: dbPath, userDataDir: userData });
  const vm = openDb(vmDb);
  const fresh = ingest(vm, null, {
    kind: 'knowledge.doc',
    source: 'docs',
    content: 'vm wrote this',
  });
  // A VM row at the tail belief's id (SQLite restarts at max+1, so a scrubbed
  // tail id is the one the VM hands out next).
  const vmBelief = tailBelief;
  vm.prepare(
    `INSERT INTO belief_candidates (id, topic, claim, source_event_id) VALUES (?, 'baking', 'vm belief', ?)`,
  ).run(vmBelief, fresh.eventId);
  closeDb(vm);
  assert.equal(fresh.eventId, tail.eventId, 'fixture: VM reused the event id');

  const r = restoreMacOnlyRows(dbPath, vmDb, { userDataDir: userData });
  assert.deepEqual(r, { restored: 4, derived: 4 * EVENT_REFERENCING_COLUMNS.length, skipped: 0 });
  const s = openDb(vmDb);
  try {
    for (const id of mac) assert.deepEqual(derivedFor(s, id), [1, 1, 1, 1, 1, 1], `event ${id}`);
    const newTail = (
      s
        .prepare(
          `SELECT e.id FROM events e JOIN events_content c ON c.id = e.content_ref
            WHERE c.body = 'archived thread about origami'`,
        )
        .get() as { id: number }
    ).id;
    assert.notEqual(newTail, tail.eventId);
    assert.deepEqual(derivedFor(s, newTail), [1, 1, 1, 1, 1, 1], 'follows the new event id');
    const b = s
      .prepare(`SELECT id, claim FROM belief_candidates WHERE source_event_id = ?`)
      .get(newTail) as { id: number; claim: string };
    assert.equal(b.claim, 'origami belief');
    assert.notEqual(b.id, tailBelief, 'took a fresh id');
    // The VM's own rows at the reused ids are untouched.
    assert.deepEqual(
      s.prepare(`SELECT claim, source_event_id FROM belief_candidates WHERE id = ?`).get(vmBelief),
      { claim: 'vm belief', source_event_id: fresh.eventId },
    );
    assert.equal(s.pragma('integrity_check', { simple: true }), 'ok');
  } finally {
    closeDb(s);
  }
  assert.deepEqual(restoreMacOnlyRows(dbPath, vmDb, { userDataDir: userData }), {
    restored: 0,
    derived: 0,
    skipped: 0,
  });
});

const localNotesRows = (path: string) => {
  const live = new Database(path, { readonly: true });
  try {
    return count(live, `SELECT COUNT(*) AS c FROM events WHERE source = 'local_notes'`);
  } finally {
    live.close();
  }
};

test('the live-DB guard compares file identity: hard link and case variant are refused', (t) => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  closeDb(db);
  const hard = join(userData, 'hard.sqlite');
  linkSync(dbPath, hard);
  assert.throws(
    () => scrubMacOnlyRows(hard, { liveDbPath: dbPath, userDataDir: userData }),
    /live DB/,
  );
  assert.throws(() => restoreMacOnlyRows(dbPath, hard, { userDataDir: userData }), /same DB/);
  assert.equal(localNotesRows(dbPath), 3);

  const variant = join(dirname(dbPath), 'ROBIN.SQLITE');
  if (!existsSync(variant)) {
    t.skip('case-sensitive filesystem: a case-variant path is a different file here');
    return;
  }
  assert.throws(
    () => scrubMacOnlyRows(variant, { liveDbPath: dbPath, userDataDir: userData }),
    /live DB/,
  );
  assert.throws(() => restoreMacOnlyRows(dbPath, variant, { userDataDir: userData }), /same DB/);
  assert.equal(localNotesRows(dbPath), 3);
});

const journalHeader = (path: string) => {
  const h = readFileSync(path).subarray(18, 20);
  return [h[0], h[1]];
};
const sideFiles = (path: string) =>
  ['-wal', '-shm', '-journal'].filter((s) => existsSync(path + s));

test('scrub and restore leave the file in rollback-journal mode with no side files', () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  closeDb(db);
  const snap = join(userData, 'snap.sqlite');
  snapshotDb(userData, snap);
  scrubMacOnlyRows(snap, { liveDbPath: dbPath, userDataDir: userData });
  assert.deepEqual(journalHeader(snap), [1, 1], 'header bytes 18/19 = rollback journal');
  assert.deepEqual(sideFiles(snap), []);
  restoreMacOnlyRows(dbPath, snap, { userDataDir: userData });
  assert.deepEqual(journalHeader(snap), [1, 1]);
  assert.deepEqual(sideFiles(snap), []);
  // A clean no-op scrub (nothing Mac-only left) still converts.
  const snap2 = join(userData, 'snap2.sqlite');
  snapshotDb(userData, snap2);
  scrubMacOnlyRows(snap2, { liveDbPath: dbPath, userDataDir: userData });
  scrubMacOnlyRows(snap2, { liveDbPath: dbPath, userDataDir: userData });
  assert.deepEqual(journalHeader(snap2), [1, 1]);
});

test('scrub refuses a snapshot another connection holds open', () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  closeDb(db);
  const snap = join(userData, 'snap.sqlite');
  snapshotDb(userData, snap);
  const holder = openDb(snap);
  holder.prepare(`SELECT COUNT(*) AS c FROM events`).get(); // a reader, as any real holder is
  try {
    assert.throws(
      () => scrubMacOnlyRows(snap, { liveDbPath: dbPath, userDataDir: userData }),
      /out of WAL/,
    );
  } finally {
    closeDb(holder);
  }
  assert.equal(localNotesRows(snap), 3, 'refused before any write');
});

test('derived rows dropped on a non-id key conflict are counted as skipped', () => {
  const { userData, dbPath, db } = fixture();
  seed(db);
  const ents = entities(db);
  const mac = eventIds(db, 'local_notes');
  for (const [i, id] of mac.entries())
    addDerived(db, id, ['marzipan', 'quokka', 'zeppelin'][i], ents);
  db.prepare(`UPDATE relations SET import_key = 'imp-1' WHERE source_event_id = ?`).run(mac[1]);
  closeDb(db);
  const vmDb = join(userData, 'vm.sqlite');
  snapshotDb(userData, vmDb);
  scrubMacOnlyRows(vmDb, { liveDbPath: dbPath, userDataDir: userData });
  const vm = openDb(vmDb);
  // The VM holds its own rows at the Mac rows' unique keys.
  vm.prepare(
    `INSERT INTO linear_issue_map (robin_ref, linear_issue_id) VALUES ('ref-marzipan', 'issue-vm')`,
  ).run();
  vm.prepare(
    `INSERT INTO relations (subject_id, predicate, object_id, ts, import_key)
     VALUES (?, 'likes', ?, '2026-02-01T00:00:00Z', 'imp-1')`,
  ).run(ents[0], ents[1]);
  closeDb(vm);

  const r = restoreMacOnlyRows(dbPath, vmDb, { userDataDir: userData });
  assert.deepEqual(r, {
    restored: 3,
    derived: 3 * EVENT_REFERENCING_COLUMNS.length - 2,
    skipped: 2,
  });
  const s = openDb(vmDb);
  try {
    assert.equal(
      (
        s
          .prepare(
            `SELECT linear_issue_id AS v FROM linear_issue_map WHERE robin_ref = 'ref-marzipan'`,
          )
          .get() as {
          v: string;
        }
      ).v,
      'issue-vm',
      "the VM's row wins",
    );
  } finally {
    closeDb(s);
  }
  // Idempotent: the conflicts are still conflicts, nothing new lands.
  assert.deepEqual(restoreMacOnlyRows(dbPath, vmDb, { userDataDir: userData }), {
    restored: 0,
    derived: 0,
    skipped: 2,
  });
});

test('missing input paths throw without creating a file', () => {
  const { userData, dbPath, db } = fixture();
  closeDb(db);
  const ghost = join(userData, 'ghost.sqlite');
  assert.throws(() => scrubMacOnlyRows(ghost, { liveDbPath: dbPath }), /no database/);
  assert.throws(() => restoreMacOnlyRows(ghost, dbPath), /no database/);
  assert.throws(() => restoreMacOnlyRows(dbPath, ghost), /no database/);
  assert.equal(existsSync(ghost), false);
});
