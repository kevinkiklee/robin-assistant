// Shell structure for the secrets guard: just enough of POSIX sh / bash / zsh
// (commands, separators, quoting, `$VAR`, substitutions, `cd`/`pushd`) to know
// which directories a command line may run its readers in, and what each word
// expands to. Anything it cannot work out statically is marked unresolved, and
// the guard treats unresolved as "could be anything".
//
// Pure apart from `statSync` (does a `cd` target exist?) and `homedir()`.

import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

/** Stands in for any expansion the guard could not resolve. */
export const UNRESOLVED = '\u0000';

type Part = { t: 'lit'; s: string; glob: boolean } | { t: 'var'; name: string } | { t: 'dyn' };

interface Word {
  parts: Part[];
  quoted: boolean;
  /** Leading characters that were plain (unquoted, unexpanded): an assignment's `NAME=` must be. */
  bare: number;
  /** A redirect target, not an argument. */
  redirect: boolean;
  /** An input redirect target (`< file`, `<> file`): the command reads it. */
  input: boolean;
  /** Any redirect target but a plain `< file` (`>`, `>>`, `&>`, `<>`, here-docs, fd dups). */
  output: boolean;
}

/** How a command joins the one before it. `group`: a subshell, brace group, substitution or keyword. */
type Sep = 'seq' | 'and' | 'or' | 'pipe' | 'group';

interface Cmd {
  words: Word[];
  sep: Sep;
}

const SEP_RANK: Record<Sep, number> = { and: 0, seq: 1, pipe: 2, or: 3, group: 4 };
const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'for',
  'select',
  'case',
  'esac',
  'function',
  'time',
  'coproc',
  '!',
  '{',
  '}',
]);
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ARRAY_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=$/;
// A zsh glob group body that runs code: a substitution, an `e` qualifier, a `+fn` qualifier.
const GROUP_RUNS_CODE_RE = /\$\(|`|[<>]\(|e[:'"]|\+/;
const MAX_DEPTH = 8;

/** Lexes `src` into commands, pushing the commands of nested substitutions too (before their parent). */
function lexInto(
  src: string,
  start: number,
  out: Cmd[],
  depth: number,
  untilParen: boolean,
  bad: { v: boolean },
): number {
  let words: Word[] = [];
  let parts: Part[] = [];
  let lit = '';
  let glob = false;
  let inWord = false;
  let quoted = false;
  let bare = 0;
  let redirect = false;
  let pendingRedirect = false;
  let input = false;
  let pendingInput = false;
  let output = false;
  let pendingOutput = false;
  let sep: Sep = depth > 0 ? 'group' : 'seq';
  let parens = 0;

  const startWord = (): void => {
    if (inWord) return;
    inWord = true;
    redirect = pendingRedirect;
    pendingRedirect = false;
    input = pendingInput;
    pendingInput = false;
    output = pendingOutput;
    pendingOutput = false;
  };
  const flush = (): void => {
    if (lit !== '') parts.push({ t: 'lit', s: lit, glob });
    lit = '';
    glob = false;
  };
  const push = (p: Part): void => {
    startWord();
    flush();
    parts.push(p);
  };
  const endWord = (): void => {
    flush();
    if (!inWord) return;
    const w: Word = { parts, quoted, bare, redirect, input, output };
    parts = [];
    inWord = false;
    quoted = false;
    bare = 0;
    const only = w.parts.length === 1 ? w.parts[0] : undefined;
    if (
      words.length === 0 &&
      !w.quoted &&
      !w.redirect &&
      only?.t === 'lit' &&
      KEYWORDS.has(only.s)
    ) {
      if (SEP_RANK.group > SEP_RANK[sep]) sep = 'group';
      return;
    }
    words.push(w);
  };
  const endCmd = (next: Sep): void => {
    endWord();
    if (words.length > 0) {
      out.push({ words, sep });
      words = [];
      sep = next;
    } else if (SEP_RANK[next] > SEP_RANK[sep]) {
      sep = next;
    }
  };
  // Past MAX_DEPTH the commands inside go unseen: the parse can't be trusted.
  const nested = (inner: string): void => {
    if (depth < MAX_DEPTH) lexInto(inner, 0, out, depth + 1, false, bad);
    else bad.v = true;
  };

  /** `$…` at `i`; returns the index of its last character. */
  const dollar = (i: number): number => {
    const n = src[i + 1];
    if (n === '(') {
      if (src[i + 2] === '(') {
        push({ t: 'dyn' });
        let d = 0;
        for (let j = i + 1; j < src.length; j++) {
          if (src[j] === '(') d++;
          else if (src[j] === ')' && --d === 0) {
            // `$(( $(cmd) ))`: an arithmetic body can hold substitutions that run.
            const body = src.slice(i + 3, j - 1);
            if (body.includes('$(') || body.includes('`')) nested(body);
            return j;
          }
        }
        bad.v = true;
        return src.length - 1;
      }
      push({ t: 'dyn' });
      if (depth >= MAX_DEPTH) {
        bad.v = true;
        return src.length - 1;
      }
      return lexInto(src, i + 2, out, depth + 1, true, bad) - 1;
    }
    if (n === '{') {
      const j = src.indexOf('}', i + 2);
      if (j < 0) bad.v = true;
      const end = j < 0 ? src.length : j;
      const body = src.slice(i + 2, end);
      push(NAME_RE.test(body) ? { t: 'var', name: body } : { t: 'dyn' });
      if (body.includes('$(') || body.includes('`')) nested(body);
      return end;
    }
    if (n !== undefined && /[A-Za-z_]/.test(n)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      push({ t: 'var', name: src.slice(i + 1, j) });
      return j - 1;
    }
    if (n === "'") {
      // ANSI-C quoting can spell any name with escapes.
      push({ t: 'dyn' });
      let j = i + 2;
      while (j < src.length && src[j] !== "'") j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) bad.v = true;
      return Math.min(j, src.length - 1);
    }
    if (n === '"') {
      startWord();
      quoted = true;
      return double(i + 2);
    }
    if (n !== undefined && /[0-9@*#?$!-]/.test(n)) {
      push({ t: 'dyn' });
      return i + 1;
    }
    startWord();
    lit += '$';
    return i;
  };

  /** Backtick substitution at `i`; returns the index of the closing backtick. */
  const backtick = (i: number): number => {
    let j = i + 1;
    while (j < src.length && src[j] !== '`') j += src[j] === '\\' ? 2 : 1;
    if (j >= src.length) bad.v = true;
    push({ t: 'dyn' });
    nested(src.slice(i + 1, j).replace(/\\([`$\\])/g, '$1'));
    return Math.min(j, src.length - 1);
  };

  /** Body of a double-quoted string starting at `i`; returns the index of the closing quote. */
  const double = (i: number): number => {
    let j = i;
    for (; j < src.length; j++) {
      const c = src[j];
      if (c === '"') return j;
      if (c === '\\' && j + 1 < src.length && '$`"\\\n'.includes(src[j + 1])) {
        if (src[j + 1] !== '\n') lit += src[j + 1];
        j++;
      } else if (c === '$') j = dollar(j);
      else if (c === '`') j = backtick(j);
      else lit += c;
    }
    bad.v = true;
    return j;
  };

  let i = start;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] === '\n') {
        i++;
        continue;
      }
      startWord();
      quoted = true;
      lit += src[i + 1] ?? '';
      i++;
    } else if (c === "'") {
      startWord();
      quoted = true;
      const j = src.indexOf("'", i + 1);
      if (j < 0) bad.v = true;
      const end = j < 0 ? src.length : j;
      lit += src.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      startWord();
      quoted = true;
      i = double(i + 1);
    } else if (c === '$') {
      i = dollar(i);
    } else if (c === '`') {
      i = backtick(i);
    } else if (c === '#' && !inWord) {
      // A comment runs to the end of the line.
      const j = src.indexOf('\n', i);
      i = (j < 0 ? src.length : j) - 1;
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\n' || c === '\r' || c === ';') {
      endCmd('seq');
    } else if (c === '&') {
      if (src[i + 1] === '&') {
        endCmd('and');
        i++;
      } else if (src[i + 1] === '>') {
        endWord();
        pendingRedirect = true;
        pendingInput = false;
        pendingOutput = true;
        i += src[i + 2] === '>' ? 2 : 1;
      } else endCmd('seq');
    } else if (c === '|') {
      if (src[i + 1] === '|') {
        endCmd('or');
        i++;
      } else {
        if (src[i + 1] === '&') i++;
        endCmd('pipe');
      }
    } else if (c === '(' && inWord && !quoted && parts.length === 0 && lit === '=') {
      // zsh `=(…)` process substitution at word start: a computed path, and commands of its own.
      lit = '';
      push({ t: 'dyn' });
      i = depth >= MAX_DEPTH ? src.length : lexInto(src, i + 1, out, depth + 1, true, bad) - 1;
      if (depth >= MAX_DEPTH) bad.v = true;
    } else if (c === '(' && inWord) {
      let d = 0;
      let j = i;
      for (; j < src.length; j++) {
        if (src[j] === '(') d++;
        else if (src[j] === ')' && --d === 0) break;
      }
      if (j >= src.length) bad.v = true;
      const body = src.slice(i + 1, j);
      if (parts.length === 0 && bare === lit.length && ARRAY_ASSIGN_RE.test(lit)) {
        // `a=( … )`, `a+=( … )`, `a[i]=( … )`: an array value; its words are
        // ordinary shell text, so substitutions inside are followed.
        push({ t: 'dyn' });
        nested(body);
      } else {
        // zsh glob group / qualifier mid-word (`.e(nv|x)`): part of the word, a
        // wildcard. One that can run code (`e:…:`, `+fn`, a substitution) fails closed.
        if (GROUP_RUNS_CODE_RE.test(body)) bad.v = true;
        lit += src.slice(i, j + 1);
        glob = true;
      }
      i = j;
    } else if (c === '(') {
      parens++;
      endCmd('group');
    } else if (c === ')') {
      if (untilParen && parens === 0) {
        endCmd('group');
        return i + 1;
      }
      parens = Math.max(0, parens - 1);
      endCmd('group');
    } else if (c === '<' || c === '>') {
      if (src[i + 1] === '(') {
        // Process substitution: a computed path, and commands of its own.
        push({ t: 'dyn' });
        if (depth >= MAX_DEPTH) bad.v = true;
        i = depth >= MAX_DEPTH ? src.length : lexInto(src, i + 2, out, depth + 1, true, bad) - 1;
        continue;
      }
      // A bare fd number (`2>`) belongs to the operator, not the arguments.
      if (inWord && !quoted && parts.length === 0 && /^\d+$/.test(lit)) {
        lit = '';
        inWord = false;
      } else endWord();
      let j = i + 1;
      while (j < src.length && '<>&|'.includes(src[j])) j++;
      pendingRedirect = true;
      // `<` and `<>` open a file for reading; here-docs and fd dups don't.
      const op = src.slice(i, j);
      pendingInput = op === '<' || op === '<>';
      pendingOutput = op !== '<';
      i = j - 1;
    } else {
      const mid = inWord;
      startWord();
      // zsh extended glob characters count only mid-word (`~` first is the home dir).
      if ('*?[{'.includes(c) || (mid && '^~#'.includes(c))) glob = true;
      if (c === '~' && lit === '' && parts.length === 0 && !quoted) {
        let j = i + 1;
        while (j < src.length && !/[\s/;&|()<>]/.test(src[j])) j++;
        if (j === i + 1) push({ t: 'var', name: 'HOME' });
        else push({ t: 'dyn' }); // ~user
        i = j - 1;
        continue;
      }
      if (!quoted && parts.length === 0) bare++;
      lit += c;
    }
  }
  if (untilParen) bad.v = true;
  endCmd('seq');
  return i;
}

/** Lexes a command line; `bad` is true when a quote, substitution or group is left open. */
function lexShell(src: string): { cmds: Cmd[]; bad: boolean } {
  const out: Cmd[] = [];
  const bad = { v: false };
  lexInto(src, 0, out, 0, false, bad);
  return { cmds: out, bad: bad.v };
}

/** A word after expansion. `text` carries `UNRESOLVED` where an expansion was unknown. */
export interface ShellWord {
  text: string;
  resolved: boolean;
  /** Has unquoted glob characters (`*`, `?`, `[`, `{`). */
  glob: boolean;
  /** Set (true) only on an input redirect target (`< file`): the command reads it. */
  input?: true;
  /** Set (true) on any redirect target but a plain `< file`: the command may write it. */
  output?: true;
}

export interface ShellCommand {
  /** Command name after wrappers (`sudo`, `env`, `command`, …), or '' when none. */
  name: string;
  /** Arguments after the command name. */
  args: ShellWord[];
  /** Every word of the command, redirect targets included. */
  words: ShellWord[];
  /** Directories this command may run in (each in kernel and logical form). */
  cwds: string[];
  /** The cwd became unknown at or before this command (a `cd` the guard could not resolve). */
  unknownCwd: boolean;
  /** A real `|` pipe from the command before feeds its stdin. */
  pipedIn: boolean;
  /** Arguments come from `xargs`, so its paths are not visible here. */
  viaXargs: boolean;
  /** Runs in another dir by a wrapper or option (`env -C`, `sudo -D`, `git -C`, `make -C`, `tar -C`). */
  chdir: boolean;
}

export interface ShellAnalysis {
  commands: ShellCommand[];
  /** Every directory any command may run in: the start cwd plus every `cd` target. */
  allCwds: string[];
  /** Some `cd` / `pushd` / `popd` / `source` left the cwd unknown. */
  unknownCwd: boolean;
}

// Constructs that bind or rebind variables in ways a single left-to-right pass
// cannot follow (loops, reads, functions, namerefs, sourcing). With any of them
// present, no variable is resolved.
const DYNAMIC_BINDING_RE =
  /(?:^|[^\w-])(?:for|select|while|until|read|getopts|mapfile|readarray|eval|let|source|unset|alias|function)(?=$|[^\w-])|\(\(|(?:^|[\s;&|(])\.\s|\bprintf\s+-v\b|\b(?:declare|typeset|local)\s+-\w*n|\w\s*\(\s*\)/;
// `NAME=`, plus `NAME+=` and `NAME[i]=`: the last two are treated as rebinds.
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+)?=/;
const DECL_BUILTINS = new Set(['export', 'readonly', 'declare', 'typeset', 'local']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const MAX_CWDS = 32;

function baseName(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

interface Unwrapped {
  /** Index of the real command in the argv (or its length). */
  idx: number;
  viaXargs: boolean;
  /** `env -C` / `sudo -D` (or `--chdir`) was given; `dir` is its value. */
  chdir: boolean;
  dir?: ShellWord;
  /** A wrapper long option the guard doesn't know (or `sudo --chroot`): the cwd is unknown. */
  unknownOpt: boolean;
}

interface Wrapper {
  /** Short option letter that takes the new cwd (`C` for env, `D` for sudo). */
  short: string;
  long: OptTable;
  /** Long options whose value is the new cwd. */
  dirs: Set<string>;
  /** Long options that move the command somewhere the guard can't follow. */
  opaque: Set<string>;
}

/** Strips command wrappers (`sudo`, `env`, `nice`, `xargs`, …) and notes a `--chdir` they apply. */
function unwrap(w: ShellWord[], from: number): Unwrapped {
  const r: Unwrapped = { idx: from, viaXargs: false, chdir: false, unknownOpt: false };
  let i = from;
  const skipOpts = (valued: string, wrap?: Wrapper): void => {
    while (i < w.length && w[i].text.startsWith('-') && w[i].text.length > 1) {
      const word = w[i];
      const t = word.text;
      i++;
      if (t === '--') return;
      if (wrap && t.startsWith('--')) {
        // getopt-style: an exact name or a unique prefix; anything else fails closed.
        const eq = t.indexOf('=');
        const o = longOpt(eq < 0 ? t.slice(2) : t.slice(2, eq), wrap.long);
        if (!o) {
          r.unknownOpt = true;
          continue;
        }
        let value: ShellWord | undefined;
        if (eq >= 0) value = { ...word, text: t.slice(eq + 1) };
        else if (o.valued) value = w[i++];
        if (wrap.dirs.has(o.name)) {
          r.chdir = true;
          r.dir = value;
        } else if (wrap.opaque.has(o.name)) r.unknownOpt = true;
        continue;
      }
      const chdirShort = wrap?.short;
      const k = chdirShort && !t.startsWith('--') ? t.indexOf(chdirShort, 1) : -1;
      if (k > 0) {
        r.chdir = true;
        r.dir = k + 1 < t.length ? { ...word, text: t.slice(k + 1) } : w[i++];
        continue;
      }
      if (!t.startsWith('--') && valued.includes(t[t.length - 1]) && i < w.length) i++;
    }
  };
  for (let guard = 0; guard < 16 && i < w.length; guard++) {
    const n = baseName(w[i].text);
    if (n === 'command' || n === 'builtin' || n === 'exec' || n === 'nohup' || n === 'time') {
      i++;
      skipOpts('');
    } else if (n === 'nice') {
      i++;
      skipOpts('n');
    } else if (n === 'sudo' || n === 'doas') {
      i++;
      skipOpts('ugChprtTU', SUDO_WRAP);
    } else if (n === 'env') {
      i++;
      skipOpts('uPS', ENV_WRAP);
      while (i < w.length && ASSIGN_RE.test(w[i].text)) i++;
    } else if (n === 'timeout' || n === 'gtimeout') {
      i++;
      skipOpts('sk');
      i++; // duration
    } else if (n === 'xargs') {
      r.viaXargs = true;
      i++;
      skipOpts('IiLlnPsdEa');
    } else break;
  }
  r.idx = i;
  return r;
}

interface State {
  vars: Map<string, string>;
  resolveVars: boolean;
  assignCount: Map<string, number>;
  base: Set<string>;
  cur: Set<string>;
  all: Set<string>;
  complex: boolean;
  unknown: boolean;
  chainPos: number;
  chainClean: boolean;
  commands: ShellCommand[];
  depth: number;
}

function expand(w: Word, st: State): ShellWord {
  let text = '';
  let resolved = true;
  let glob = false;
  for (const p of w.parts) {
    if (p.t === 'lit') {
      text += p.s;
      glob ||= p.glob;
    } else if (p.t === 'var' && st.resolveVars && st.vars.has(p.name)) {
      text += st.vars.get(p.name);
    } else {
      text += UNRESOLVED;
      resolved = false;
    }
  }
  return {
    text,
    resolved,
    glob,
    ...(w.input ? { input: true as const } : {}),
    ...(w.output ? { output: true as const } : {}),
  };
}

function cdTargets(from: Set<string>, t: string): Set<string> {
  const out = new Set<string>();
  const add = (k: string): void => {
    out.add(k);
    out.add(resolve(k));
  };
  if (isAbsolute(t)) add(t);
  else for (const c of from) add(`${c}/${t}`);
  return out;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Applies `cd`/`pushd`/`popd`/`chdir` to the state. */
function changeDir(name: string, args: ShellWord[], st: State): void {
  const unknown = (): void => {
    st.unknown = true;
    st.cur = new Set();
    st.chainClean = false;
  };
  if (name === 'popd') {
    unknown();
    return;
  }
  let i = 0;
  let noChange = false;
  for (; i < args.length; i++) {
    const a = args[i];
    if (!a.resolved) break;
    if (a.text === '--') {
      i++;
      break;
    }
    if (/^-[LPe@qsn]+$/.test(a.text)) {
      if (name === 'pushd' && a.text.includes('n')) noChange = true;
      continue;
    }
    if (/^[-+]\d+$/.test(a.text) || (a.text.startsWith('-') && a.text.length > 1)) {
      unknown();
      return;
    }
    break;
  }
  if (noChange) return;
  const rest = args.slice(i);
  let target: string | undefined;
  if (rest.length === 0) {
    if (name === 'pushd') {
      unknown(); // swaps the top two stack entries
      return;
    }
    target = st.resolveVars ? st.vars.get('HOME') : undefined;
  } else if (rest.length === 1) {
    const t = rest[0];
    if (t.resolved && !t.glob && t.text !== '-' && t.text !== '') target = t.text;
  }
  if (target === undefined) {
    unknown();
    return;
  }
  // A bare relative target (`cd name`) is looked up in CDPATH first.
  const bareRelative = !isAbsolute(target) && !/^\.\.?(?:\/|$)/.test(target);
  if (bareRelative && (st.assignCount.has('CDPATH') || process.env.CDPATH !== undefined)) {
    unknown();
    return;
  }
  const next = cdTargets(st.cur, target);
  if (bareRelative && ![...next].some(isDir)) {
    unknown();
    return;
  }
  if (next.size > MAX_CWDS) {
    unknown();
    return;
  }
  // The cwd is certain after this chain only if the cd always ran and could not fail.
  if (st.chainPos !== 0 || st.complex || ![...next].every(isDir)) st.chainClean = false;
  st.cur = next;
  for (const c of next) st.all.add(c);
}

function run(cmds: Cmd[], st: State): void {
  for (const cmd of cmds) {
    if (cmd.sep !== 'and') {
      const clean = st.chainClean && cmd.sep === 'seq';
      if (cmd.sep !== 'seq') st.complex = true;
      st.base = clean ? st.cur : new Set([...st.base, ...st.cur]);
      st.cur = new Set(st.base);
      st.chainPos = 0;
      st.chainClean = true;
    }
    // Expand once: `args` must hold the same objects as `words`, so policy can
    // single out an exact word (a sed script) by identity, not by its text.
    const all = cmd.words.map((w) => expand(w, st));
    const argvWords = cmd.words.filter((w) => !w.redirect);
    const argv = all.filter((_, i) => !cmd.words[i].redirect);
    let first = 0;
    const isAssign = (k: number): boolean => {
      const m = ASSIGN_RE.exec(argv[k].text);
      return m !== null && m[0].length <= argvWords[k].bare;
    };
    while (first < argv.length && isAssign(first)) first++;
    // Plain assignments that always run, made once in the whole line, are tracked.
    const certain = !st.complex && cmd.sep === 'seq';
    const assign = (w: ShellWord): void => {
      const m = ASSIGN_RE.exec(w.text);
      if (!m) return;
      if (m[2] !== undefined || m[3] !== undefined) {
        st.vars.delete(m[1]); // `X+=…` / `X[i]=…`
        return;
      }
      let value = w.text.slice(m[0].length);
      const home = st.vars.get('HOME');
      if (value === '~' || value.startsWith('~/')) {
        if (home === undefined) return void st.vars.delete(m[1]);
        value = home + value.slice(1);
      }
      if (certain && st.assignCount.get(m[1]) === 1 && w.resolved && !w.glob) {
        st.vars.set(m[1], value);
      } else st.vars.delete(m[1]);
    };
    if (first === argv.length) for (const w of argv) assign(w);
    else for (let k = 0; k < first; k++) st.vars.delete(ASSIGN_RE.exec(argv[k].text)?.[1] ?? '');
    const u = unwrap(argv, first);
    const name = u.idx < argv.length ? baseName(argv[u.idx].text) : '';
    const args = argv.slice(u.idx + 1);
    let cmdCwds = [...st.cur];
    let cmdUnknown = st.unknown;
    let chdir = false;
    const otherDir = (d: ShellWord | undefined): string[] => {
      chdir = true;
      if (d?.resolved && !d.glob && d.text !== '') {
        const t = [...cdTargets(st.cur, d.text)];
        for (const c of t) st.all.add(c);
        return t;
      }
      cmdUnknown = true;
      return [];
    };
    if (u.chdir) cmdCwds = otherDir(u.dir);
    if (u.unknownOpt) {
      chdir = true;
      cmdUnknown = true;
    }
    const dirTool = DIR_TOOLS[name];
    if (dirTool) {
      // `-C dir`, `--directory=dir`, bsdtar `--cd`, git `--git-dir`/`--work-tree`, by
      // unique prefix: the paths resolve there. An unknown long option fails closed.
      const missing: ShellWord = { text: '', resolved: false, glob: false };
      for (let k = 0; k < args.length; k++) {
        const t = args[k].text;
        if (t === '--') break;
        if (!t.startsWith('-') || t === '-') {
          if (dirTool.beforeSubcommand) break;
          continue;
        }
        let d: ShellWord | undefined;
        if (t.startsWith('--')) {
          const eq = t.indexOf('=');
          const o = longOpt(eq < 0 ? t.slice(2) : t.slice(2, eq), dirTool.opts);
          if (!o) {
            chdir = true;
            cmdUnknown = true;
            continue;
          }
          let value: ShellWord | undefined;
          if (eq >= 0) value = { ...args[k], text: t.slice(eq + 1) };
          else if (o.valued) value = args[++k] ?? missing;
          if (dirTool.dirs.has(o.name)) d = value ?? missing;
          else if (o.name === 'config-env') cmdUnknown = true;
        } else if (t === '-C') d = args[++k] ?? missing;
        else if (name === 'git' && t === '-c') {
          // `-c core.worktree=…` moves git's work tree.
          if (/worktree|gitdir|core\.bare/i.test(args[++k]?.text ?? '')) cmdUnknown = true;
        } else if (name !== 'git' && /^-C./.test(t)) d = { ...args[k], text: t.slice(2) };
        if (d === undefined) continue;
        cmdCwds.push(...otherDir(d));
        cmdUnknown = true;
      }
    }
    if (DECL_BUILTINS.has(name)) for (const w of args) assign(w);
    if (name === 'cd' || name === 'chdir' || name === 'pushd' || name === 'popd') {
      changeDir(name, args, st);
    } else if (name === 'source' || name === '.') {
      st.unknown = true;
      st.cur = new Set();
      st.chainClean = false;
    }
    st.commands.push({
      name,
      args,
      words: all,
      cwds: cmdCwds,
      unknownCwd: cmdUnknown,
      pipedIn: cmd.sep === 'pipe',
      viaXargs: u.viaXargs,
      chdir,
    });
    // `sh -c 'script'` and `eval …` run code the guard can read: follow it inline.
    let script: ShellWord | ShellWord[] | undefined;
    if (SHELLS.has(name)) {
      let j = 0;
      let hasC = false;
      for (; j < args.length && /^[-+]/.test(args[j].text); j++) {
        if (/^-[a-z]*c/.test(args[j].text)) hasC = true;
      }
      if (hasC) script = args[j];
    } else if (name === 'eval') script = args;
    if (script !== undefined) {
      const ws = Array.isArray(script) ? script : [script];
      if (ws.some((w) => !w.resolved) || st.depth >= 3) {
        st.unknown = true;
        st.cur = new Set();
        st.chainClean = false;
      } else {
        const { cmds: inner, bad } = lexShell(ws.map((w) => w.text).join(' '));
        if (bad) st.unknown = true;
        if (inner[0]) inner[0].sep = 'group';
        st.depth++;
        run(inner, st);
        st.depth--;
      }
    }
    st.chainPos++;
  }
}

/**
 * Follows `cd`, `pushd`, `popd`, subshells, braces, and simple variables
 * through a command line. `baseCwd` is the session cwd.
 */
export function analyzeShell(src: string, baseCwd: string): ShellAnalysis {
  const { cmds, bad } = lexShell(src);
  const resolveVars = !DYNAMIC_BINDING_RE.test(src);
  const assignCount = new Map<string, number>();
  for (const c of cmds) {
    for (const w of c.words) {
      const p = w.parts[0];
      const m = p?.t === 'lit' ? ASSIGN_RE.exec(p.s) : null;
      if (m) assignCount.set(m[1], (assignCount.get(m[1]) ?? 0) + (m[2] || m[3] ? 2 : 1));
    }
  }
  const vars = new Map<string, string>();
  if (!assignCount.has('HOME')) vars.set('HOME', homedir());
  const base = new Set([baseCwd, resolve(baseCwd)]);
  const st: State = {
    vars,
    resolveVars,
    assignCount,
    base,
    cur: new Set(base),
    all: new Set(base),
    complex: false,
    unknown: false,
    chainPos: 0,
    chainClean: true,
    commands: [],
    depth: 0,
  };
  // An unterminated quote or substitution: the parse can't be trusted, so fail closed.
  if (bad) st.unknown = true;
  run(cmds, st);
  return { commands: st.commands, allCwds: [...st.all], unknownCwd: st.unknown };
}

/** What a search-capable command reads, as far as its argv shows. */
export interface SearchSpec {
  /** Directories or files it searches; empty means the cwd (or stdin, see `readsStdin`). */
  roots: ShellWord[];
  /** Also search the cwd: an unknown option may have taken the root as its value. */
  plusCwd: boolean;
  /** No root given and a real `|` pipe feeds it, so it reads the pipe. */
  readsStdin: boolean;
  /** The paths come from stdin (`xargs`), so the guard can't see them. */
  rootsUnknown: boolean;
  /** Follows symlinks while recursing. */
  follows: boolean;
}

type OptTable = { long: Map<string, boolean>; shortFlags: string; shortValue: string };

const table = (
  flags: string[],
  valued: string[],
  shortFlags: string,
  shortValue: string,
): OptTable => ({
  long: new Map([
    ...flags.map((f) => [f, false] as const),
    ...valued.map((v) => [v, true] as const),
  ]),
  shortFlags,
  shortValue,
});

const GREP_OPTS = table(
  [
    'ignore-case',
    'no-ignore-case',
    'word-regexp',
    'line-regexp',
    'null-data',
    'no-messages',
    'invert-match',
    'version',
    'help',
    'byte-offset',
    'line-number',
    'no-line-number',
    'line-buffered',
    'with-filename',
    'no-filename',
    'only-matching',
    'quiet',
    'silent',
    'text',
    'recursive',
    'dereference-recursive',
    'files-without-match',
    'files-with-matches',
    'count',
    'initial-tab',
    'null',
    'color',
    'colour',
    'binary',
    'extended-regexp',
    'fixed-strings',
    'basic-regexp',
    'perl-regexp',
    'no-group-separator',
  ],
  [
    'regexp',
    'file',
    'max-count',
    'label',
    'binary-files',
    'directories',
    'devices',
    'include',
    'exclude',
    'exclude-from',
    'exclude-dir',
    'before-context',
    'after-context',
    'context',
    'group-separator',
  ],
  'EFGPiyvwxcLlobHhnTuZzaUVqsrRIJMNOSp0123456789',
  'efmABCdD',
);
const RG_OPTS = table(
  [
    'hidden',
    'no-ignore',
    'no-ignore-vcs',
    'no-ignore-parent',
    'no-ignore-dot',
    'no-ignore-global',
    'no-ignore-exclude',
    'no-ignore-files',
    'ignore-case',
    'smart-case',
    'case-sensitive',
    'fixed-strings',
    'word-regexp',
    'line-regexp',
    'line-number',
    'no-line-number',
    'count',
    'count-matches',
    'files-with-matches',
    'files-without-match',
    'json',
    'vimgrep',
    'heading',
    'no-heading',
    'with-filename',
    'no-filename',
    'only-matching',
    'invert-match',
    'multiline',
    'multiline-dotall',
    'pcre2',
    'null',
    'null-data',
    'text',
    'binary',
    'search-zip',
    'unrestricted',
    'follow',
    'no-messages',
    'quiet',
    'stats',
    'trim',
    'column',
    'no-column',
    'byte-offset',
    'crlf',
    'passthru',
    'no-config',
    'one-file-system',
    'sort-files',
    'line-buffered',
    'block-buffered',
    'debug',
    'trace',
    'files',
    'type-list',
    'version',
    'help',
    'pcre2-version',
    'glob-case-insensitive',
    'include-zero',
    'pretty',
    'no-unicode',
    'mmap',
    'no-mmap',
    'max-columns-preview',
    'no-require-git',
    'auto-hybrid-regex',
    'no-pcre2-unicode',
  ],
  [
    'regexp',
    'file',
    'glob',
    'iglob',
    'type',
    'type-not',
    'type-add',
    'type-clear',
    'max-count',
    'after-context',
    'before-context',
    'context',
    'max-columns',
    'threads',
    'encoding',
    'replace',
    'colors',
    'color',
    'sort',
    'sortr',
    'pre',
    'pre-glob',
    'max-depth',
    'maxdepth',
    'max-filesize',
    'path-separator',
    'context-separator',
    'field-match-separator',
    'field-context-separator',
    'engine',
    'dfa-size-limit',
    'regex-size-limit',
    'ignore-file',
    'hyperlink-format',
    'generate',
  ],
  'FHILNPSUVabchilnopqsuvwxz0.',
  'ABCEMdefgjmrtT',
);
const GIT_GREP_OPTS = table(
  [
    'cached',
    'no-index',
    'untracked',
    'no-exclude-standard',
    'exclude-standard',
    'recurse-submodules',
    'text',
    'textconv',
    'no-textconv',
    'ignore-case',
    'word-regexp',
    'invert-match',
    'full-name',
    'extended-regexp',
    'basic-regexp',
    'perl-regexp',
    'fixed-strings',
    'line-number',
    'column',
    'files-with-matches',
    'name-only',
    'files-without-match',
    'null',
    'only-matching',
    'count',
    'color',
    'no-color',
    'break',
    'heading',
    'show-function',
    'function-context',
    'and',
    'or',
    'not',
    'all-match',
    'quiet',
  ],
  [
    'max-depth',
    'threads',
    'context',
    'after-context',
    'before-context',
    'max-count',
    'open-files-in-pager',
  ],
  'aiIvwhHEGPFnlLzocWpq0123456789',
  'efABCmO',
);
const FD_OPTS = table(
  [
    'hidden',
    'no-ignore',
    'no-ignore-vcs',
    'unrestricted',
    'case-sensitive',
    'ignore-case',
    'glob',
    'regex',
    'fixed-strings',
    'absolute-path',
    'list-details',
    'follow',
    'full-path',
    'print0',
    'prune',
    'one-file-system',
    'quiet',
    'show-errors',
    'help',
    'version',
  ],
  [
    'max-depth',
    'min-depth',
    'exact-depth',
    'type',
    'extension',
    'exclude',
    'size',
    'changed-within',
    'changed-before',
    'owner',
    'color',
    'threads',
    'max-results',
    'search-path',
    'base-directory',
    'path-separator',
    'ignore-file',
    'format',
    'and',
  ],
  'HIusiglLpaq01hV',
  'dtecjSEo',
);

const ENV_WRAP: Wrapper = {
  short: 'C',
  long: table(
    ['ignore-environment', 'null', 'debug', 'help', 'version', 'list-signal-handling'],
    ['unset', 'chdir', 'split-string', 'default-signal', 'ignore-signal', 'block-signal'],
    '',
    '',
  ),
  dirs: new Set(['chdir']),
  opaque: new Set(['split-string']),
};
const SUDO_WRAP: Wrapper = {
  short: 'D',
  long: table(
    [
      'askpass',
      'background',
      'bell',
      'edit',
      'help',
      'login',
      'list',
      'non-interactive',
      'preserve-groups',
      'preserve-env',
      'remove-timestamp',
      'reset-timestamp',
      'shell',
      'stdin',
      'validate',
      'version',
    ],
    [
      'close-from',
      'chdir',
      'chroot',
      'group',
      'host',
      'prompt',
      'role',
      'type',
      'command-timeout',
      'other-user',
      'user',
    ],
    '',
    '',
  ),
  dirs: new Set(['chdir']),
  opaque: new Set(['chroot']),
};

interface DirTool {
  opts: OptTable;
  /** Long options whose value is a directory the command works in. */
  dirs: Set<string>;
  /** Options end at the first word that isn't one (git's subcommand). */
  beforeSubcommand: boolean;
}

const GIT_DIR_TOOL: DirTool = {
  opts: table(
    [
      'paginate',
      'no-pager',
      'no-replace-objects',
      'no-lazy-fetch',
      'no-optional-locks',
      'no-advice',
      'bare',
      'literal-pathspecs',
      'glob-pathspecs',
      'noglob-pathspecs',
      'icase-pathspecs',
      'html-path',
      'man-path',
      'info-path',
      'version',
      'help',
      'exec-path',
      'list-cmds',
    ],
    ['git-dir', 'work-tree', 'namespace', 'config-env', 'super-prefix', 'attr-source'],
    '',
    '',
  ),
  dirs: new Set(['git-dir', 'work-tree']),
  beforeSubcommand: true,
};
const TAR_DIR_TOOL: DirTool = {
  opts: table(
    [
      'create',
      'extract',
      'get',
      'list',
      'append',
      'update',
      'concatenate',
      'catenate',
      'delete',
      'diff',
      'compare',
      'test-label',
      'gzip',
      'gunzip',
      'ungzip',
      'bzip2',
      'xz',
      'lzip',
      'lzma',
      'lzop',
      'zstd',
      'compress',
      'uncompress',
      'auto-compress',
      'verbose',
      'to-stdout',
      'keep-old-files',
      'keep-newer-files',
      'overwrite',
      'unlink-first',
      'recursive-unlink',
      'preserve-permissions',
      'same-permissions',
      'preserve-order',
      'same-order',
      'preserve',
      'no-same-owner',
      'same-owner',
      'no-same-permissions',
      'numeric-owner',
      'dereference',
      'hard-dereference',
      'one-file-system',
      'absolute-names',
      'sparse',
      'totals',
      'wildcards',
      'no-wildcards',
      'anchored',
      'no-anchored',
      'ignore-case',
      'no-ignore-case',
      'recursion',
      'no-recursion',
      'null',
      'no-null',
      'exclude-vcs',
      'exclude-vcs-ignores',
      'exclude-backups',
      'exclude-caches',
      'show-transformed-names',
      'check-links',
      'interactive',
      'confirmation',
      'ignore-zeros',
      'ignore-failed-read',
      'verify',
      'remove-files',
      'help',
      'version',
      'usage',
      'utc',
      'full-time',
      'posix',
      'fast-read',
      'xattrs',
      'no-xattrs',
      'acls',
      'no-acls',
      'checkpoint',
      'backup',
    ],
    [
      'directory',
      'cd',
      'file',
      'exclude',
      'exclude-from',
      'files-from',
      'transform',
      'xform',
      'owner',
      'group',
      'mode',
      'mtime',
      'newer',
      'newer-mtime',
      'after-date',
      'label',
      'format',
      'blocking-factor',
      'record-size',
      'tape-length',
      'strip-components',
      'use-compress-program',
      'checkpoint-action',
      'warning',
      'suffix',
      'index-file',
      'volno-file',
      'rsh-command',
      'sort',
      'quoting-style',
      'options',
      'include',
      'exclude-tag',
      'level',
      'listed-incremental',
      'starting-file',
    ],
    '',
    '',
  ),
  dirs: new Set(['directory', 'cd']),
  beforeSubcommand: false,
};
const MAKE_DIR_TOOL: DirTool = {
  opts: table(
    [
      'always-make',
      'environment-overrides',
      'ignore-errors',
      'keep-going',
      'just-print',
      'dry-run',
      'recon',
      'print-data-base',
      'question',
      'no-builtin-rules',
      'no-builtin-variables',
      'silent',
      'quiet',
      'no-silent',
      'no-keep-going',
      'stop',
      'touch',
      'trace',
      'version',
      'print-directory',
      'no-print-directory',
      'warn-undefined-variables',
      'check-symlink-times',
      'help',
      'jobs',
      'load-average',
      'max-load',
      'debug',
      'output-sync',
      'shuffle',
    ],
    [
      'directory',
      'file',
      'makefile',
      'include-dir',
      'old-file',
      'assume-old',
      'what-if',
      'new-file',
      'assume-new',
      'eval',
    ],
    '',
    '',
  ),
  dirs: new Set(['directory']),
  beforeSubcommand: false,
};
const DIR_TOOLS: Record<string, DirTool | undefined> = {
  git: GIT_DIR_TOOL,
  tar: TAR_DIR_TOOL,
  gtar: TAR_DIR_TOOL,
  bsdtar: TAR_DIR_TOOL,
  make: MAKE_DIR_TOOL,
  gmake: MAKE_DIR_TOOL,
};

/** Resolves a long option the way getopt does: an exact name, or a unique prefix. */
function longOpt(name: string, t: OptTable): { name: string; valued: boolean } | undefined {
  const exact = t.long.get(name);
  if (exact !== undefined) return { name, valued: exact };
  const hits = [...t.long.keys()].filter((k) => k.startsWith(name));
  return hits.length === 1 ? { name: hits[0], valued: t.long.get(hits[0]) ?? false } : undefined;
}

interface Scan {
  positional: ShellWord[];
  /** Options seen, by canonical name (`-r`, `recursive`), with their values. */
  opts: { name: string; value?: string }[];
  /** An option the table doesn't know. */
  unknown: boolean;
}

/** getopt-style scan of `args`; stops treating words as options after `--` (and after `stopAt`). */
function scan(args: ShellWord[], t: OptTable, stopAt?: Set<string>): Scan {
  const out: Scan = { positional: [], opts: [], unknown: false };
  let done = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const w = a.text;
    if (done || !a.resolved || !w.startsWith('-') || w === '-') {
      out.positional.push(a);
      continue;
    }
    if (w === '--') {
      done = true;
      continue;
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const o = longOpt(eq < 0 ? w.slice(2) : w.slice(2, eq), t);
      if (!o) {
        out.unknown = true;
        continue;
      }
      let value = eq >= 0 ? w.slice(eq + 1) : undefined;
      if (value === undefined && o.valued) value = args[++i]?.text;
      out.opts.push({ name: o.name, value });
      if (stopAt?.has(o.name)) done = true;
      continue;
    }
    for (let k = 1; k < w.length; k++) {
      const ch = w[k];
      if (t.shortValue.includes(ch)) {
        const value = k + 1 < w.length ? w.slice(k + 1) : args[++i]?.text;
        out.opts.push({ name: `-${ch}`, value });
        if (stopAt?.has(`-${ch}`)) done = true;
        break;
      }
      if (!t.shortFlags.includes(ch)) out.unknown = true;
      out.opts.push({ name: `-${ch}` });
    }
  }
  return out;
}

const has = (s: Scan, ...names: string[]): boolean => s.opts.some((o) => names.includes(o.name));

/** `--directories` / `-d` take `read`, `recurse` or `skip`, by any unambiguous prefix. */
function recursesDirs(v: string | undefined): boolean {
  const x = (v ?? '').toLowerCase();
  const clearly = (w: string): boolean => x !== '' && w.startsWith(x) && !'recurse'.startsWith(x);
  return !(clearly('read') || clearly('skip'));
}

function envNames(raw: string, name: string): boolean {
  return new RegExp(`\\b${name}\\b`).test(raw) || process.env[name] !== undefined;
}

/**
 * The search a command makes, or null when it reads no directory tree. Fail
 * closed: an option the guard doesn't know counts as recursive and may have
 * swallowed the root; exclusions, include globs and types earn no credit.
 */
export function searchSpecOf(c: ShellCommand, raw: string): SearchSpec | null {
  const spec: SearchSpec = {
    roots: [],
    plusCwd: false,
    readsStdin: false,
    // `xargs` appends paths from stdin, whatever the argv shows.
    rootsUnknown: c.viaXargs,
    follows: false,
  };
  const pipeOnly = (): void => {
    if (spec.roots.length === 0 && c.pipedIn) spec.readsStdin = true;
  };
  const afterPattern = (s: Scan, inOption: boolean): ShellWord[] =>
    inOption ? s.positional : s.positional.slice(1);
  const name = c.name;
  if (name === 'grep' || name === 'egrep' || name === 'fgrep' || name === 'ggrep') {
    const s = scan(c.args, GREP_OPTS);
    const recursive =
      has(s, '-r', '-R', 'recursive', 'dereference-recursive') ||
      s.opts.some((o) => (o.name === '-d' || o.name === 'directories') && recursesDirs(o.value)) ||
      s.unknown ||
      envNames(raw, 'GREP_OPTIONS');
    if (!recursive) return null;
    spec.follows = has(s, '-R', 'dereference-recursive', '-S');
    spec.roots = afterPattern(s, has(s, '-e', '-f', 'regexp', 'file'));
    spec.plusCwd = s.unknown;
    return spec; // grep -r with no file searches the cwd even under a pipe
  }
  if (name === 'ugrep' || name === 'ug') {
    const s = scan(c.args, GREP_OPTS);
    spec.follows = has(s, '-R', 'dereference-recursive', '-S');
    spec.roots = afterPattern(s, has(s, '-e', '-f', 'regexp', 'file'));
    spec.plusCwd = s.unknown;
    return spec;
  }
  if (name === 'rg' || name === 'ripgrep') {
    const s = scan(c.args, RG_OPTS);
    if (has(s, 'version', 'help', '-V', '-h', 'type-list', 'pcre2-version')) return null;
    spec.follows =
      has(s, '-L', 'follow') || (envNames(raw, 'RIPGREP_CONFIG_PATH') && !has(s, 'no-config'));
    spec.roots = has(s, 'files')
      ? s.positional
      : afterPattern(s, has(s, '-e', '-f', 'regexp', 'file'));
    spec.plusCwd = s.unknown;
    pipeOnly();
    return spec;
  }
  if (name === 'ag' || name === 'ack' || name === 'ack-grep') {
    const opts = c.args.filter((a) => a.resolved && a.text.startsWith('-'));
    spec.roots = c.args.filter((a) => !opts.includes(a)).slice(1);
    spec.follows = opts.some(
      (a) => a.text === '--follow' || (name === 'ag' && /^-[a-zA-Z]*f/.test(a.text)),
    );
    // Option arity is not modelled, so any option may have taken the root.
    spec.plusCwd = opts.length > 0;
    pipeOnly();
    return spec;
  }
  if (name === 'git') {
    // `git [global options] grep …`
    let i = 0;
    while (i < c.args.length && c.args[i].text.startsWith('-')) {
      i += /^-[Cc]$|^--(?:git-dir|work-tree|namespace|exec-path|config-env)$/.test(c.args[i].text)
        ? 2
        : 1;
    }
    if (c.args[i]?.text !== 'grep') return null;
    const s = scan(c.args.slice(i + 1), GIT_GREP_OPTS);
    spec.roots = afterPattern(s, has(s, '-e', '-f'));
    spec.plusCwd = s.unknown;
    return spec;
  }
  if (name === 'find') {
    let i = 0;
    while (i < c.args.length && /^-(?:[HLP]|D|O\d*)$/.test(c.args[i].text)) {
      if (c.args[i].text === '-L' || c.args[i].text === '-H') spec.follows = true;
      i += c.args[i].text === '-D' ? 2 : 1;
    }
    for (; i < c.args.length; i++) {
      const t = c.args[i].text;
      if (c.args[i].resolved && (t.startsWith('-') || t === '(' || t === '!')) break;
      spec.roots.push(c.args[i]);
    }
    if (c.args.some((a) => a.text === '-follow')) spec.follows = true;
    return spec;
  }
  if (name === 'fd' || name === 'fdfind') {
    const s = scan(c.args, FD_OPTS, new Set(['-x', '-X', 'exec', 'exec-batch']));
    spec.follows = has(s, '-L', 'follow');
    spec.roots = s.positional.slice(1);
    for (const o of s.opts) {
      if ((o.name === 'search-path' || o.name === 'base-directory') && o.value !== undefined) {
        spec.roots.push({ text: o.value, resolved: true, glob: false });
      }
    }
    spec.plusCwd = s.unknown;
    return spec;
  }
  if (name === 'tree') {
    const s = scan(c.args, table([], ['filelimit', 'charset', 'timefmt', 'sort'], '', 'LPIoHT'));
    spec.follows = has(s, '-l');
    spec.roots = s.positional;
    return spec;
  }
  if (name === 'du' || name === 'ls') {
    const flags = c.args
      .filter((a) => a.resolved && /^-[a-zA-Z]+$/.test(a.text))
      .map((a) => a.text);
    const longs = c.args.filter((a) => a.resolved && a.text.startsWith('--')).map((a) => a.text);
    const reads =
      name === 'du'
        ? flags.some((f) => f.includes('a')) || longs.includes('--all')
        : flags.some((f) => f.includes('R')) || longs.includes('--recursive');
    if (!reads) return null;
    spec.follows = flags.some((f) => f.includes('L')) || longs.includes('--dereference');
    spec.roots = c.args.filter((a) => !(a.resolved && a.text.startsWith('-')));
    return spec;
  }
  return null;
}
