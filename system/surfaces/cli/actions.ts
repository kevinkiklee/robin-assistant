import type { RobinDb } from '../../brain/memory/db.ts';
import { closeDb, openDb } from '../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../brain/memory/migrations/index.ts';
import {
  ACTION_STATUSES,
  type ActionRow,
  type ActionStatus,
  getAction,
  listActions,
  parseDbTime,
} from '../../lib/actions/ledger.ts';
import { dbFilePath, resolveUserDataDir } from '../../lib/paths.ts';

/**
 * `robin actions list [--status <s>] [--limit N]` and `robin actions show <id>` — a read-only
 * view onto the action ledger. Nothing here writes to the database; undo lives in the MCP action.
 */

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const SUMMARY_CLIP = 60;
const USAGE = `usage: robin actions list [--status <${ACTION_STATUSES.join('|')}>] [--limit N]
       robin actions show <id>`;
const MANUAL_CHECK =
  'needs a manual check: the call may or may not have gone through — look in Gmail or Calendar before retrying.';

export interface ActionsCliIo {
  db: RobinDb;
  out: (line: string) => void;
  err: (line: string) => void;
}

class UsageError extends Error {}

/** One line: control and format characters become spaces, runs of whitespace collapse. */
function oneLine(v: unknown): string {
  return String(v)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(s: string, n: number): string {
  const chars = [...s];
  return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : s;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Local 'YYYY-MM-DD HH:MM' for a Date, or the input text when it is not a date. */
function localTime(ms: number, fallback: string): string {
  if (!Number.isFinite(ms)) return oneLine(fallback);
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function field(payload: unknown, key: string): unknown {
  return payload && typeof payload === 'object'
    ? (payload as Record<string, unknown>)[key]
    : undefined;
}

/** A short, body-free description of what the action does. */
function summaryOf(row: ActionRow): string {
  if (row.kind === 'gmail.draft' || row.kind === 'gmail.send') {
    const to = field(row.payload, 'to');
    const recipients = Array.isArray(to) ? to : [];
    const first = recipients.length > 0 ? oneLine(recipients[0]) : '(no recipient)';
    const more = recipients.length > 1 ? ` (+${recipients.length - 1})` : '';
    const subject = clip(oneLine(field(row.payload, 'subject') ?? ''), SUMMARY_CLIP);
    return `to ${first}${more}  ${subject}`;
  }
  if (row.kind === 'calendar.event') {
    const summary = clip(oneLine(field(row.payload, 'summary') ?? ''), SUMMARY_CLIP);
    const start = oneLine(field(row.payload, 'start') ?? '');
    return `${summary}  ${localTime(Date.parse(start), start)}`;
  }
  return '';
}

function rowLine(row: ActionRow): string {
  const created = localTime(parseDbTime(row.createdAt), row.createdAt);
  return `#${row.id}  ${oneLine(row.kind)}  ${oneLine(row.status)}  ${created}  ${summaryOf(row)}`.trimEnd();
}

/** Unknown rows first, then the rest newest first; the limit applies to the combined list. */
function selectRows(db: RobinDb, status: ActionStatus | undefined, limit: number): ActionRow[] {
  if (status) return listActions(db, { status, limit });
  const unknown = listActions(db, { status: 'unknown', limit });
  const rest = listActions(db, { limit: limit + unknown.length }).filter(
    (r) => r.status !== 'unknown',
  );
  return [...unknown, ...rest].slice(0, limit);
}

export function actionsListText(
  db: RobinDb,
  opts: { status?: ActionStatus; limit?: number } = {},
): string {
  const rows = selectRows(db, opts.status, opts.limit ?? DEFAULT_LIMIT);
  if (rows.length === 0) {
    return opts.status ? `No ${opts.status} actions.` : 'No actions recorded yet.';
  }
  const lines = rows.map(rowLine);
  if (rows.some((r) => r.status === 'unknown')) lines.push('', MANUAL_CHECK);
  return lines.join('\n');
}

/** JSON, pretty-printed, with control and format characters escaped so it stays inspectable. */
function prettyJson(v: unknown): string {
  return JSON.stringify(v, null, 2).replace(
    /[^\P{Cc}\n]|[\p{Cf}\p{Zl}\p{Zp}]/gu,
    (c) => `\\u${(c.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`,
  );
}

export function actionShowText(row: ActionRow): string {
  const scalar = (v: string | null) => (v === null ? '—' : oneLine(v));
  const lines = [
    `id: ${row.id}`,
    `idempotency_key: ${oneLine(row.idempotencyKey)}`,
    `kind: ${oneLine(row.kind)}`,
    `class: ${oneLine(row.class)}`,
    `status: ${oneLine(row.status)}`,
    `requested_by: ${oneLine(row.requestedBy)}`,
    `reason: ${scalar(row.reason)}`,
    `created_at: ${oneLine(row.createdAt)}`,
    `expires_at: ${scalar(row.expiresAt)}`,
    `decided_at: ${scalar(row.decidedAt)}`,
    `executed_at: ${scalar(row.executedAt)}`,
    `external_ref: ${scalar(row.externalRef)}`,
    `error: ${scalar(row.error)}`,
    `payload_hash: ${oneLine(row.payloadHash)}`,
    'payload:',
    prettyJson(row.payload),
    'undo:',
    row.undo === null ? '—' : prettyJson(row.undo),
  ];
  return lines.join('\n');
}

function parseList(argv: string[]): { status?: ActionStatus; limit: number } {
  let status: ActionStatus | undefined;
  let limit = DEFAULT_LIMIT;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const name = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    if (name !== '--status' && name !== '--limit') {
      throw new UsageError(a.startsWith('-') ? `unknown flag: ${a}` : `unexpected argument: ${a}`);
    }
    const value = a.startsWith('--') && eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new UsageError(`${name} needs a value`);
    if (name === '--status') {
      if (!(ACTION_STATUSES as readonly string[]).includes(value)) {
        throw new UsageError(`--status must be one of: ${ACTION_STATUSES.join(', ')}`);
      }
      status = value as ActionStatus;
    } else {
      const n = /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
        throw new UsageError(`--limit must be a whole number from 1 to ${MAX_LIMIT}`);
      }
      limit = n;
    }
  }
  return { ...(status ? { status } : {}), limit };
}

/** Runs the command against the given io; returns the process exit code. Never writes to the db. */
export function runActionsCli(argv: string[], io: ActionsCliIo): number {
  try {
    const [sub, ...rest] = argv;
    if (sub === 'list') {
      io.out(actionsListText(io.db, parseList(rest)));
      return 0;
    }
    if (sub === 'show') {
      if (rest.length !== 1 || !/^\d+$/.test(rest[0]) || !Number.isSafeInteger(Number(rest[0]))) {
        throw new UsageError('show needs a numeric action id, e.g. robin actions show 12');
      }
      const row = getAction(io.db, Number(rest[0]));
      if (!row) {
        io.err(`no action #${rest[0]} in the ledger`);
        return 1;
      }
      io.out(actionShowText(row));
      return 0;
    }
    throw new UsageError(sub ? `unknown subcommand: ${oneLine(sub)}` : 'missing subcommand');
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`${e.message}\n${USAGE}`);
      return 2;
    }
    throw e;
  }
}

/** `robin actions ...` — opens the live database, runs, returns the exit code. */
export function runActionsCommand(argv: string[]): number {
  const db = openDb(dbFilePath(resolveUserDataDir()));
  applyMigrations(db, allMigrations);
  try {
    return runActionsCli(argv, {
      db,
      out: (l) => console.log(l),
      err: (l) => console.error(l),
    });
  } finally {
    closeDb(db);
  }
}
