// Output redaction for `robin secret exec`. The child's stdout and stderr are
// piped through a StreamRedactor that replaces each injected value before a
// byte reaches the terminal (and so the agent).
//
// Best-effort defence in depth, not a boundary: it catches raw, base64, URL,
// hex and reversed copies only. Any other transform (a hash, a cipher, a
// split with filler, a custom encoding) passes through. The controls are the
// guard's command denylist (EXEC_ENV_DUMP_RE) and the rule that `exec` never
// sends a key to an outside service; `robin secret pipe` is for that.
//
// Matching runs on latin1 strings (one char per byte), so patterns and output
// compare byte-for-byte and a multi-byte UTF-8 char split across chunks is
// never re-encoded.

import { REDACTED } from './hooks/redact-policy.ts';

/** Shorter encoded fragments are skipped: they would redact ordinary text. */
const MIN_FORM_LENGTH = 8;

function addBase64Forms(forms: Set<string>, bytes: Buffer): void {
  const b64 = bytes.toString('base64');
  forms.add(b64);
  forms.add(b64.replace(/=+$/, ''));
  forms.add(bytes.toString('base64url'));
  // Embedded in a longer base64 stream (`user:<key>` for Basic auth), the value
  // starts at byte offset 0, 1 or 2 of a 3-byte group. From the first group
  // boundary inside it, the encoding depends only on the value's own bytes.
  for (let skip = 0; skip < 3; skip++) {
    const sub = bytes.subarray(skip);
    const whole = sub.subarray(0, sub.length - (sub.length % 3));
    if (whole.length < 6) continue;
    forms.add(whole.toString('base64'));
    forms.add(whole.toString('base64url'));
  }
}

function addUrlForms(forms: Set<string>, value: string): void {
  const enc = encodeURIComponent(value);
  forms.add(enc);
  forms.add(enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  forms.add(encodeURI(value));
  forms.add(new URLSearchParams({ v: value }).toString().slice(2));
}

/** Every form of `value` the redactor removes, as latin1 byte strings, longest first. */
export function secretForms(value: string): string[] {
  if (value.length === 0) return [];
  const bytes = Buffer.from(value, 'utf8');
  const reversed = [...value].reverse().join('');
  const hex = bytes.toString('hex');
  const forms = new Set<string>([value, reversed, hex, hex.toUpperCase()]);
  addBase64Forms(forms, bytes);
  addUrlForms(forms, value);
  return [...forms]
    .filter((f) => f === value || f === reversed || f.length >= MIN_FORM_LENGTH)
    .map((f) => Buffer.from(f, 'utf8').toString('latin1'))
    .sort((a, b) => b.length - a.length);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Streams bytes through, replacing secret forms. `push` holds back the last
 * `maxLen - 1` bytes, so any match that starts in the emitted part was seen
 * whole, and the alternation (longest first) picks the longest form there.
 */
export class StreamRedactor {
  private readonly re: RegExp | null;
  private readonly forms: string[];
  private readonly hold: number;
  private pending = '';

  constructor(values: string[]) {
    this.forms = [...new Set(values.flatMap(secretForms))].sort((a, b) => b.length - a.length);
    this.re = this.forms.length ? new RegExp(this.forms.map(escapeRe).join('|'), 'g') : null;
    this.hold = this.forms.length ? this.forms[0].length - 1 : 0;
  }

  /**
   * Redacts matches in `s` that start before `limit`. Returns the output, how
   * far into `s` it reaches (`end`), and where the last match ended (`last`).
   */
  private scan(s: string, limit: number): { out: string; end: number; last: number } {
    let out = '';
    let pos = 0;
    if (this.re) {
      this.re.lastIndex = 0;
      for (let m = this.re.exec(s); m !== null; m = this.re.exec(s)) {
        if (m.index >= limit) break;
        out += s.slice(pos, m.index) + REDACTED;
        pos = m.index + m[0].length;
      }
    }
    const end = Math.max(pos, limit);
    return { out: out + s.slice(pos, end), end, last: pos };
  }

  /** Feeds a chunk; returns the bytes now safe to write. */
  push(chunk: Buffer): Buffer {
    const s = this.pending + chunk.toString('latin1');
    const { out, end } = this.scan(s, s.length - this.hold);
    this.pending = s.slice(end);
    return Buffer.from(out, 'latin1');
  }

  /**
   * For a quiet stream: emits held bytes except the longest tail that could
   * still begin a secret form, so a prompt or last line isn't held forever.
   */
  drainIdle(): Buffer {
    const s = this.pending;
    const { out, last } = this.scan(s, s.length);
    const keep = this.prefixTail(s.slice(last));
    this.pending = s.slice(s.length - keep);
    return Buffer.from(out.slice(0, out.length - keep), 'latin1');
  }

  /** End of stream: everything left, redacted. */
  flush(): Buffer {
    const s = this.pending;
    this.pending = '';
    return Buffer.from(this.scan(s, s.length).out, 'latin1');
  }

  /** Length of the longest suffix of `tail` that is a proper prefix of some form. */
  private prefixTail(tail: string): number {
    let best = 0;
    for (const f of this.forms) {
      for (let k = Math.min(f.length - 1, tail.length); k > best; k--) {
        if (tail.endsWith(f.slice(0, k))) {
          best = k;
          break;
        }
      }
    }
    return best;
  }
}
