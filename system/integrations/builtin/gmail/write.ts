import { type ActionsPolicy, actionsPolicy, requireOperator } from '../../../lib/actions/guard.ts';
import {
  type ActionRow,
  beginAction,
  completeAction,
  failAction,
  getAction,
  getActionByKey,
  markUndone,
  payloadHash,
  stageAction,
} from '../../../lib/actions/ledger.ts';
import { getGoogleAccessToken } from '../../_auth/oauth-google.ts';
import { googleErrorStatus, makeGoogleSend } from '../../_runtime/google-api.ts';
import type { IntegrationContext } from '../../_runtime/types.ts';

const API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const gmailSend = makeGoogleSend('gmail', API_BASE);

const MAX_RECIPIENTS = 10;
const MAX_SUBJECT = 300;
const MAX_BODY = 20_000;
/** Plain printable-ASCII addresses only (RFC 5322 atext local part, hostname-style domain). */
export const ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Test-only seam: the MCP layer passes only `params`, so a caller can never reach this.
let policyOverride: ActionsPolicy | undefined;
export function setActionsPolicyForTests(p: ActionsPolicy | null): void {
  policyOverride = p ?? undefined;
}

/** The policy write actions in this integration obey (the test override when set). */
export function currentActionsPolicy(): ActionsPolicy {
  return actionsPolicy(policyOverride);
}

export interface DraftMessage {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  /** Message-id header values, already validated by the caller; refused if they hold CR, LF or NUL. */
  inReplyTo?: string | null;
  references?: string | null;
}

function assertHeaderValue(name: string, value: string): void {
  if (/[\r\n\0]/.test(value)) throw new Error(`${name} header must not contain line breaks or NUL`);
}

function encodeSubject(subject: string): string {
  // A literal "=?" would be decoded by the recipient's client, so it is encoded too.
  if (/^[\x20-\x7e]*$/.test(subject) && !subject.includes('=?')) return subject;
  // RFC 2047 encoded words are at most 75 chars; 45 raw bytes -> 60 base64 chars + 12 overhead.
  const words: string[] = [];
  let chunk = '';
  const flush = () => {
    if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
    chunk = '';
  };
  for (const ch of subject) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) flush();
    chunk += ch;
  }
  flush();
  return words.join('\r\n ');
}

/** The whole RFC 2822 message as base64url (Gmail's `raw`). */
export function buildRawMessage(m: DraftMessage): string {
  for (const a of m.to) assertHeaderValue('To', a);
  for (const a of m.cc) assertHeaderValue('Cc', a);
  assertHeaderValue('Subject', m.subject);
  const lines: string[] = [];
  if (m.to.length > 0) lines.push(`To: ${m.to.join(', ')}`);
  if (m.cc.length > 0) lines.push(`Cc: ${m.cc.join(', ')}`);
  lines.push(`Subject: ${encodeSubject(m.subject)}`);
  if (m.inReplyTo) {
    assertHeaderValue('In-Reply-To', m.inReplyTo);
    lines.push(`In-Reply-To: ${m.inReplyTo}`);
  }
  if (m.references) {
    assertHeaderValue('References', m.references);
    lines.push(`References: ${m.references}`);
  }
  lines.push(
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  );
  const b64 = Buffer.from(m.body, 'utf8').toString('base64');
  const bodyLines = b64.match(/.{1,76}/g) ?? [];
  const message = `${lines.join('\r\n')}\r\n\r\n${bodyLines.join('\r\n')}`;
  return Buffer.from(message, 'utf8').toString('base64url');
}

export interface CreateDraftParams {
  to: string[];
  subject: string;
  body: string;
  cc?: string[];
  threadId?: string;
}

function addressList(name: string, v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${name} must be an array of addresses`);
  return v.map((a) => {
    const s = typeof a === 'string' ? a.trim() : '';
    if (!ADDRESS.test(s))
      throw new Error(`invalid recipient address in ${name} (plain addresses only)`);
    return s;
  });
}

function validate(p: Partial<CreateDraftParams>) {
  const to = addressList('to', p.to);
  const cc = addressList('cc', p.cc);
  const all = [...to, ...cc];
  if (all.length < 1 || all.length > MAX_RECIPIENTS) {
    throw new Error(`recipients: need 1-${MAX_RECIPIENTS} addresses across to and cc`);
  }
  if (new Set(all.map((a) => a.toLowerCase())).size !== all.length) {
    throw new Error('duplicate recipient');
  }
  if (typeof p.subject !== 'string' || p.subject.length > MAX_SUBJECT) {
    throw new Error(`subject must be a string of at most ${MAX_SUBJECT} characters`);
  }
  if (typeof p.body !== 'string' || p.body.length > MAX_BODY) {
    throw new Error(`body must be a string of at most ${MAX_BODY} characters`);
  }
  let threadId: string | undefined;
  if (p.threadId !== undefined) {
    if (typeof p.threadId !== 'string' || !THREAD_ID.test(p.threadId)) {
      throw new Error('threadId is not a valid Gmail thread id');
    }
    threadId = p.threadId;
  }
  return { to, cc, subject: p.subject, body: p.body, threadId };
}

const IN_PROGRESS = 'a draft with these exact contents is already being created';

function done(row: ActionRow): { actionId: number; draftId: string; status: 'done' } {
  return { actionId: row.id, draftId: row.externalRef as string, status: 'done' };
}

export async function createDraft(
  params: CreateDraftParams,
  ctx: IntegrationContext,
): Promise<{ actionId: number; draftId: string; status: 'done' }> {
  requireOperator(ctx);
  if (!actionsPolicy(policyOverride).enabled) {
    throw new Error('write actions are disabled (actions.enabled is false)');
  }
  const v = validate(params ?? {});
  for (const [field, text] of [
    ['subject', v.subject],
    ['body', v.body],
  ] as const) {
    const d = ctx.checkOutbound({ text, destination: 'gmail.draft' });
    if (!d.ok) throw new Error(`outbound check refused the ${field}: ${d.reason}`);
  }
  const raw = buildRawMessage(v); // refuses header injection before anything is recorded
  const baseKey = `gmail.draft:${payloadHash(v)}`;

  let key = baseKey;
  for (;;) {
    const existing = getActionByKey(ctx.db, key);
    if (!existing) break;
    if (existing.status === 'done') return done(existing);
    if (existing.status === 'failed' || existing.status === 'undone') {
      key = `${key}:retry:${existing.id}`;
      continue;
    }
    throw new Error(IN_PROGRESS); // staged, executing, unknown, or anything else
  }

  const token = await getGoogleAccessToken(ctx, 'GMAIL');
  const { row, created } = stageAction(ctx.db, {
    idempotencyKey: key,
    kind: 'gmail.draft',
    class: 'reversible',
    payload: v,
    requestedBy: 'operator',
  });
  if (!created) throw new Error(IN_PROGRESS);
  beginAction(ctx.db, row.id);
  let draftId: unknown;
  try {
    const res = await gmailSend<{ id?: string }>(ctx, 'POST', '/drafts', token, {
      message: v.threadId ? { raw, threadId: v.threadId } : { raw },
    });
    draftId = res?.id;
    if (typeof draftId !== 'string' || draftId === '')
      throw new Error('gmail returned no draft id');
  } catch (err) {
    try {
      failAction(ctx.db, row.id, err instanceof Error ? err.message : String(err));
    } catch {
      // The original error is the one worth surfacing; the row stays executing.
    }
    throw err;
  }
  // Outside the try above: a database error here must not mark a real draft failed.
  completeAction(ctx.db, row.id, { externalRef: draftId, undo: { draftId } });
  return { actionId: row.id, draftId, status: 'done' };
}

export async function undoGmailAction(
  params: { actionId: number },
  ctx: IntegrationContext,
): Promise<{ actionId: number; status: 'undone'; alreadyGone?: true }> {
  requireOperator(ctx);
  if (!actionsPolicy(policyOverride).enabled) {
    throw new Error('write actions are disabled (actions.enabled is false)');
  }
  const id = params?.actionId;
  if (!Number.isInteger(id)) throw new Error('actionId must be an integer');
  const row = getAction(ctx.db, id);
  if (!row) throw new Error(`action ${id} not found`);
  if (row.kind !== 'gmail.draft') {
    throw new Error(`undo of ${row.kind} is not supported by gmail (only gmail.draft)`);
  }
  if (row.status !== 'done')
    throw new Error(`action ${id} is ${row.status}, not done; nothing to undo`);
  const draftId = (row.undo as { draftId?: unknown } | null)?.draftId;
  if (typeof draftId !== 'string' || draftId === '')
    throw new Error(`action ${id} has no draft id to delete`);
  const token = await getGoogleAccessToken(ctx, 'GMAIL');
  let alreadyGone = false;
  try {
    await gmailSend(ctx, 'DELETE', `/drafts/${encodeURIComponent(draftId)}`, token);
  } catch (err) {
    // 404: already deleted, which is the state we want.
    if (googleErrorStatus(err) !== 404) throw err;
    alreadyGone = true;
  }
  markUndone(ctx.db, id);
  return alreadyGone
    ? { actionId: id, status: 'undone', alreadyGone: true }
    : { actionId: id, status: 'undone' };
}
