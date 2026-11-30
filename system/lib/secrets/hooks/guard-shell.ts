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
  /** `<`-style redirect target (`<`, `<<`, `<<<`, `<>`); output targets are `redirect` only. */
  stdin: boolean;
  redirect: boolean;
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
const MAX_DEPTH = 8;

/** Lexes `src` into commands, pushing the commands of nested substitutions too (before their parent). */
function lexInto(
  src: string,
  start: number,
  out: Cmd[],
  depth: number,
  untilParen: boolean,
): number {
  let words: Word[] = [];
  let parts: Part[] = [];
  let lit = '';
  let glob = false;
  let inWord = false;
  let quoted = false;
  let bare = 0;
  let stdin = false;
  let redirect = false;
  let pendingRedirect: 'in' | 'out' | null = null;
  let sep: Sep = depth > 0 ? 'group' : 'seq';
  let parens = 0;

  const startWord = (): void => {
    if (inWord) return;
    inWord = true;
    redirect = pendingRedirect !== null;
    stdin = pendingRedirect === 'in';
    pendingRedirect = null;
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
    const w: Word = { parts, quoted, bare, stdin, redirect };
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
  const nested = (inner: string): void => {
    if (depth < MAX_DEPTH) lexInto(inner, 0, out, depth + 1, false);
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
          else if (src[j] === ')' && --d === 0) return j;
        }
        return src.length - 1;
      }
      push({ t: 'dyn' });
      if (depth >= MAX_DEPTH) return src.length - 1;
      return lexInto(src, i + 2, out, depth + 1, true) - 1;
    }
    if (n === '{') {
      const j = src.indexOf('}', i + 2);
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
        pendingRedirect = 'out';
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
        i = depth >= MAX_DEPTH ? src.length : lexInto(src, i + 2, out, depth + 1, true) - 1;
        continue;
      }
      // A bare fd number (`2>`) belongs to the operator, not the arguments.
      if (inWord && !quoted && parts.length === 0 && /^\d+$/.test(lit)) {
        lit = '';
        inWord = false;
      } else endWord();
      let j = i + 1;
      while (j < src.length && '<>&|'.includes(src[j])) j++;
      pendingRedirect = c === '<' ? 'in' : 'out';
      i = j - 1;
    } else {
      startWord();
      if ('*?[{'.includes(c)) glob = true;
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
  endCmd('seq');
  return i;
}

function lexShell(src: string): Cmd[] {
  const out: Cmd[] = [];
  lexInto(src, 0, out, 0, false);
  return out;
}

/** A word after expansion. `text` carries `UNRESOLVED` where an expansion was unknown. */
export interface ShellWord {
  text: string;
  resolved: boolean;
  /** Has unquoted glob characters (`*`, `?`, `[`, `{`). */
  glob: boolean;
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
  /** Reads stdin from a pipe or an input redirect, so a search with no path reads that. */
  stdin: boolean;
  /** Arguments come from `xargs`, so its paths are not visible here. */
  viaXargs: boolean;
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
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const DECL_BUILTINS = new Set(['export', 'readonly', 'declare', 'typeset', 'local']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const MAX_CWDS = 32;

function baseName(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

/** Strips command wrappers; returns the real command's index in `w` (or w.length). */
function unwrap(w: ShellWord[], from: number): { idx: number; viaXargs: boolean } {
  let i = from;
  let viaXargs = false;
  const skipOpts = (valued: string): void => {
    while (i < w.length && w[i].text.startsWith('-') && w[i].text.length > 1) {
      const t = w[i].text;
      i++;
      if (t === '--') return;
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
      skipOpts('ugCDhprtTU');
    } else if (n === 'env') {
      i++;
      skipOpts('uCPS');
      while (i < w.length && ASSIGN_RE.test(w[i].text)) i++;
    } else if (n === 'timeout' || n === 'gtimeout') {
      i++;
      skipOpts('sk');
      i++; // duration
    } else if (n === 'xargs') {
      viaXargs = true;
      i++;
      skipOpts('IiLlnPsdEa');
    } else break;
  }
  return { idx: i, viaXargs };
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
  return { text, resolved, glob };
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
  const next = cdTargets(st.cur, target);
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
    const all = cmd.words.map((w) => expand(w, st));
    const argvWords = cmd.words.filter((w) => !w.redirect);
    const argv = argvWords.map((w) => expand(w, st));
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
    const { idx, viaXargs } = unwrap(argv, first);
    const name = idx < argv.length ? baseName(argv[idx].text) : '';
    const args = argv.slice(idx + 1);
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
      cwds: [...st.cur],
      unknownCwd: st.unknown,
      stdin: cmd.sep === 'pipe' || cmd.words.some((w) => w.stdin),
      viaXargs,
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
        const inner = lexShell(ws.map((w) => w.text).join(' '));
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
  const cmds = lexShell(src);
  const resolveVars = !DYNAMIC_BINDING_RE.test(src);
  const assignCount = new Map<string, number>();
  for (const c of cmds) {
    for (const w of c.words) {
      const p = w.parts[0];
      const m = p?.t === 'lit' ? ASSIGN_RE.exec(p.s) : null;
      if (m) assignCount.set(m[1], (assignCount.get(m[1]) ?? 0) + 1);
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
  run(cmds, st);
  return { commands: st.commands, allCwds: [...st.all], unknownCwd: st.unknown };
}

/** What a recursive search command reads, as far as its argv shows. */
export interface SearchSpec {
  /** Directories or files it searches; empty means the cwd (or stdin, see `readsStdin`). */
  roots: ShellWord[];
  /** No path given and input comes from a pipe or redirect, so nothing on disk is searched. */
  readsStdin: boolean;
  /** The paths come from stdin (`xargs`), so the guard can't see them. */
  rootsUnknown: boolean;
  /** rg-style globs (`-g`, `--glob`, `--iglob`), in order; `fold` for case-insensitive ones. */
  globs: { glob: string; fold: boolean }[];
  /** grep `--exclude-dir=` values. */
  excludeDirs: string[];
  /** grep `--exclude=` values. */
  excludeFiles: string[];
  /** grep `--include=` values. */
  includes: string[];
}

const GREP_NAMES = new Set(['grep', 'egrep', 'fgrep', 'ggrep']);
const GREP_LONG_VALUE = new Set([
  '--regexp',
  '--file',
  '--max-count',
  '--after-context',
  '--before-context',
  '--context',
  '--directories',
  '--devices',
  '--exclude',
  '--exclude-from',
  '--exclude-dir',
  '--include',
  '--label',
  '--binary-files',
  '--group-separator',
]);
const RG_LONG_VALUE = new Set([
  '--regexp',
  '--file',
  '--glob',
  '--iglob',
  '--type',
  '--type-not',
  '--type-add',
  '--type-clear',
  '--max-count',
  '--after-context',
  '--before-context',
  '--context',
  '--max-columns',
  '--threads',
  '--encoding',
  '--replace',
  '--colors',
  '--color',
  '--sort',
  '--sortr',
  '--pre',
  '--pre-glob',
  '--max-depth',
  '--maxdepth',
  '--max-filesize',
  '--path-separator',
  '--context-separator',
  '--field-match-separator',
  '--field-context-separator',
  '--engine',
  '--dfa-size-limit',
  '--regex-size-limit',
  '--ignore-file',
  '--hyperlink-format',
  '--generate',
]);
// rg modes that print names, help or config, not file contents.
const RG_NO_CONTENT = new Set([
  '--files',
  '--type-list',
  '--version',
  '--help',
  '-V',
  '-h',
  '--pcre2-version',
]);
const FIND_READ_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

function emptySpec(): SearchSpec {
  return {
    roots: [],
    readsStdin: false,
    rootsUnknown: false,
    globs: [],
    excludeDirs: [],
    excludeFiles: [],
    includes: [],
  };
}

/** A literal option value (no expansion, no glob), else undefined. */
function literal(w: ShellWord | undefined): string | undefined {
  return w?.resolved ? w.text : undefined;
}

/** Splits grep/rg-style argv into options (handed to `onOpt`) and positionals. */
function scanArgs(
  args: ShellWord[],
  longValue: Set<string>,
  shortValue: string,
  onOpt: (name: string, value: ShellWord | undefined) => void,
): ShellWord[] {
  const positional: ShellWord[] = [];
  let done = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const t = a.text;
    if (done || !a.resolved || !t.startsWith('-') || t === '-') {
      positional.push(a);
      continue;
    }
    if (t === '--') {
      done = true;
      continue;
    }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq < 0 ? t : t.slice(0, eq);
      let value: ShellWord | undefined;
      if (eq >= 0) value = { ...a, text: t.slice(eq + 1) };
      else if (longValue.has(name)) value = args[++i];
      onOpt(name, value);
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k];
      if (shortValue.includes(ch)) {
        const value = k + 1 < t.length ? { ...a, text: t.slice(k + 1) } : args[++i];
        onOpt(`-${ch}`, value);
        break;
      }
      onOpt(`-${ch}`, undefined);
    }
  }
  return positional;
}

/**
 * The search a grep / rg / ag / ack / find command makes, or null when it is
 * not a recursive content search (plain grep on files, `find` that only lists
 * names, `rg --files`).
 */
export function searchSpecOf(c: ShellCommand, raw: string): SearchSpec | null {
  const spec = emptySpec();
  // `xargs` appends paths from stdin, whatever the argv shows.
  spec.rootsUnknown = c.viaXargs;
  if (GREP_NAMES.has(c.name)) {
    let recursive = false;
    let patternInOption = false;
    const pos = scanArgs(c.args, GREP_LONG_VALUE, 'efmABCdD', (name, value) => {
      const v = literal(value);
      if (name === '-r' || name === '-R' || name === '--recursive') recursive = true;
      else if (name === '--dereference-recursive') recursive = true;
      else if ((name === '-d' || name === '--directories') && v === 'recurse') recursive = true;
      else if (name === '-e' || name === '-f' || name === '--regexp' || name === '--file') {
        patternInOption = true;
      } else if (name === '--exclude-dir' && v !== undefined) spec.excludeDirs.push(v);
      else if (name === '--exclude' && v !== undefined) spec.excludeFiles.push(v);
      else if (name === '--include' && v !== undefined) spec.includes.push(v);
    });
    if (!recursive) return null;
    spec.roots = patternInOption ? pos : pos.slice(1);
    // grep -r with no file searches the cwd even when stdin is a pipe (GNU).
    return spec;
  }
  if (c.name === 'rg') {
    let patternInOption = false;
    let foldAll = false;
    let noContent = false;
    const pos = scanArgs(c.args, RG_LONG_VALUE, 'efgtTmABCMjEdr', (name, value) => {
      if (RG_NO_CONTENT.has(name)) noContent = true;
      else if (name === '-e' || name === '-f' || name === '--regexp' || name === '--file') {
        patternInOption = true;
      } else if (name === '--glob-case-insensitive') foldAll = true;
      else if (name === '-g' || name === '--glob' || name === '--iglob') {
        const v = literal(value);
        // An unreadable glob is dropped: it can only exclude, and exclusions are never assumed.
        if (v !== undefined) spec.globs.push({ glob: v, fold: name === '--iglob' });
      }
    });
    if (noContent) return null;
    if (foldAll) for (const g of spec.globs) g.fold = true;
    spec.roots = patternInOption ? pos : pos.slice(1);
    if (spec.roots.length === 0 && c.stdin) spec.readsStdin = true;
    return spec;
  }
  if (c.name === 'ag' || c.name === 'ack' || c.name === 'ack-grep') {
    const pos = c.args.filter((a) => !(a.resolved && a.text.startsWith('-')));
    spec.roots = pos.slice(1);
    if (spec.roots.length === 0 && c.stdin) spec.readsStdin = true;
    return spec;
  }
  if (c.name === 'find') {
    const reads =
      c.args.some((a) => FIND_READ_ACTIONS.has(a.text)) ||
      /(?:^|[^\w-])xargs(?=$|[^\w-])/.test(raw);
    if (!reads) return null;
    let i = 0;
    while (i < c.args.length && /^-(?:[HLP]|D|O\d*)$/.test(c.args[i].text)) {
      i += c.args[i].text === '-D' ? 2 : 1;
    }
    const roots: ShellWord[] = [];
    for (; i < c.args.length; i++) {
      const t = c.args[i].text;
      if (c.args[i].resolved && (t.startsWith('-') || t === '(' || t === '!')) break;
      roots.push(c.args[i]);
    }
    spec.roots = roots;
    return spec;
  }
  return null;
}
