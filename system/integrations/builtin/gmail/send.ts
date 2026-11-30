import { requireOperator } from '../../../lib/actions/guard.ts';
import {
  type ActionRow,
  beginAction,
  completeAction,
  expireStaged,
  failAction,
  failApproved,
  getAction,
  getActionByKey,
  parseDbTime,
  payloadHash,
  stageAction,
} from '../../../lib/actions/ledger.ts';
import { getGoogleAccessToken } from '../../_auth/oauth-google.ts';
import { googleErrorStatus, makeGoogleGet, makeGoogleSend } from '../../_runtime/google-api.ts';
import type { IntegrationContext } from '../../_runtime/types.ts';
import { ADDRESS, buildRawMessage, currentActionsPolicy } from './write.ts';

/**
 * Sending. `requestSend` only records a request (a staged ledger row holding the exact
 * content and its hash). `sendApprovedDraft` is the ONLY code that may send: it builds the
 * message from the STORED approved payload and posts it to Gmail's message-send endpoint, so
 * what leaves the account is exactly what was hashed and shown. The draft is only an intent
 * check; its other parts (HTML, headers) are never sent.
 */

const API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const gmailGet = makeGoogleGet('gmail', API_BASE);
const gmailSend = makeGoogleSend('gmail', API_BASE);

const MAX_BODY = 20_000;
const MAX_REASON = 300;
const MAX_RECIPIENTS = 50;
const MAX_MESSAGE_IDS = 2_000;
const DRAFT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SUBJECT = 500;
// Printable ASCII only inside the brackets, minus the delimiters < > @.
const ID_PART = '[\\x21-\\x3b\\x3d\\x3f\\x41-\\x7e]+';
const ID = `<${ID_PART}@${ID_PART}>`;
const MESSAGE_IDS = new RegExp(`^${ID}(?: ${ID})*$`);

export interface SendPayload {
  draftId: string;
  threadId: string | null;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  inReplyTo: string | null;
  references: string | null;
  firstTimeRecipients: string[];
}

/** The draft's content cannot be sent this way (as opposed to Gmail being unreachable). */
export class SendPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SendPayloadError';
  }
}

interface MessagePart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name: string; value: string }>;
  body?: { data?: string };
  parts?: MessagePart[];
}

function headerValues(part: MessagePart, name: string): string[] {
  const n = name.toLowerCase();
  return (part.headers ?? []).filter((h) => h.name.toLowerCase() === n).map((h) => h.value);
}

const BAD_ADDRESS_HEADER = /[\\:;()]/;

/** Split on commas outside double quotes. Backslashes are refused earlier, so quotes cannot be escaped. */
function splitMailboxes(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (const ch of s) {
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (quoted) throw new SendPayloadError('a recipient header has an unbalanced quote');
  out.push(cur);
  return out.map((x) => x.trim()).filter((x) => x !== '');
}

function bareAddress(mailbox: string): string {
  const lt = mailbox.split('<').length - 1;
  const gt = mailbox.split('>').length - 1;
  let addr = mailbox;
  if (lt > 0 || gt > 0) {
    const m = /<([^<>]*)>$/.exec(mailbox);
    if (lt !== 1 || gt !== 1 || !m) {
      throw new SendPayloadError('a recipient has more than one address or a malformed address');
    }
    addr = m[1].trim();
  }
  if (!ADDRESS.test(addr)) throw new SendPayloadError('a recipient address is not a plain address');
  const at = addr.lastIndexOf('@');
  return `${addr.slice(0, at)}@${addr.slice(at + 1).toLowerCase()}`;
}

function recipients(part: MessagePart, name: string): string[] {
  const all: string[] = [];
  for (const value of headerValues(part, name)) {
    if (BAD_ADDRESS_HEADER.test(value)) {
      throw new SendPayloadError(
        `the ${name} header uses escapes, groups or comments, which are not supported`,
      );
    }
    for (const mailbox of splitMailboxes(value)) all.push(bareAddress(mailbox));
  }
  return [...new Set(all)].sort();
}

function messageIds(part: MessagePart, name: string): string | null {
  const values = headerValues(part, name);
  if (values.length !== 1) return null;
  const v = values[0].trim();
  return v.length <= MAX_MESSAGE_IDS && MESSAGE_IDS.test(v) ? v : null;
}

function decodeWord(charset: string, enc: string, text: string): string {
  const bytes =
    enc.toUpperCase() === 'B'
      ? Buffer.from(text, 'base64')
      : Buffer.from(
          text
            .replace(/_/g, ' ')
            .replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) =>
              String.fromCharCode(Number.parseInt(h, 16)),
            ),
          'latin1',
        );
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** RFC 2047 encoded words to text. Plain text passes through. */
export function decodeSubject(raw: string): string {
  return raw
    .replace(/\r?\n[ \t]+/g, ' ')
    .replace(/(=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[BbQq]\?[^?\s]*\?=)/g, '$1')
    .replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (_m, cs: string, enc: string, t: string) =>
      decodeWord(cs.replace(/\*.*$/, ''), enc, t),
    );
}

function hasAttachment(part: MessagePart): boolean {
  if (part.filename) return true;
  return (part.parts ?? []).some(hasAttachment);
}

function plainTextPart(part: MessagePart): MessagePart | null {
  if (
    part.mimeType?.toLowerCase().startsWith('text/plain') &&
    typeof part.body?.data === 'string'
  ) {
    return part;
  }
  for (const p of part.parts ?? []) {
    const t = plainTextPart(p);
    if (t) return t;
  }
  return null;
}

function assertSendableCharset(part: MessagePart): void {
  for (const ct of headerValues(part, 'Content-Type')) {
    const m = /charset\s*=\s*"?([^";\s]+)"?/i.exec(ct);
    if (m && !['utf-8', 'us-ascii'].includes(m[1].toLowerCase())) {
      throw new SendPayloadError('only UTF-8 or US-ASCII text drafts are supported (charset)');
    }
  }
}

async function isFirstTime(ctx: IntegrationContext, token: string, addr: string): Promise<boolean> {
  try {
    const q = encodeURIComponent(`in:sent to:${addr}`);
    const list = await gmailGet<{ messages?: unknown[] }>(
      ctx,
      `/messages?q=${q}&maxResults=1`,
      token,
    );
    return !(list.messages && list.messages.length > 0);
  } catch {
    return true; // fail toward warning
  }
}

/** `skipHistory` leaves firstTimeRecipients empty (the executor's re-read does not need it). */
export async function readSendPayload(
  ctx: IntegrationContext,
  draftId: string,
  opts: { skipHistory?: boolean } = {},
): Promise<SendPayload> {
  const token = await getGoogleAccessToken(ctx, 'GMAIL');
  const draft = await gmailGet<{ message?: { threadId?: unknown; payload?: MessagePart } }>(
    ctx,
    `/drafts/${encodeURIComponent(draftId)}?format=full`,
    token,
  );
  const part = draft?.message?.payload;
  if (!part) throw new Error('gmail returned a draft with no message');
  if (headerValues(part, 'Bcc').some((v) => v.trim() !== '')) {
    throw new SendPayloadError('drafts with Bcc are not supported');
  }
  if (hasAttachment(part)) throw new SendPayloadError('drafts with attachments are not supported');
  const to = recipients(part, 'To');
  const cc = recipients(part, 'Cc');
  if (new Set([...to, ...cc]).size > MAX_RECIPIENTS) {
    throw new SendPayloadError(`too many recipients (over ${MAX_RECIPIENTS})`);
  }
  const subject = decodeSubject(headerValues(part, 'Subject')[0] ?? '');
  if (/[\r\n\0]/.test(subject)) {
    throw new SendPayloadError('the subject contains a line break or NUL');
  }
  if (subject.length > MAX_SUBJECT) {
    throw new SendPayloadError(`the subject is too long (over ${MAX_SUBJECT} characters)`);
  }
  const text = plainTextPart(part);
  if (text === null) throw new SendPayloadError('only plain-text drafts can be sent this way');
  assertSendableCharset(text);
  const body = Buffer.from(text.body?.data as string, 'base64url').toString('utf8');
  if (body.length > MAX_BODY) {
    // Truncating would let the unseen tail be sent without approval.
    throw new SendPayloadError(`draft body is too long (over ${MAX_BODY} characters)`);
  }
  const tid = draft.message?.threadId;
  const threadId = typeof tid === 'string' && THREAD_ID.test(tid) ? tid : null;
  const firstTimeRecipients: string[] = [];
  if (!opts.skipHistory) {
    for (const addr of new Set([...to, ...cc])) {
      if (await isFirstTime(ctx, token, addr)) firstTimeRecipients.push(addr);
    }
  }
  return {
    draftId,
    threadId,
    to,
    cc,
    subject,
    body,
    inReplyTo: messageIds(part, 'In-Reply-To'),
    references: messageIds(part, 'References'),
    firstTimeRecipients: firstTimeRecipients.sort(),
  };
}

const MOVED_ON =
  'the same content was already approved or sent; check the action ledger and Sent mail';

/** Recipient history can change while the message does not, so it is not part of the identity. */
const withoutHistory = (p: unknown) => {
  const { firstTimeRecipients: _ignored, ...rest } = p as SendPayload;
  return rest;
};

export async function requestSend(
  params: { draftId: string; reason?: string },
  ctx: IntegrationContext,
): Promise<{ actionId: number; status: 'staged'; expiresAt: string }> {
  requireOperator(ctx);
  const policy = currentActionsPolicy();
  if (!policy.enabled) throw new Error('write actions are disabled (actions.enabled is false)');
  const draftId = params?.draftId;
  if (typeof draftId !== 'string' || !DRAFT_ID.test(draftId)) {
    throw new Error('draftId is not a valid Gmail draft id');
  }
  const reason = params.reason;
  if (reason !== undefined) {
    if (typeof reason !== 'string' || reason.length > MAX_REASON || /[\r\n\0]/.test(reason)) {
      throw new Error(`reason must be one line of at most ${MAX_REASON} characters`);
    }
  }

  const payload = await readSendPayload(ctx, draftId);
  if (payload.to.length + payload.cc.length === 0) throw new Error('the draft has no recipients');
  for (const [field, text] of [
    ['subject', payload.subject],
    ['body', payload.body],
  ] as const) {
    const d = ctx.checkOutbound({ text, destination: 'gmail.send' });
    if (!d.ok) throw new Error(`outbound check refused the ${field}: ${d.reason}`);
  }

  expireStaged(ctx.db);
  let key = `gmail.send:${draftId}:${payloadHash(withoutHistory(payload))}`;
  for (;;) {
    const existing = getActionByKey(ctx.db, key);
    if (!existing) break;
    if (existing.status === 'staged') return staged(existing);
    if (['rejected', 'expired', 'failed'].includes(existing.status)) {
      key = `${key}:retry:${existing.id}`;
      continue;
    }
    throw new Error(MOVED_ON);
  }

  const { row, created } = stageAction(ctx.db, {
    idempotencyKey: key,
    kind: 'gmail.send',
    class: 'irreversible',
    payload,
    requestedBy: 'operator',
    reason: reason ?? null,
    expiresAt: new Date(Date.now() + policy.approvalTtlHours * 3_600_000),
  });
  if (!created) {
    if (row.status === 'staged') return staged(row);
    throw new Error(MOVED_ON);
  }
  return staged(row);
}

function staged(row: ActionRow): { actionId: number; status: 'staged'; expiresAt: string } {
  return { actionId: row.id, status: 'staged', expiresAt: row.expiresAt as string };
}

// Test-only seam: can only make the build fail, never change what is built or sent.
let rawBuildFails = false;
export function failRawBuildForTests(on: boolean): void {
  rawBuildFails = on;
}

/**
 * A refused outcome says whether trying again later can help. `retry: true` leaves the row
 * `approved` (Gmail or the token was briefly unavailable, or writes are switched off);
 * `retry: false` is final, and a row that could still be approved is moved to `failed`.
 */
export type SendOutcome =
  | { status: 'refused'; reason: string; retry: boolean }
  | { status: 'done'; messageId: string; reason?: undefined }
  | { status: 'failed' | 'unknown'; reason: string; messageId?: undefined };

const UNKNOWN: SendOutcome = { status: 'unknown', reason: 'outcome unknown — check Sent mail' };

/**
 * The only code that sends. Requires an approved, unexpired `gmail.send` row. The message is
 * rebuilt from the stored approved payload, never from the draft. The live draft is re-read
 * only as an intent check: if it no longer matches (history aside), the send is refused.
 * Never retries: once the send call is made, only a definite 4xx counts as "not sent".
 */
export async function sendApprovedDraft(
  ctx: IntegrationContext,
  actionId: number,
  now?: Date,
): Promise<SendOutcome> {
  const refused = (reason: string, retry = false): SendOutcome => ({
    status: 'refused',
    reason,
    retry,
  });
  // The kill switch stops every Google write; the row is untouched so a later run can send.
  if (!currentActionsPolicy().enabled) return refused('policy-disabled', true);
  const row = getAction(ctx.db, actionId);
  if (!row) return refused('action not found');
  if (row.kind !== 'gmail.send') return refused('not a gmail.send action');
  if (row.status !== 'approved') return refused(`action is ${row.status}, not approved`);
  const checkAt = now ?? new Date();
  const exp = row.expiresAt === null ? Number.NaN : parseDbTime(row.expiresAt);
  if (!(exp > checkAt.getTime())) {
    expireStaged(ctx.db, checkAt);
    return refused('approval expired');
  }

  const refuseAndFail = (
    reason: 'stored-hash-mismatch' | 'unbuildable' | 'draft-changed' | 'draft-gone',
  ): SendOutcome => {
    try {
      failApproved(ctx.db, row.id, reason, checkAt);
    } catch {
      return refused('action is no longer approved');
    }
    return refused(reason);
  };

  // The approval covers row.payloadHash; the stored payload must still be what was approved.
  if (payloadHash(row.payload) !== row.payloadHash) return refuseAndFail('stored-hash-mismatch');
  const stored = row.payload as SendPayload;

  let live: SendPayload;
  try {
    live = await readSendPayload(ctx, stored.draftId, { skipHistory: true });
  } catch (err) {
    if (err instanceof SendPayloadError) return refuseAndFail('draft-changed');
    if (googleErrorStatus(err) === 404) return refuseAndFail('draft-gone');
    return refused('draft-unreadable', true);
  }
  if (payloadHash(withoutHistory(live)) !== payloadHash(withoutHistory(stored))) {
    return refuseAndFail('draft-changed');
  }

  let token: string;
  try {
    token = await getGoogleAccessToken(ctx, 'GMAIL');
  } catch {
    return refused('token-unavailable', true);
  }
  let raw: string;
  try {
    if (rawBuildFails) throw new Error('forced build failure (test)');
    raw = buildRawMessage({
      to: stored.to,
      cc: stored.cc,
      subject: stored.subject,
      body: stored.body,
      inReplyTo: stored.inReplyTo,
      references: stored.references,
    });
  } catch {
    return refuseAndFail('unbuildable');
  }
  try {
    beginAction(ctx.db, row.id, now ?? new Date());
  } catch {
    return refused('action is no longer approved');
  }

  let res: { id?: unknown } | undefined;
  try {
    res = await gmailSend<{ id?: unknown }>(
      ctx,
      'POST',
      '/messages/send',
      token,
      stored.threadId ? { raw, threadId: stored.threadId } : { raw },
    );
  } catch (err) {
    const status = googleErrorStatus(err);
    if (status !== undefined && status >= 400 && status <= 499) {
      const reason = `send-failed:${status}`;
      try {
        failAction(ctx.db, row.id, reason);
      } catch {
        return UNKNOWN;
      }
      return { status: 'failed', reason };
    }
    return UNKNOWN; // 5xx, network, timeout, unparseable body: it may have been sent
  }
  const messageId = res?.id;
  if (typeof messageId !== 'string' || messageId === '') return UNKNOWN;

  // Remove the draft so it cannot be sent again by hand. Failure here changes nothing else.
  let draftDeleted = false;
  try {
    await gmailSend(ctx, 'DELETE', `/drafts/${encodeURIComponent(stored.draftId)}`, token);
    draftDeleted = true;
  } catch (err) {
    ctx.log.warn(
      `gmail send ${row.id}: sent, but deleting the draft failed (${googleErrorStatus(err) ?? 'error'})`,
    );
  }
  try {
    completeAction(ctx.db, row.id, { externalRef: messageId, undo: { draftDeleted } });
  } catch {
    return UNKNOWN;
  }
  return { status: 'done', messageId };
}
