import { createPublicKey, verify } from 'node:crypto';
import type { RobinDb } from '../../brain/memory/db.ts';
import { ActionStateError, decideAction, getAction, KIND_CLASS, parseDbTime } from './ledger.ts';

/**
 * Verifies a decision signed by the dashboard (Ed25519; this side holds only the public key)
 * and applies it to the ledger. Any failed check refuses and changes nothing, except that an
 * expired row is moved to `expired`. Never logs or returns the signature, message or payload.
 */

export interface SignedDecision {
  id: number;
  decision: 'approve' | 'reject';
  hash: string;
  at: string;
  sig: string;
}

export type ApprovalRefusal =
  | 'bad-signature'
  | 'unknown-action'
  | 'not-staged'
  | 'not-irreversible'
  | 'hash-mismatch'
  | 'expired'
  | 'bad-time';

const SKEW_BEFORE_CREATED_MS = 5_000;
const SKEW_AFTER_NOW_MS = 5 * 60_000;

export function decisionMessage(d: Omit<SignedDecision, 'sig'>): string {
  return `robin-approval-v1\n${d.id}\n${d.decision}\n${d.hash}\n${d.at}`;
}

const HASH_RE = /^[0-9a-f]{64}$/;
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function wellFormed(d: unknown): d is SignedDecision {
  if (d === null || typeof d !== 'object') return false;
  const x = d as Record<string, unknown>;
  return (
    typeof x.id === 'number' &&
    Number.isSafeInteger(x.id) &&
    x.id > 0 &&
    (x.decision === 'approve' || x.decision === 'reject') &&
    typeof x.hash === 'string' &&
    HASH_RE.test(x.hash) &&
    typeof x.at === 'string' &&
    AT_RE.test(x.at) &&
    Number.isFinite(Date.parse(x.at)) &&
    typeof x.sig === 'string'
  );
}

/** Canonical base64 of exactly 64 bytes, or null. */
function decodeSig(sig: string): Buffer | null {
  const buf = Buffer.from(sig, 'base64');
  if (buf.length !== 64 || buf.toString('base64') !== sig) return null;
  return buf;
}

export function verifyDecision(publicKeyPem: string, d: SignedDecision): boolean {
  try {
    if (!wellFormed(d)) return false;
    const sig = decodeSig(d.sig);
    if (!sig) return false;
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, Buffer.from(decisionMessage(d), 'utf8'), key, sig);
  } catch {
    return false;
  }
}

export function applyDecision(
  db: RobinDb,
  publicKeyPem: string,
  d: SignedDecision,
  now: Date = new Date(),
): { result: 'approved' | 'rejected' | 'refused'; reason?: ApprovalRefusal } {
  const refuse = (reason: ApprovalRefusal) => ({ result: 'refused' as const, reason });
  if (!verifyDecision(publicKeyPem, d)) return refuse('bad-signature');

  const row = getAction(db, d.id);
  if (!row) return refuse('unknown-action');
  // By kind, not by the stored class: a reversible row must never reach the approval path.
  if (KIND_CLASS[row.kind] !== 'irreversible') return refuse('not-irreversible');
  if (row.status !== 'staged') return refuse('not-staged');
  if (d.hash !== row.payloadHash) return refuse('hash-mismatch');

  const nowMs = now.getTime();
  if (row.expiresAt !== null) {
    const exp = parseDbTime(row.expiresAt);
    if (!Number.isFinite(exp)) return refuse('expired');
    if (exp <= nowMs) {
      try {
        // Moves the row to `expired`; it always throws for an expired row.
        decideAction(db, d.id, 'rejected', now);
      } catch {
        // expected
      }
      return refuse('expired');
    }
  }

  const at = Date.parse(d.at);
  const created = parseDbTime(row.createdAt);
  if (
    !Number.isFinite(created) ||
    at < created - SKEW_BEFORE_CREATED_MS ||
    at > nowMs + SKEW_AFTER_NOW_MS
  ) {
    return refuse('bad-time');
  }

  try {
    decideAction(db, d.id, d.decision === 'approve' ? 'approved' : 'rejected', now);
  } catch (err) {
    // Only a lost race (the row moved on) reads as not-staged; a database fault must surface.
    if (err instanceof ActionStateError) return refuse('not-staged');
    throw err;
  }
  return { result: d.decision === 'approve' ? 'approved' : 'rejected' };
}
