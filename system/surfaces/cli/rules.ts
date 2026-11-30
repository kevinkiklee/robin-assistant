import type { RobinDb } from '../../brain/memory/db.ts';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import { resolveCliOrigin, type WriteOrigin } from '../../brain/memory/origin.ts';
import { dbFilePath, resolveUserDataDir } from '../../lib/paths.ts';
import {
  decideProposal,
  listProposalsWithErrors,
  proposalExpiresAt,
  UNKNOWN_PROPOSAL,
} from '../../lib/rules/proposals.ts';
import { cleanRuleText, readRules } from '../../lib/rules/rules.ts';

/**
 * `robin rules proposals | accept <id> | reject <id> | list` — the operator's review of
 * staged rule proposals. Only accept/reject write, and only from an interactive terminal
 * (`origin === 'local'`): an accepted rule governs every future session.
 */

const USAGE = `usage: robin rules proposals        Rule proposals waiting for a decision
       robin rules accept <id>      Add the rule; mark its corrections ruled
       robin rules reject <id>      Drop the proposal
       robin rules list             Current rules`;
const LOCAL_ONLY = 'rules are accepted from an interactive terminal';

export interface RulesCliIo {
  db: RobinDb;
  userData: string;
  out: (line: string) => void;
  err: (line: string) => void;
  origin: WriteOrigin;
  now?: Date;
}

class UsageError extends Error {}

function proposalsText(io: RulesCliIo): void {
  const { proposals, unreadable } = listProposalsWithErrors(io.userData, io.now ?? new Date());
  const waiting = proposals.filter((p) => p.status === 'proposed');
  if (waiting.length === 0) {
    io.out('No rule proposals waiting.');
  } else {
    for (const p of waiting) {
      const n = Array.isArray(p.correctionIds) ? p.correctionIds.length : 0;
      const expires = proposalExpiresAt(p)?.toISOString().slice(0, 10) ?? 'unknown';
      io.out(
        `${cleanRuleText(p.id)}  ${cleanRuleText(p.rule)}  (${n} correction${n === 1 ? '' : 's'})  expires ${expires}`,
      );
    }
  }
  for (const name of unreadable) {
    io.err(`warning: could not read ${cleanRuleText(name)}; its proposals are not shown`);
  }
}

function decide(io: RulesCliIo, decision: 'accept' | 'reject', rest: string[]): number {
  if (io.origin !== 'local') {
    io.err(LOCAL_ONLY);
    return 1;
  }
  if (rest.length !== 1) {
    throw new UsageError(
      `${decision} needs one proposal id, e.g. robin rules ${decision} 2026-11-02-1`,
    );
  }
  const id = rest[0];
  const shownId = cleanRuleText(id);
  const r = decideProposal(io.db, io.userData, id, decision, io.now ?? new Date());
  if (r.result === 'unchanged') {
    io.err(
      r.reason === UNKNOWN_PROPOSAL
        ? `no rule proposal ${shownId}`
        : `${shownId}: ${cleanRuleText(r.reason ?? 'unchanged')}`,
    );
    return 1;
  }
  io.out(
    r.result === 'accepted'
      ? `Accepted ${shownId}: "${cleanRuleText(r.rule ?? '')}" \u2014 ${r.stamped} correction(s) marked as ruled.`
      : `Rejected ${shownId}.`,
  );
  return 0;
}

/** Runs the command against the given io; returns the process exit code. */
export function runRulesCli(argv: string[], io: RulesCliIo): number {
  try {
    const [sub, ...rest] = argv;
    if (sub === undefined || sub === '--help' || sub === '-h' || sub === 'help') {
      io.out(USAGE);
      return 0;
    }
    if (sub === 'proposals' || sub === 'list') {
      if (rest.length > 0) throw new UsageError(`unexpected argument: ${cleanRuleText(rest[0])}`);
      if (sub === 'proposals') {
        proposalsText(io);
      } else {
        const rules = readRules(io.userData);
        io.out(
          rules.length === 0 ? 'No rules yet.' : rules.map((r, i) => `${i + 1}. ${r}`).join('\n'),
        );
      }
      return 0;
    }
    if (sub === 'accept' || sub === 'reject') return decide(io, sub, rest);
    throw new UsageError(`unknown subcommand: ${cleanRuleText(sub)}`);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`${e.message}\n${USAGE}`);
      return 2;
    }
    throw e;
  }
}

/** `robin rules ...` — opens the live database, runs with the CLI's origin, returns the exit code. */
export function runRulesCommand(argv: string[]): number {
  const userData = resolveUserDataDir();
  const db = openDb(dbFilePath(userData));
  applyMigrations(db, allMigrations);
  try {
    return runRulesCli(argv, {
      db,
      userData,
      origin: resolveCliOrigin(),
      out: (l) => console.log(l),
      err: (l) => console.error(l),
    });
  } finally {
    closeDb(db);
  }
}
