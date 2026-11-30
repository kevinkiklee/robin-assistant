// Output redaction for `robin secret exec`. The child's stdout and stderr are
// piped through a StreamRedactor that replaces each injected value before a
// byte reaches the terminal (and so the agent).
//
// Best-effort defence in depth, not a boundary: it catches raw, base64, URL,
// hex, reversed and upper-case copies, and any run of 12+ raw characters,
// only. Any other transform (a hash, a cipher, a split with filler, a custom
// encoding) passes through, and a value under 8 characters is caught whole
// only (`runExec` warns). The controls are the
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
  const upper = value.toUpperCase();
  const hex = bytes.toString('hex');
  const forms = new Set<string>([value, reversed, upper, hex, hex.toUpperCase()]);
  addBase64Forms(forms, bytes);
  addUrlForms(forms, value);
  const whole = new Set([value, reversed, upper]);
  return [...forms]
    .filter((f) => whole.has(f) || f.length >= MIN_FORM_LENGTH)
    .map((f) => Buffer.from(f, 'utf8').toString('latin1'))
    .sort((a, b) => b.length - a.length);
}

/** A run this long of a value's raw characters is redacted wherever it appears. */
export const PARTIAL_RUN_LENGTH = 12;
/** Below this length a value is redacted whole only, and `runExec` warns. */
export const SHORT_VALUE_LENGTH = 8;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Streams bytes through, replacing secret forms and any run of
 * PARTIAL_RUN_LENGTH+ raw characters of a value (a partial copy). `push`
 * holds back the last `maxLen - 1` bytes, so any match that starts in the
 * emitted part was seen whole, and the alternation (longest first) picks the
 * longest form there; a partial run is then extended as far as it continues.
 */
export class StreamRedactor {
  private readonly re: RegExp | null;
  private readonly forms: string[];
  /** Every PARTIAL_RUN_LENGTH-char window of a raw value → [value, offset] pairs. */
  private readonly grams = new Map<string, [string, number][]>();
  /** Raw values (latin1) long enough to have partial runs. */
  private readonly raws: string[];
  private readonly hold: number;
  private pending = '';

  constructor(values: string[]) {
    this.forms = [...new Set(values.flatMap(secretForms))].sort((a, b) => b.length - a.length);
    this.raws = values
      .map((v) => Buffer.from(v, 'utf8').toString('latin1'))
      .filter((v) => v.length >= PARTIAL_RUN_LENGTH);
    for (const v of this.raws) {
      for (let o = 0; o + PARTIAL_RUN_LENGTH <= v.length; o++) {
        const g = v.slice(o, o + PARTIAL_RUN_LENGTH);
        const at = this.grams.get(g) ?? [];
        at.push([v, o]);
        this.grams.set(g, at);
      }
    }
    const all = [...new Set([...this.forms, ...this.grams.keys()])].sort(
      (a, b) => b.length - a.length,
    );
    this.re = all.length ? new RegExp(all.map(escapeRe).join('|'), 'g') : null;
    this.hold = all.length ? all[0].length - 1 : 0;
  }

  /**
   * End of the match at `i`: a partial run extends while it keeps following
   * its value. `open` when the run reaches the end of `s` with value left, so
   * more input could still extend it.
   */
  private matchEnd(s: string, i: number, text: string): { end: number; open: boolean } {
    let end = i + text.length;
    let open = false;
    for (const [v, o] of this.grams.get(text) ?? []) {
      let k = text.length;
      while (i + k < s.length && o + k < v.length && s[i + k] === v[o + k]) k++;
      end = Math.max(end, i + k);
      if (i + k === s.length && o + k < v.length) open = true;
    }
    return { end, open };
  }

  /**
   * Redacts matches in `s` that start before `limit`. Returns the output, how
   * far into `s` it reaches (`end`), and where the last match ended (`last`).
   */
  private scan(
    s: string,
    limit: number,
  ): { out: string; end: number; last: number; openAt?: number; outBeforeOpen?: string } {
    let out = '';
    let pos = 0;
    let openAt: number | undefined;
    let outBeforeOpen: string | undefined;
    if (this.re) {
      this.re.lastIndex = 0;
      for (let m = this.re.exec(s); m !== null; m = this.re.exec(s)) {
        if (m.index >= limit) break;
        const before = out + s.slice(pos, m.index);
        const { end, open } = this.matchEnd(s, m.index, m[0]);
        out = before + REDACTED;
        pos = end;
        if (open) {
          openAt = m.index;
          outBeforeOpen = before;
        }
        this.re.lastIndex = pos;
      }
    }
    const end = Math.max(pos, limit);
    return { out: out + s.slice(pos, end), end, last: pos, openAt, outBeforeOpen };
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
    const { out, last, openAt, outBeforeOpen } = this.scan(s, s.length);
    if (openAt !== undefined && outBeforeOpen !== undefined) {
      // A partial run still growing at the end: hold it whole for the next chunk.
      this.pending = s.slice(openAt);
      return Buffer.from(outBeforeOpen, 'latin1');
    }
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

  /**
   * Length of the longest suffix of `tail` that could still grow into a match:
   * a proper prefix of some form, or (under the run length) a piece of a value.
   */
  private prefixTail(tail: string): number {
    let best = 0;
    for (let k = Math.min(PARTIAL_RUN_LENGTH - 1, tail.length); k > 0; k--) {
      const piece = tail.slice(tail.length - k);
      if (this.raws.some((v) => v.includes(piece))) {
        best = k;
        break;
      }
    }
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
