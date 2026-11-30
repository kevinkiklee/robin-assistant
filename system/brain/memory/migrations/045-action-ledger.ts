import type { Migration } from './types.ts';

/**
 * Trust Phase 2 — action ledger. One row per external action Robin stages, runs or
 * undoes (an email draft, a calendar event, an approved send). Reversible writes run at
 * once and store their undo data here; a send waits for a signed approval.
 *
 * Lifecycle: staged -> approved | rejected | expired -> executing -> done | failed | unknown,
 * with undone for a reversed write. A row found `executing` after a restart is marked
 * `unknown` and is never retried, so an action can't run twice.
 */
export const migration045: Migration = {
  version: 45,
  name: 'action-ledger',
  up: (db) => {
    db.exec(`
      CREATE TABLE action_ledger (
        id              INTEGER PRIMARY KEY,               -- row id
        idempotency_key TEXT NOT NULL UNIQUE,              -- one row per requested action; a repeat returns the existing row
        kind            TEXT NOT NULL,                     -- action kind: gmail.draft | calendar.event | gmail.send
        class           TEXT NOT NULL,                     -- reversible | irreversible
        payload         TEXT NOT NULL,                     -- JSON of the action's arguments
        payload_hash    TEXT NOT NULL,                     -- hash of payload; checked again before a send
        requested_by    TEXT NOT NULL,                     -- who asked for it (the calling origin/actor)
        reason          TEXT,                              -- why Robin wants to do it
        status          TEXT NOT NULL DEFAULT 'staged',    -- staged | approved | rejected | expired | executing | done | failed | unknown | undone
        created_at      TEXT NOT NULL DEFAULT (datetime('now')), -- when the row was staged
        expires_at      TEXT,                              -- after this an unapproved row becomes expired
        decided_at      TEXT,                              -- when approve or reject was recorded
        executed_at     TEXT,                              -- when execution STARTED (not finished)
        external_ref    TEXT,                              -- id of the thing made outside (draft id, event id)
        undo            TEXT,                              -- JSON of what is needed to reverse the write
        error           TEXT                               -- failure message, if any
      );
    `);
    db.exec(`CREATE INDEX action_ledger_status ON action_ledger(status, created_at);`);
  },
};
