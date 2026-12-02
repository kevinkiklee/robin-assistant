// Blind-window policy (spec 6.3) + outside-window secret read/overwrite guard.
// While a window is open on a tab that shows a key, the opening session may
// only click, run pre-approved hashed scripts, press safe shortcuts, and focus,
// navigate, or close that exact tab, look up tool schemas, and run `robin secret set|abort`.
// Outside a blind window, direct reads and full-file overwrites of protected
// secret files and shell clipboard reads (`pbpaste`) are blocked so clients
// without PostToolUse output redaction (`agy`) cannot leak secrets.

import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { hashText } from '../clipboard.ts';
import { ENV_NAME_SAMPLES, isProjectEnvFile } from '../project-env.ts';
import { ARM_TTL_MS, isExpired, type SecretWindow } from '../window.ts';
import {
  analyzeShell,
  type ShellAnalysis,
  type ShellCommand,
  type ShellWord,
  searchSpecOf,
  UNRESOLVED,
} from './guard-shell.ts';
import type { HookInput } from './io.ts';
import { REDACTED } from './redact-policy.ts';

export type GuardDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string }
  | { decision: 'allow'; recordArm: { tabId: number } };

export interface ProtectedPaths {
  /** Absolute paths of protected secret files (both logical and realpath). */
  exact: Set<string>;
  /** Absolute paths of protected secret directories (e.g. `user-data/config/secrets`). */
  dirs: Set<string>;
  /** True when dynamic lists (`secret-deliveries.json` / `redact-files.txt`) were unreadable. */
  dynamicDegraded?: boolean;
  /**
   * Directories nothing may write into (`secret-scripts/`): every edit tool,
   * append included, and any shell command naming a path inside them. Also
   * list them in `dirs` so reads and overwrites are blocked too.
   */
  locked?: Set<string>;
  /**
   * Locked paths that hold no secret and must stay readable (private-scan's
   * host cache): writes are refused like any locked path, but they are kept
   * out of `exact`/`dirs`, and the OS sandbox gets only a denyWrite for them.
   */
  lockedReadable?: Set<string>;
}

/**
 * A verified OS sandbox install (`verifiedSecretSandbox` in `../install.ts`):
 * Claude's sandboxed Bash can't read the protected paths, so the shell-text
 * checks that only stood in for that (the raw-text backstop, the search-root
 * and symlink-follow refusals) are skipped. Absent means strict.
 */
export interface OsSandbox {
  /** `sandbox.excludedCommands`: these run unsandboxed, so they stay strict. */
  excludedCommands: string[];
}

export interface GuardContext {
  /** `realpathSync` of the tool's target file path, computed by `guard.ts` for symlink defense. */
  resolvedTargetPath?: string;
  /** Dynamic + static protected secret paths loaded by `guard.ts`. */
  protectedPaths?: ProtectedPaths;
  /** Set only for Claude with a verified sandbox install. */
  osSandbox?: OsSandbox;
}

// Two matches, split by direction. ALLOW decisions use the anchored form (the
// real server, optionally plugin-namespaced), so a server merely named
// `…claude-in-chrome__` gets nothing. DENY decisions use the substring, so any
// lookalike is still kept off the window tab.
const CHROME_ALLOW_RE = /^mcp__(?:plugin_[A-Za-z0-9_-]+_)?claude-in-chrome__([a-z_]+)$/;
const DEVTOOLS_ALLOW_RE =
  /^mcp__(?:plugin_(?:[A-Za-z0-9-]+_)+)?chrome-devtools__([a-z0-9]+(?:_[a-z0-9]+)*)$/;
const DEVTOOLS_BARE_TOOLS = new Set([
  'click',
  'close_page',
  'drag',
  'emulate',
  'evaluate_script',
  'fill',
  'fill_form',
  'get_console_message',
  'get_css_styles',
  'get_network_request',
  'handle_dialog',
  'hover',
  'lighthouse_audit',
  'list_console_messages',
  'list_network_requests',
  'list_pages',
  'navigate_page',
  'new_page',
  'performance_analyze_insight',
  'performance_start_trace',
  'performance_stop_trace',
  'press_key',
  'resize_page',
  'screencast_start',
  'screencast_stop',
  'select_page',
  'set_logpoints',
  'take_heapsnapshot',
  'take_screenshot',
  'take_snapshot',
  'type_text',
  'upload_file',
  'wait_for',
]);
const CHROME = 'claude-in-chrome__';
const COMPUTER_USE = 'computer-use__';
const ARM_RE = /^robin secret arm --tab (\d+)\s*$/;
const SET_OR_ABORT_RE = /^robin secret (set|abort)(\s|$)/;
const ABORT_RE = /^robin secret abort(\s|$)/;
const ROBIN_SECRET_SAFE_CMD_RE =
  /^robin\s+secret\s+(?:begin|arm|set|mint|check|abort|list|deliver|deliveries|restart|log|import|install|uninstall)(?:\s|$)/;
const ROBIN_SECRET_EXEC_RE = /\brobin\s+secret\s+exec\s+[\s\S]*?\s--\s+([\s\S]+)/;
// A denylist cannot list every way to print an env var. Behind it, `runExec`
// redacts raw, base64, URL, hex, reversed and upper-case copies (and 12+ char
// runs) of the injected values from
// the child's output (`lib/secrets/exec-redact.ts`): best-effort defence in
// depth, not a guarantee that exec output is secret-free.
const EXEC_ENV_DUMP_RE =
  /\b(?:process\.env|os\.environ|ENV\[|printenv)\b|\b(?:sh|bash|zsh)\s+-[a-z]*c\b|\b(?:export|declare)\s*(?:-p\s*)?(?:$|[|;&])|\bset\s*(?:$|[|;&])/i;
// Another session's abort, in any form (a tripwire like SCREEN_OR_CLIPBOARD_RE).
const ANY_ABORT_RE = /robin\s+secret\s+abort/;
const EDIT_TOOLS = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const READ_TOOLS = new Set([
  'Read',
  'read_file',
  'view_file',
  'Grep',
  'grep_search',
  'NotebookRead',
]);
const OVERWRITE_TOOLS = new Set(['Write', 'write_file', 'write_to_file']);
const AGY_SAFE_KEYS = new Set(['Enter', 'Space', 'Meta+c', 'Control+c', 'Escape']);
const CLAUDE_SAFE_KEYS = new Set(['cmd+c', 'Return', 'space', 'Escape']);
/** A window keeps restricting other sessions this long past its expiry. */
export const RELEASE_GRACE_MS = 10 * 60_000;
export const MARKER_EDIT_REASON = `This edit would write the redaction marker ${REDACTED} into a file; the original value was hidden from you. Leave that line unchanged.`;
export const PROTECTED_READ_REASON =
  'Direct read of a secret file is blocked. Use `robin secret list` or `robin secret check <path>` to inspect key names and fingerprints without exposing values.';
export const PROTECTED_OVERWRITE_REASON =
  'Full-file overwrite of a protected secret file is blocked (it would wipe saved keys). Use `robin secret set` or append-only writes (`Append: true`).';
export const SOURCE_PATH_REASON =
  'evaluate_script with `sourcePath` (or `filePath`) is refused during a secret window: a file can change after the guard hashes it. Pass the script inline as `function`, exactly as `robin secret begin --client agy` printed it.';
export const SCRIPTS_WRITE_REASON =
  'Writing into `secret-scripts/`, `secret-sandbox.json` or `scan-terms/` is blocked: they are the hashed scripts a blind secret window runs, the sandbox ownership record and the privacy scan host list. Only `robin` writes them.';
export const RECURSIVE_SEARCH_REASON =
  'Recursive search over a folder that holds secret files is blocked: it would read them.';
export const SEARCH_ROOT_UNKNOWN_REASON = `${RECURSIVE_SEARCH_REASON} The guard can't tell which folder this search covers (a variable, command substitution, xargs or an unknown cwd); give the path literally.`;
export const SYMLINK_SEARCH_REASON =
  'A search that follows symlinks (grep -R, rg -L/--follow or an rg config file, find -L/-H, fd -L) is blocked while secret files exist: a link could lead into them. Use grep -r, or drop the follow flag.';

/** The recursive-search deny reason, naming the folders to leave out. */
export function recursiveSearchReason(names: string[]): string {
  const list = names
    .slice(0, 3)
    .map((x) => `\`${x}\``)
    .join(', ');
  return `${RECURSIVE_SEARCH_REASON} Search a narrower path that leaves out ${list}; exclusion flags and globs don't count.`;
}

/** The backstop's deny reason: the command text names a protected file or folder. */
export function backstopReason(name: string): string {
  return `This command names a protected secret file or folder (\`${name}\`), so it is blocked whatever it does. Use \`robin secret list\` or \`robin secret check <path>\` to inspect keys without their values.`;
}
export const PS_ENV_REASON =
  '`ps` with `e`, `-E` or `eww` prints process environments, which can hold keys, so it is blocked. Drop the environment flag.';

// `ps` options that take the next word (or the rest of the cluster) as a value.
const PS_DASH_VALUED = 'oOpUuGgtCqsMNJ';
const PS_BSD_VALUED = 'oOpUtk';
const PS_LONG_VALUED = new Set([
  '--format',
  '--sort',
  '--pid',
  '--ppid',
  '--user',
  '--User',
  '--group',
  '--Group',
  '--tty',
  '--sid',
  '--cols',
  '--columns',
  '--lines',
  '--rows',
  '--width',
]);

/**
 * True when a `ps` argv prints environments: a BSD-style cluster with `e`
 * (`ps e`, `ps eww`, `ps auxe`) or a dashed cluster with `E` (`ps -E`,
 * `ps -wwE`). Option values (`-o etime`, `-p $PID`) are skipped. Dashed `-e`
 * is "every process", not environments.
 */
export function psShowsEnv(args: ShellWord[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t === '--') break;
    if (t.startsWith('--')) {
      if (!t.includes('=') && PS_LONG_VALUED.has(t)) i++;
      continue;
    }
    // A computed or globbed word could expand to `eww`: fail closed. (Option
    // values such as `-p $PID` were skipped above.)
    if (t.includes(UNRESOLVED) || args[i].glob) return true;
    const dashed = t.startsWith('-');
    const cluster = dashed ? t.slice(1) : t;
    if (!/^[A-Za-z]+$/.test(cluster)) continue; // a pid or a value
    const valued = dashed ? PS_DASH_VALUED : PS_BSD_VALUED;
    for (let k = 0; k < cluster.length; k++) {
      const c = cluster[k];
      if (dashed ? c === 'E' : c === 'e') return true;
      if (valued.includes(c)) {
        if (k === cluster.length - 1) i++; // the value is the next word
        break; // otherwise the rest of the cluster is the value
      }
    }
  }
  return false;
}

/**
 * A `ps` word in raw shell text (any case, as APFS is case-insensitive): not
 * inside a longer name such as `apps` or `notes.ps`. Mirrors the shell fast
 * path's `[!A-Za-z0-9_.][Pp][Ss][!A-Za-z0-9_.]` pattern in `../install.ts`.
 */
const PS_TOKEN_RE = /(?<![A-Za-z0-9_.])ps(?![A-Za-z0-9_.])/i;
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'eval']);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/**
 * True when the guard can't tell what a command runs: its name is computed
 * (`$(echo ps)`, `"$P"`), a wrapper swallowed it (`env -S '…'`), or a shell
 * or `eval` runs a computed script.
 */
function computedCommand(c: ShellCommand): boolean {
  if (c.name.includes(UNRESOLVED)) return true;
  if (c.name === '') return c.words.some((w) => !ASSIGNMENT_RE.test(w.text));
  return SHELL_NAMES.has(c.name) && c.args.some((a) => a.text.includes(UNRESOLVED));
}

/**
 * True when some command in `sh` is `ps` printing environments, or may be:
 * `ps` (any path, any case, behind any wrapper) with `e`/`E` flags or with
 * arguments the guard can't see (`xargs`, a computed word); or a command the
 * guard can't resolve while the raw text holds a `ps` word. Fails closed.
 */
function psEnvIn(sh: ShellAnalysis, raw: string): boolean {
  const psWord = PS_TOKEN_RE.test(raw);
  return sh.commands.some((c) => {
    if (c.name.toLowerCase() === 'ps') return c.viaXargs || psShowsEnv(c.args);
    return psWord && computedCommand(c);
  });
}

/**
 * True when Claude Code may run this command outside the sandbox: some
 * command in it (wrappers stripped, or an unresolved name) or its first word
 * could match an excluded pattern's command. A pattern whose command is
 * itself a wildcard matches everything.
 */
function mayRunUnsandboxed(cmd: string, sh: ShellAnalysis, excluded: string[]): boolean {
  if (excluded.length === 0) return false;
  const names = sh.commands.map((c) => c.name);
  if (names.some((n) => n.includes(UNRESOLVED))) return true;
  const first = cmd.trim().split(/\s+/)[0] ?? '';
  for (const pattern of excluded) {
    const head = pattern.trim().split(/\s+/)[0] ?? '';
    if (head === '' || /[*?[\]{}]/.test(head)) return true;
    const base = head.slice(head.lastIndexOf('/') + 1);
    if (first === head || names.includes(base) || names.includes(head)) return true;
  }
  return false;
}

export const CLIPBOARD_READ_REASON =
  'Reading the clipboard via shell is blocked to prevent leaking keys into context. Use `robin secret` instead.';
// Superset of the brief's list: also refuses redirects, `$VAR`, subshells and
// process substitution, and a CR that some shells treat as a separator.
const SHELL_META_RE = /[;&|`$()<>\n\r]/;
const BARE_ABORT_RE = /^robin secret abort\s*$/;
// Other sessions' shell commands: a substring tripwire, best effort and NOT a
// security boundary. Quoting (pb""paste), variables or a script file evade it.
const SCREEN_OR_CLIPBOARD_RE = /pbpaste|clipboard|pasteboard|screencapture|osascript/i;
const SHELL_CLIPBOARD_READ_RE = /\bpbpaste\b|osascript\b.*(?:the\s+clipboard|pbpaste)/i;
const SHELL_PRINT_READER_RE =
  /\b(?:cat|head|tail|less|more|grep|egrep|fgrep|rg|sed|awk|bat|strings|base64|xxd|od|hexdump|nl|cut|sort|uniq|rev|tac|dd|jq|tee)\b|\b(?:node|tsx|python3?|ruby|perl)\s+(?:-(?:e|p|c)|--(?:eval|print))\b/i;
const SHELL_PRINTENV_RE =
  /\bprintenv\b|(?:^|[;&|]\s*|--\s+)(?:\/[^\s]*\/)?env(?:\s*(?:$|[|;&>])|\s+-[0u])/i;
const DEGRADED_BASENAME_RE = /^(?:\.env(?:\.|$).*|.*(?:secret|token).*)$/i;

// claude-in-chrome tools that take no tab and return no page content.
const TAB_AGNOSTIC = new Set([
  'tabs_context_mcp',
  'tabs_create_mcp',
  'list_connected_browsers',
  'select_browser',
  'switch_browser',
]);

const ALLOW: GuardDecision = { decision: 'allow' };
const deny = (reason: string): GuardDecision => ({ decision: 'deny', reason });

function numericId(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return undefined;
}

/** The tool input's tabId as a number; a digits-only string ("7") counts as 7. */
export function tabOf(input: Record<string, unknown>): number | undefined {
  return numericId(input.tabId);
}

/** The tool input's pageId as a number; a digits-only string ("7") counts as 7. */
export function pageIdOf(input: Record<string, unknown>): number | undefined {
  return numericId(input.pageId);
}

/** Bare tool name (`computer`) for the genuine claude-in-chrome server only; used to allow. */
export function chromeToolNameForAllow(tool: string): string | undefined {
  return CHROME_ALLOW_RE.exec(tool)?.[1];
}

/**
 * Bare tool name (`close_page`, `click`, …) for `chrome-devtools` MCP calls
 * (`mcp__chrome-devtools__<name>` or `mcp__plugin_<ns>_chrome-devtools__<name>`) and
 * bare eager `chrome-devtools` tool names.
 */
export function devtoolsToolName(tool: string): string | undefined {
  const m = DEVTOOLS_ALLOW_RE.exec(tool);
  if (m) return m[1];
  return DEVTOOLS_BARE_TOOLS.has(tool) ? tool : undefined;
}

/** Bare tool name for anything that looks like claude-in-chrome; used to deny. */
function chromeToolNameForDeny(tool: string): string | undefined {
  const i = tool.indexOf(CHROME);
  return i < 0 ? undefined : tool.slice(i + CHROME.length);
}

/** C0 controls (U+0000–U+001F) or DEL. */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

/**
 * Navigation may only leave for a real web page; closing the tab is the exit.
 * Browsers strip tabs/newlines and leading C0 controls before parsing a URL, so
 * `java\tscript:` is still javascript:. Refuse any control char, then require a
 * parsed http(s) URL (bare hosts, `back`/`forward`, data:, blob:, file:,
 * view-source: all fail).
 */
function isWebUrl(url: unknown): boolean {
  if (typeof url !== 'string' || hasControlChar(url)) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function isShellTool(input: HookInput): boolean {
  return input.tool_name === 'Bash' || input.tool_name === 'run_command';
}

function commandOf(input: HookInput): string | undefined {
  const ti = input.tool_input;
  const c =
    input.tool_name === 'run_command'
      ? ti.CommandLine
      : input.tool_name === 'Bash'
        ? ti.command
        : (ti.command ?? ti.CommandLine);
  return typeof c === 'string' ? c : undefined;
}

function isRobinSecretCommand(cmd: string | undefined, re: RegExp): boolean {
  return cmd !== undefined && re.test(cmd) && !SHELL_META_RE.test(cmd);
}

function armTab(input: HookInput): number | undefined {
  if (!isShellTool(input)) return undefined;
  const m = ARM_RE.exec(commandOf(input) ?? '');
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * True for a shell `robin secret abort` with no arguments and no shell
 * operators: the one call the guard lets through when it can't read the window
 * (abort is what clears an unreadable window).
 */
export function isBareAbortCall(input: HookInput): boolean {
  return isShellTool(input) && isRobinSecretCommand(commandOf(input), BARE_ABORT_RE);
}

/** True when the call is a shell `robin secret arm --tab <n>`. */
export function isArmCall(input: HookInput): boolean {
  return armTab(input) !== undefined;
}

function containsMarker(v: unknown): boolean {
  if (typeof v === 'string') return v.includes(REDACTED);
  if (typeof v !== 'object' || v === null) return false;
  return (Array.isArray(v) ? v : Object.values(v)).some(containsMarker);
}

// Deny by default: a redacted value read back from a config or dotfile and
// written over the real one is the failure this guards against, and config
// formats are too many to list. Only code and doc files, which merely mention
// the marker literal (this module, its tests, design notes), may carry it.
const CODE_DOC_EXTS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'rb',
  'java',
  'kt',
  'swift',
  'c',
  'h',
  'cc',
  'cpp',
  'cs',
  'php',
  'md',
  'mdx',
  'txt',
  'html',
  'css',
  'scss',
]);
const SECRET_NAME_RE = /secret|credential|token/i;

function isCodeOrDocTarget(path: unknown): boolean {
  if (typeof path !== 'string') return false;
  const lower = (path.split(/[\\/]/).pop() ?? '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || !CODE_DOC_EXTS.has(lower.slice(dot + 1))) return false;
  return !lower.startsWith('.env') && !SECRET_NAME_RE.test(lower);
}

/** Extracts the file/directory path argument from a read, grep, or write tool call. */
export function targetPathOf(input: HookInput): string | undefined {
  const ti = input.tool_input;
  const raw =
    input.tool_name === 'NotebookEdit' || input.tool_name === 'NotebookRead'
      ? ti.notebook_path
      : input.tool_name === 'write_file' ||
          input.tool_name === 'edit_file' ||
          input.tool_name === 'read_file'
        ? ti.Path
        : input.tool_name === 'view_file'
          ? ti.AbsolutePath
          : input.tool_name === 'grep_search'
            ? ti.SearchPath
            : input.tool_name === 'Grep'
              ? ti.path
              : input.tool_name === 'write_to_file' ||
                  input.tool_name === 'replace_file_content' ||
                  input.tool_name === 'multi_replace_file_content'
                ? ti.TargetFile
                : ti.file_path;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

/**
 * True for a file-edit tool whose input carries the redaction marker, unless its
 * target (`file_path`, `notebook_path`, or `Path`) is a code or doc file.
 */
export function isMarkerEdit(input: HookInput): boolean {
  if (!EDIT_TOOLS.has(input.tool_name) || !containsMarker(input.tool_input)) return false;
  return !isCodeOrDocTarget(targetPathOf(input));
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

/**
 * `p` made absolute against `cwd` WITHOUT lexical normalisation: `link/../x`
 * must reach `canonicalPath` intact, since the kernel resolves `link` first.
 */
function resolveMaybeRelative(p: string, cwd?: string): string {
  const exp = expandHome(p);
  if (isAbsolute(exp)) return exp;
  return `${cwd ?? process.cwd()}/${exp}`;
}

// APFS (and HFS+) are case-insensitive by default, so `SECRETS/.ENV` opens
// `secrets/.env`. Folding on a case-sensitive darwin volume only over-blocks.
const CASE_FOLD = process.platform === 'darwin';
const fold = (s: string): string => (CASE_FOLD ? s.toLowerCase() : s);
const MAX_SYMLINK_HOPS = 40;

function realpathNative(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/**
 * Kernel-faithful resolution of an absolute path that may not exist: each
 * existing prefix goes through `realpath` (symlinks, then `..` from the real
 * dir); a dangling symlink is followed to its target; from the first missing
 * component on, the rest cannot cross a symlink and resolves lexically.
 */
function resolveWalk(abs: string, hops: number): string {
  const parts = abs.split('/');
  let cur = '/';
  for (let i = 0; i < parts.length; i++) {
    const c = parts[i];
    if (c === '' || c === '.') continue;
    if (c === '..') {
      cur = dirname(cur);
      continue;
    }
    const next = cur === '/' ? `/${c}` : `${cur}/${c}`;
    const real = realpathNative(next);
    if (real !== undefined) {
      cur = real;
      continue;
    }
    const rest = parts.slice(i + 1).join('/');
    if (hops < MAX_SYMLINK_HOPS) {
      try {
        if (lstatSync(next).isSymbolicLink()) {
          const target = readlinkSync(next);
          const base = isAbsolute(target) ? target : `${cur}/${target}`;
          return resolveWalk(rest ? `${base}/${rest}` : base, hops + 1);
        }
      } catch {
        // missing: fall through to the lexical rest
      }
    }
    return resolve(next, rest);
  }
  return cur;
}

/**
 * The form protected-path checks compare: absolute, symlinks / `.` / `..` /
 * doubled and trailing slashes resolved as the kernel would (`realpath` where
 * the path exists, its nearest existing ancestor plus the rest where it does
 * not), and case-folded on darwin. Relative paths resolve against `cwd`.
 */
export function canonicalPath(p: string, cwd?: string): string {
  let abs = resolveMaybeRelative(p, cwd);
  if (!isAbsolute(abs)) abs = `${process.cwd()}/${abs}`;
  return fold(realpathNative(abs) ?? resolveWalk(abs, 0));
}

interface CanonicalSets {
  exact: Set<string>;
  dirs: string[];
  locked: string[];
  /** `dev:ino` of every protected file (exact entries + files anywhere under protected dirs). */
  inodes: Set<string>;
  /** The dir walk hit its cap, so `inodes` is incomplete: multi-link targets fail closed. */
  inodesCapped: boolean;
  /** Basenames that can name a protected file or dir, for paths whose directory is unknown. */
  names: NameSet;
  /** The same for the locked dirs. */
  lockedNames: NameSet;
  /** Case-folded needles for the raw-text backstop. */
  backstop: { files: string[]; dirs: string[]; bak: string[] };
}

interface NameSet {
  /** Case-folded basenames of protected files and dirs. */
  names: Set<string>;
  /** Case-folded basenames whose `<name>.bak-*` backups are protected too. */
  bak: string[];
}

/** Walk caps for the protected-dir inode set (the guard runs on every tool call). */
export const INODE_WALK_MAX_DEPTH = 6;
export const INODE_WALK_MAX_FILES = 2000;

const inodeKey = (st: { dev: number; ino: number }): string => `${st.dev}:${st.ino}`;

/**
 * `dev:ino` of every protected file: the exact entries, plus every regular
 * file under a protected dir (lstat walk: symlinked dirs are not followed),
 * up to INODE_WALK_MAX_DEPTH levels and INODE_WALK_MAX_FILES files.
 */
function protectedInodes(paths: ProtectedPaths): {
  inodes: Set<string>;
  capped: boolean;
  names: Set<string>;
} {
  const inodes = new Set<string>();
  const fileNames = new Set<string>();
  let files = 0;
  let capped = false;
  for (const p of paths.exact) {
    try {
      const st = statSync(p);
      if (st.isFile()) inodes.add(inodeKey(st));
    } catch {
      // absent: nothing to link to
    }
  }
  const walk = (d: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return; // absent or unreadable dir
    }
    for (const name of names) {
      if (capped) return;
      const p = join(d, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isFile()) {
        if (++files > INODE_WALK_MAX_FILES) {
          capped = true;
          return;
        }
        inodes.add(inodeKey(st));
        fileNames.add(fold(name));
      } else if (st.isDirectory()) {
        if (depth >= INODE_WALK_MAX_DEPTH) {
          capped = true;
          return;
        }
        walk(p, depth + 1);
      }
    }
  };
  for (const d of paths.dirs) walk(d, 1);
  return { inodes, capped, names: fileNames };
}

const canonicalCache = new WeakMap<ProtectedPaths, CanonicalSets>();

/** The canonical form of a protected set, built once per `ProtectedPaths` object. */
function canonicalSets(paths: ProtectedPaths): CanonicalSets {
  let c = canonicalCache.get(paths);
  if (!c) {
    c = {
      exact: new Set([...paths.exact].map((p) => canonicalPath(p))),
      dirs: [...paths.dirs].map((p) => canonicalPath(p)),
      locked: [...(paths.locked ?? [])].map((p) => canonicalPath(p)),
      ...(() => {
        const r = protectedInodes(paths);
        const bak = [...paths.exact].map((p) => fold(basename(p)));
        const names = new Set([
          ...r.names,
          ...bak,
          ...[...paths.dirs].map((d) => fold(basename(d))),
        ]);
        const lockedNames = new Set([...(paths.locked ?? [])].map((d) => fold(basename(d))));
        // Dirs are matched by `parent/name` in the raw text, so a source dir that
        // merely shares the name (`system/lib/secrets/`) stays usable.
        const dirNeedles = [...paths.dirs].map((d) =>
          fold(`${basename(dirname(d))}/${basename(d)}`),
        );
        return {
          inodes: r.inodes,
          inodesCapped: r.capped,
          names: { names, bak },
          lockedNames: { names: lockedNames, bak: [] },
          backstop: {
            files: [...new Set([...r.names, ...bak])],
            dirs: [...new Set(dirNeedles)],
            bak: [...new Set(bak)],
          },
        };
      })(),
    };
    canonicalCache.set(paths, c);
  }
  return c;
}

function isUnder(abs: string, dirs: string[]): boolean {
  return dirs.some((d) => abs === d || abs.startsWith(d === '/' ? '/' : `${d}/`));
}

/**
 * Both resolutions of a path, canonicalised: the kernel's (symlinks before
 * `..`) and the logical one (`..` removed textually first, as shell `cd` and
 * most tools do). A check denies when either form is protected.
 */
function pathForms(raw: string): string[] {
  const kernel = canonicalPath(raw);
  const logical = canonicalPath(resolve(raw));
  return kernel === logical ? [kernel] : [kernel, logical];
}

/** True when `raw` (either resolution) is a hard link to a protected file. */
function isHardLinkToProtected(raw: string, sets: CanonicalSets): boolean {
  if (sets.inodes.size === 0 && !sets.inodesCapped) return false;
  for (const p of new Set([raw, resolve(raw)])) {
    try {
      const st = statSync(p);
      // nlink 1 means no other name, so it can't be a second name for a protected file.
      if (!st.isFile() || st.nlink <= 1) continue;
      if (sets.inodesCapped || sets.inodes.has(inodeKey(st))) return true;
    } catch {
      // absent
    }
  }
  return false;
}

function isProtectedPath(raw: string, paths: ProtectedPaths): boolean {
  const sets = canonicalSets(paths);
  for (const abs of pathForms(raw)) {
    if (sets.exact.has(abs)) return true;
    for (const exact of sets.exact) {
      if (abs.startsWith(`${exact}.bak-`)) return true;
    }
    if (isUnder(abs, sets.dirs)) return true;
    if (paths.dynamicDegraded && DEGRADED_BASENAME_RE.test(basename(abs))) return true;
  }
  if (paths.dynamicDegraded && DEGRADED_BASENAME_RE.test(basename(raw))) return true;
  return isHardLinkToProtected(raw, sets);
}

/** True when `needle` occurs in `hay` as a whole path (not as the prefix of a longer name). */
function mentionsPath(hay: string, needle: string): boolean {
  const h = fold(hay);
  const n = fold(needle);
  for (let i = h.indexOf(n); i >= 0; i = h.indexOf(n, i + 1)) {
    const after = h[i + n.length];
    if (after === undefined || !/[\w.-]/.test(after)) return true;
  }
  return false;
}

/** Extracts plausible path tokens from a shell command (including quoted literals inside inline scripts). */
function shellPathTokens(cmd: string): string[] {
  const out: string[] = [];
  const matches = cmd.match(/"[^"]*"|'[^']*'|[^\s;&|<>]+/g) ?? [];
  for (const raw of matches) {
    let t = raw.trim();
    const quoted = (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"));
    if (quoted) {
      t = t.slice(1, -1);
      // Extract nested string literals from inline scripts (e.g. `node -e "fs.readFileSync('.env.local')"`).
      for (const inner of t.matchAll(/'([^'\n]+)'|"([^"\n]+)"/g)) {
        const lit = (inner[1] ?? inner[2] ?? '').trim();
        if (lit) out.push(lit);
      }
    }
    if (!t || t.startsWith('-')) {
      const eq = t.indexOf('=');
      if (eq > 0 && eq < t.length - 1) out.push(t.slice(eq + 1));
      continue;
    }
    out.push(t);
  }
  return out;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * True when a path segment of `text` could be a protected basename. Plain
 * segments must equal one; a glob segment matches as a glob; with `partial`, a
 * segment that is part literal, part unresolved expansion (`${X}.env`) matches
 * with the expansion as a wildcard.
 */
function nameHit(text: string, ns: NameSet, partial: boolean, zsh = true): boolean {
  const globChar = zsh ? GLOB_CHAR_RE : CLASSIC_GLOB_RE;
  const matches = (re: RegExp): boolean => {
    for (const n of ns.names) if (re.test(n)) return true;
    return ns.bak.some((b) => re.test(`${b}.bak-0`));
  };
  for (const seg of text.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') continue;
    if (seg.includes(UNRESOLVED)) {
      if (!partial) continue;
      const lits = seg.split(UNRESOLVED);
      if (lits.every((l) => l === '')) continue;
      let re: RegExp;
      try {
        const src = lits.map((l) => (globChar.test(l) ? globSource(l, zsh) : escapeRe(l)));
        re = new RegExp(`^${src.join('.*')}$`, CASE_FOLD ? 'is' : 's');
      } catch {
        return true;
      }
      if (matches(re)) return true;
    } else if (globChar.test(seg)) {
      if (matches(globRegExp(seg, zsh))) return true;
    } else {
      const f = fold(seg);
      if (ns.names.has(f) || ns.bak.some((b) => f.startsWith(`${b}.bak-`))) return true;
    }
  }
  return false;
}

/**
 * Regex source for a shell / rg / zsh glob. `*` matches dotfiles too, and zsh
 * operators widen to "anything in this segment", so it never under-matches.
 * Throws for a bracket body it can't express (a nested `[`, a leading `]`):
 * `globRegExp` then matches everything.
 */
function globSource(g: string, zsh = true): string {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (!zsh && '(#^~<'.includes(c)) re += escapeRe(c);
    else if (c === '(') {
      // zsh group `(a|b)`.
      let d = 0;
      let j = i;
      const alts: string[] = [];
      let from = i + 1;
      for (; j < g.length; j++) {
        if (g[j] === '(') d++;
        else if (g[j] === ')' && --d === 0) break;
        else if (g[j] === '|' && d === 1) {
          alts.push(g.slice(from, j));
          from = j + 1;
        }
      }
      if (j >= g.length) throw new Error('open group');
      alts.push(g.slice(from, j));
      re += `(?:${alts.map((x) => globSource(x, zsh)).join('|')})`;
      i = j;
    } else if (c === '#' || (c === '^' && (i === 0 || g[i - 1] === '/'))) {
      re += '[^/]*'; // zsh `x#` repeats; a leading `^` negates the segment
    } else if (c === '~') {
      re += '[^/]*'; // zsh `a~b`: a, except b — a superset is fine
      while (i + 1 < g.length && g[i + 1] !== '/') i++;
    } else if (c === '<') {
      const j = g.indexOf('>', i);
      if (j < 0) re += escapeRe(c);
      else {
        re += '[0-9]*'; // zsh `<1-9>`
        i = j;
      }
    } else if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const j = g.indexOf(']', i + 2);
      if (j < 0) {
        re += '\\[';
        continue;
      }
      const body = g.slice(i + 1, j);
      if (body.includes('[') || body.startsWith(']')) throw new Error('bracket');
      re += `[${/^[!^]/.test(body) ? `^${body.slice(1)}` : body.replace(/\\/g, '\\\\')}]`;
      i = j;
    } else if (c === '{') {
      let d = 0;
      let j = i;
      const alts: string[] = [];
      let from = i + 1;
      for (; j < g.length; j++) {
        if (g[j] === '{') d++;
        else if (g[j] === '}' && --d === 0) break;
        else if (g[j] === ',' && d === 1) {
          alts.push(g.slice(from, j));
          from = j + 1;
        }
      }
      if (j >= g.length) {
        re += '\\{';
        continue;
      }
      alts.push(g.slice(from, j));
      re += `(?:${alts.map((x) => globSource(x, zsh)).join('|')})`;
      i = j;
    } else if (c === '\\' && i + 1 < g.length) re += escapeRe(g[++i]);
    else re += escapeRe(c);
  }
  return re;
}

/** An anchored, case-folding (on darwin) regex for a glob; a malformed one matches everything. */
function globRegExp(g: string, zsh = true): RegExp {
  try {
    return new RegExp(`^${globSource(g, zsh)}$`, CASE_FOLD ? 'is' : 's');
  } catch {
    return /^/;
  }
}

// Where a glob's literal prefix ends: shell wildcards plus zsh's `( | # ^ ~ <`.
const GLOB_CHAR_RE = /[*?[{(|#^~<]/;
// Raw command tokens carry shell punctuation, so only the classic wildcards count there.
const CLASSIC_GLOB_RE = /[*?[]/;

/**
 * True when a shell glob (absolute, or relative to one of `cwds`) could expand
 * to a protected file or to a path inside a protected dir.
 */
function globHit(t: string, cwds: string[], exact: Iterable<string>, dirs: string[]): boolean {
  for (const abs of isAbsolute(t) ? [t] : cwds.map((c) => `${c}/${t}`)) {
    const segs = abs.split('/');
    const k = segs.findIndex((s) => GLOB_CHAR_RE.test(s));
    if (k < 0) continue;
    const prefix = canonicalPath(segs.slice(0, k).join('/') || '/');
    const rest = segs.slice(k);
    const under = (p: string): string | undefined =>
      prefix === '/'
        ? p.slice(1)
        : p.startsWith(`${prefix}/`)
          ? p.slice(prefix.length + 1)
          : undefined;
    for (const e of exact) {
      const rel = under(e);
      if (rel !== undefined && globRegExp(rest.join('/')).test(rel)) return true;
    }
    for (const d of dirs) {
      const rel = under(d);
      if (rel === undefined) continue;
      for (let n = 1; n <= rest.length; n++) {
        if (globRegExp(rest.slice(0, n).join('/')).test(rel)) return true;
      }
    }
  }
  return false;
}

/**
 * True when an absolute word with an unresolved part (`/p/sec$X`) could be a
 * protected file or dir: the unresolved parts match anything.
 */
function unresolvedHit(t: string, targets: { exact: Iterable<string>; dirs: string[] }): boolean {
  const cut = t.lastIndexOf('/', t.indexOf(UNRESOLVED));
  const prefix = canonicalPath(t.slice(0, cut) || '/');
  const rest = t
    .slice(cut + 1)
    .split(UNRESOLVED)
    .map(escapeRe)
    .join('.*');
  const re = new RegExp(
    `^${escapeRe(prefix === '/' ? '' : prefix)}/${rest}$`,
    CASE_FOLD ? 'is' : 's',
  );
  for (const e of targets.exact) if (re.test(e)) return true;
  return targets.dirs.some((d) => re.test(d));
}

/**
 * True when one expanded shell word could name a protected path: directly,
 * through a glob, or (when its directory is unknown) by a protected basename.
 */
function shellWordHits(
  w: ShellWord,
  c: ShellCommand,
  cwds: string[],
  ns: NameSet,
  hitPath: (p: string) => boolean,
  globTargets: { exact: Iterable<string>; dirs: string[] },
): boolean {
  let t = w.text;
  if (t.startsWith('-')) {
    const eq = t.indexOf('=');
    if (eq < 0) return false;
    t = t.slice(eq + 1);
  }
  if (t === '') return false;
  if (!w.resolved) {
    // The literal parts are matched against protected names: all of them when the
    // cwd is unknown, else from the first unresolved segment on (the literal
    // prefix before it is a known path, checked as one below).
    const from = c.unknownCwd ? 0 : t.lastIndexOf('/', t.indexOf(UNRESOLVED)) + 1;
    if (nameHit(t.slice(from), ns, true)) return true;
    if (t.startsWith(UNRESOLVED)) return false;
    if (isAbsolute(t) && unresolvedHit(t, globTargets)) return true;
    t = t.replaceAll(UNRESOLVED, '\u0001');
  } else if (c.unknownCwd && !isAbsolute(t) && nameHit(t, ns, false)) return true;
  if (w.glob && globHit(t, cwds, globTargets.exact, globTargets.dirs)) return true;
  if (isAbsolute(t)) return hitPath(t);
  return cwds.some((d) => hitPath(`${d}/${t}`));
}

interface SearchItem {
  /** Real path (`realpath`, true case). */
  real: string;
  isDir: boolean;
}

interface SearchSets {
  /** Existing protected dirs, and existing protected files outside them. */
  items: SearchItem[];
}

const searchCache = new WeakMap<ProtectedPaths, SearchSets>();

function statKind(p: string): 'file' | 'dir' | undefined {
  try {
    const st = statSync(p);
    return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : undefined;
  } catch {
    return undefined;
  }
}

/** What a search must stay out of; built only when a search is checked. */
function searchSets(paths: ProtectedPaths): SearchSets {
  const cached = searchCache.get(paths);
  if (cached) return cached;
  const realDirs = new Set<string>();
  for (const d of paths.dirs) {
    const r = realpathNative(d);
    if (r && statKind(r) === 'dir') realDirs.add(r);
  }
  const inDir = (p: string): boolean => {
    const f = fold(p);
    for (const d of realDirs) if (f !== fold(d) && f.startsWith(`${fold(d)}/`)) return true;
    return false;
  };
  const realFiles = new Set<string>();
  for (const e of paths.exact) {
    const r = realpathNative(e);
    if (!r || statKind(r) !== 'file') continue;
    realFiles.add(r);
    // `<file>.bak-*` backups next to it are protected too.
    try {
      const base = fold(`${basename(r)}.bak-`);
      for (const n of readdirSync(dirname(r))) {
        if (fold(n).startsWith(base)) realFiles.add(join(dirname(r), n));
      }
    } catch {
      // unreadable parent: nothing more to add
    }
  }
  const sets: SearchSets = {
    items: [
      ...[...realDirs].filter((d) => !inDir(d)).map((real) => ({ real, isDir: true })),
      ...[...realFiles].filter((f) => !inDir(f)).map((real) => ({ real, isDir: false })),
    ],
  };
  searchCache.set(paths, sets);
  return sets;
}

/**
 * When a search of `root` would reach an existing protected file or dir: the
 * first path components that lead there. Null when it stays clear. No option
 * earns credit (exclusions, include globs, types): the root decides. The
 * caller checks `root` itself with `isProtectedPath`.
 */
function searchLeak(root: string, paths: ProtectedPaths): string[] | null {
  const sets = searchSets(paths);
  const names = new Set<string>();
  for (const form of new Set([root, resolve(root)])) {
    const rootReal = realpathNative(form);
    if (!rootReal) continue; // a missing root reads nothing
    const rf = fold(rootReal);
    for (const item of sets.items) {
      const f = fold(item.real);
      if (rf !== '/' && !f.startsWith(`${rf}/`)) continue;
      names.add(item.real.slice(rf === '/' ? 1 : rootReal.length + 1).split('/')[0]);
    }
  }
  return names.size > 0 ? [...names] : null;
}

/** The deny reason for a search of `root` (absolute), or null when it is clear. */
function searchRootReason(root: string, paths: ProtectedPaths): string | null {
  if (isProtectedPath(root, paths)) return PROTECTED_READ_REASON;
  const leak = searchLeak(root, paths);
  return leak ? recursiveSearchReason(leak) : null;
}

const MAX_BRACE_EXPANSIONS = 256;

/**
 * `{a,b}` alternatives expanded (nested too), as bash and the Glob tool do.
 * Null past MAX_BRACE_EXPANSIONS.
 */
function expandBraces(
  p: string,
  out: string[] = [],
  budget = { n: MAX_BRACE_EXPANSIONS },
): string[] | null {
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '\\') {
      i++;
      continue;
    }
    if (p[i] !== '{') continue;
    let d = 0;
    let j = i;
    const cuts = [i];
    for (; j < p.length; j++) {
      if (p[j] === '\\') j++;
      else if (p[j] === '{') d++;
      else if (p[j] === '}' && --d === 0) break;
      else if (p[j] === ',' && d === 1) cuts.push(j);
    }
    if (j >= p.length || cuts.length === 1) continue; // not an alternation: literal
    cuts.push(j);
    for (let k = 0; k + 1 < cuts.length; k++) {
      const alt = `${p.slice(0, i)}${p.slice(cuts[k] + 1, cuts[k + 1])}${p.slice(j + 1)}`;
      if (expandBraces(alt, out, budget) === null) return null;
    }
    return out;
  }
  if (--budget.n < 0) return null;
  out.push(p);
  return out;
}

/**
 * The folders a Glob pattern searches: braces expanded, then `base` plus each
 * expansion's literal leading segments (`system/**` searches `system`). A `..`
 * anywhere after the first wildcard could climb anywhere, so that searches `/`.
 */
function globRoots(pattern: string, base: string): string[] {
  const first = pattern.search(GLOB_CHAR_RE);
  if (first >= 0 && pattern.slice(first).includes('..')) return ['/'];
  const expanded = expandBraces(pattern);
  if (expanded === null) return ['/'];
  return expanded.map((p) => {
    const abs = isAbsolute(p);
    const body = abs ? p.slice(1) : p;
    const g = body.search(GLOB_CHAR_RE);
    if (g >= 0 && body.slice(g).includes('..')) return '/';
    const segs = (g < 0 ? body : body.slice(0, g)).split('/');
    // The segment holding the first wildcard (or the last, the file name) is not a folder.
    const prefix = segs.slice(0, -1).join('/');
    if (abs) return `/${prefix}`;
    return prefix ? `${base}/${prefix}` : base;
  });
}

const DOT: ShellWord = { text: '.', resolved: true, glob: false };

/** A deny reason when a shell command searches a folder that is or holds protected paths. */
function shellSearchReason(sh: ShellAnalysis, raw: string, paths: ProtectedPaths): string | null {
  for (const c of sh.commands) {
    const spec = searchSpecOf(c, raw);
    if (!spec) continue;
    if (spec.follows && searchSets(paths).items.length > 0) return SYMLINK_SEARCH_REASON;
    if (spec.rootsUnknown) return SEARCH_ROOT_UNKNOWN_REASON;
    const roots: ShellWord[] = [...spec.roots];
    if (spec.plusCwd || (roots.length === 0 && !spec.readsStdin)) roots.push(DOT);
    for (const r of roots) {
      if (!r.resolved) return SEARCH_ROOT_UNKNOWN_REASON;
      let t = r.text;
      if (r.glob) {
        // The literal folder before the first wildcard covers everything it can expand to.
        const segs = t.split('/');
        const k = segs.findIndex((x) => GLOB_CHAR_RE.test(x));
        t = segs.slice(0, k).join('/') || (isAbsolute(t) ? '/' : '.');
      }
      let cands: string[];
      if (isAbsolute(t)) cands = [t];
      else if (c.unknownCwd) {
        // Any folder could be the cwd, so any protected path could be under it.
        if (searchSets(paths).items.length > 0) return SEARCH_ROOT_UNKNOWN_REASON;
        continue;
      } else cands = c.cwds.map((d) => `${d}/${t}`);
      for (const p of cands) {
        const reason = searchRootReason(p, paths);
        if (reason) return reason;
      }
    }
  }
  return null;
}

/** sed's file-writing forms (`w`, `W`, `s///w`): any such letter keeps a script a normal word. */
const SED_WRITES_RE = /w/i;
/** Also sed's file-reading and command forms (`r`, `R`, `e`). */
const SED_FILE_RE = /[wre]/i;

/**
 * The sed script words that name no file: the `-e`/`--expression`
 * values, or the first operand when no script option is given. sed touches
 * files only through `w`/`W` (and `s///w`), `r`/`R` and `e`, so a script with
 * none of the `active` letters is text (`s#$HOME#~#`, whose `#` and `~` the zsh glob
 * matcher would read as wildcards over the locked names). Any script that
 * does hold a `w`, and a `-f` script file, stays a normal word.
 */
function inertSedScripts(c: ShellCommand, active: RegExp): Set<ShellWord> {
  const out = new Set<ShellWord>();
  if (c.name !== 'sed' && c.name !== 'gsed') return out;
  // Each script's text plus the exact word it came from: only that word is
  // skipped, never another word that merely has the same text (a file operand).
  const scripts: { src: ShellWord; text: string }[] = [];
  const script = (src: ShellWord, text = src.text) => scripts.push({ src, text });
  let given = false;
  let endOpts = false;
  const ops: ShellWord[] = [];
  for (let i = 0; i < c.args.length; i++) {
    const t = c.args[i].text;
    if (endOpts || !t.startsWith('-') || t === '-') {
      ops.push(c.args[i]);
    } else if (t === '--') {
      endOpts = true;
    } else if (t === '--expression') {
      given = true;
      if (c.args[i + 1]) script(c.args[++i]);
    } else if (t.startsWith('--expression=')) {
      given = true;
      script(c.args[i], t.slice('--expression='.length));
    } else if (t.startsWith('--')) {
      if (t === '--file' || t.startsWith('--file=')) given = true;
    } else if (/^-[a-zA-Z]*[ef]/.test(t)) {
      // `-e script`, `-ne script`, `-escript`; `-f file` names a script file (a normal word).
      given = true;
      const k = t.search(/[ef]/);
      const rest = t.slice(k + 1);
      if (t[k] === 'e') {
        if (rest !== '') script(c.args[i], rest);
        else if (c.args[i + 1]) script(c.args[++i]);
      } else if (rest === '') i++;
    }
  }
  if (!given && ops[0]) script(ops[0]);
  for (const s of scripts) {
    if (active.test(s.text)) continue;
    // Identity, not text equality. An `-escript` word carries an option prefix, so
    // skipping it is safe: it was never a path.
    out.add(s.src);
  }
  return out;
}

/**
 * Commands that list or read and have no option that writes a file or runs
 * another command. The write tripwire below skips them.
 */
const NON_WRITING_COMMANDS = new Set([
  'ls',
  'stat',
  'wc',
  'du',
  'head',
  'tail',
  'cat',
  'grep',
  'egrep',
  'fgrep',
  'readlink',
  'realpath',
  'basename',
  'dirname',
  'echo',
  'test',
  '[',
  'true',
  'shasum',
  'cksum',
  'cmp',
]);

/** Redirect targets that write no file: the null device, the terminal, an fd dup. */
const HARMLESS_REDIRECT_RE = /^(?:\/dev\/(?:null|stdout|stderr|tty)|\d+-?|-)$/;

/**
 * A command that can't write a file: a non-writing tool named directly (no
 * wrapper, path or leading assignment, so `env -S '…' ls` doesn't pass) whose
 * every output redirect goes nowhere.
 */
function cannotWrite(c: ShellCommand): boolean {
  const head = c.words[0];
  if (!head?.resolved || head.glob || head.input || head.output) return false;
  if (head.text !== c.name || !NON_WRITING_COMMANDS.has(c.name)) return false;
  return c.words.every((w) => !w.output || (w.resolved && HARMLESS_REDIRECT_RE.test(w.text)));
}

/**
 * A write into a locked dir (`secret-scripts/`): any edit tool, or a shell
 * command naming a path inside it. The shell half is a best-effort tripwire
 * (a variable or script file evades it); the 0400 files and the guard's own
 * mode/inode checks on the hashed script are the backstop. Commands that can't
 * write (`ls`, `stat`, `cat` without `>`) are not writes and pass this check;
 * the read checks still see them.
 */
function lockedWrite(
  input: HookInput,
  paths: ProtectedPaths,
  resolvedTargetPath?: string,
): string | null {
  const locked = canonicalSets(paths).locked;
  if (locked.length === 0) return null;
  if (EDIT_TOOLS.has(input.tool_name)) {
    const raw = targetPathOf(input);
    const candidates = [
      ...(raw ? [resolveMaybeRelative(raw, input.cwd)] : []),
      ...(resolvedTargetPath ? [resolvedTargetPath] : []),
    ];
    return candidates.some((c) => pathForms(c).some((f) => isUnder(f, locked)))
      ? SCRIPTS_WRITE_REASON
      : null;
  }
  if (!isShellTool(input)) return null;
  const cmd = commandOf(input);
  if (!cmd || isRobinSecretCommand(cmd.trim(), ROBIN_SECRET_SAFE_CMD_RE)) return null;
  if ([...(paths.locked ?? []), ...locked].some((d) => mentionsPath(cmd, d))) {
    return SCRIPTS_WRITE_REASON;
  }
  const sh = analyzeShell(cmd, input.cwd ?? process.cwd());
  const cwds = sh.allCwds;
  const sets = canonicalSets(paths);
  const inLocked = (p: string): boolean => pathForms(p).some((f) => isUnder(f, locked));
  for (const tok of shellPathTokens(cmd)) {
    const exp = expandHome(tok);
    const bases = isAbsolute(exp) ? [exp] : cwds.map((c) => `${c}/${exp}`);
    if (bases.some(inLocked)) return SCRIPTS_WRITE_REASON;
    if (sh.unknownCwd && !isAbsolute(exp) && nameHit(exp, sets.lockedNames, false, false)) {
      return SCRIPTS_WRITE_REASON;
    }
  }
  // The raw-text checks above stay first: the lexer doesn't follow every
  // substitution (zsh `=(…)`, `$((…))`), so a writer it misses is still caught
  // by a literal path. Only the parsed, per-word check skips commands that can't
  // write; an unknown cwd also marks an untrusted parse, and then every command counts.
  const writers = sh.unknownCwd ? sh.commands : sh.commands.filter((c) => !cannotWrite(c));
  for (const c of writers) {
    const inert = inertSedScripts(c, SED_WRITES_RE);
    for (const w of c.words) {
      if (inert.has(w)) continue;
      if (shellWordHits(w, c, cwds, sets.lockedNames, inLocked, { exact: [], dirs: locked })) {
        return SCRIPTS_WRITE_REASON;
      }
    }
  }
  return null;
}

const ANSI_C_ESCAPES: Record<string, string> = {
  n: '\n',
  t: '\t',
  r: '\r',
  a: '\u0007',
  b: '\b',
  e: '\u001b',
  E: '\u001b',
  f: '\f',
  v: '\v',
};

/** The text a `$'…'` body stands for. */
function decodeAnsiC(body: string): string {
  return body.replace(
    /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c[\s\S]|[\s\S])/g,
    (_m, e: string) => {
      try {
        if (/^[xuU]/.test(e)) return String.fromCodePoint(Number.parseInt(e.slice(1), 16));
        if (/^[0-7]/.test(e)) return String.fromCharCode(Number.parseInt(e, 8) & 0xff);
        if (e[0] === 'c' && e.length === 2) return String.fromCharCode(e.charCodeAt(1) & 0x1f);
      } catch {
        return '';
      }
      return ANSI_C_ESCAPES[e] ?? e;
    },
  );
}

/**
 * The command as its words would spell names: `$'…'` decoded, line
 * continuations joined, quotes and backslashes dropped, case-folded on darwin.
 */
function normalisedCommand(cmd: string): string {
  const s = cmd
    .replace(/\$'((?:[^'\\]|\\[\s\S])*)'/g, (_m, b: string) => decodeAnsiC(b))
    .replace(/\\\r?\n/g, '')
    .replace(/[\\'"]/g, '');
  return fold(s);
}

// What may sit either side of a name for it to count as a whole path segment.
const SEGMENT_EDGE_RE = /[\s/=;&|<>()`{},:$]/;

function hasSegment(hay: string, needle: string, openEnd: boolean): boolean {
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const before = hay[i - 1];
    const after = hay[i + needle.length];
    if (before !== undefined && !SEGMENT_EDGE_RE.test(before)) continue;
    if (openEnd || after === undefined || SEGMENT_EDGE_RE.test(after)) return true;
  }
  return false;
}

/**
 * The raw-text backstop: a protected file's basename, `<file>.bak-`, or a
 * protected dir's `parent/name`, anywhere in the command as a path segment.
 * Deliberately blind to what the command does: it catches whatever the parse
 * misses (eval, interpreters, here-docs, escapes) at the price of refusing
 * harmless commands that merely name one.
 */
function backstopHit(cmd: string, sets: CanonicalSets): string | undefined {
  const text = normalisedCommand(cmd);
  for (const n of [...sets.backstop.files, ...sets.backstop.dirs]) {
    if (hasSegment(text, n, false)) return n;
  }
  for (const b of sets.backstop.bak) if (hasSegment(text, `${b}.bak-`, true)) return `${b}.bak-*`;
  return undefined;
}

/**
 * Outside-window protection: blocks reading or destructively overwriting
 * protected secret files, reading the clipboard via shell, and reading project
 * env files into context (`projectEnvAccess`). Returns a deny reason or null
 * when allowed.
 */
export function isProtectedAccess(
  input: HookInput,
  paths: ProtectedPaths,
  resolvedTargetPath?: string,
  osSandbox?: OsSandbox,
): string | null {
  return (
    secretFileAccess(input, paths, resolvedTargetPath, osSandbox) ??
    projectEnvAccess(input, resolvedTargetPath)
  );
}

/** Robin's own secret files, the clipboard and `ps` environments. */
function secretFileAccess(
  input: HookInput,
  paths: ProtectedPaths,
  resolvedTargetPath?: string,
  osSandbox?: OsSandbox,
): string | null {
  const locked = lockedWrite(input, paths, resolvedTargetPath);
  if (locked) return locked;
  if (READ_TOOLS.has(input.tool_name)) {
    const raw = targetPathOf(input);
    const candidates: string[] = [];
    if (raw) candidates.push(resolveMaybeRelative(raw, input.cwd));
    else if ((input.tool_name === 'Grep' || input.tool_name === 'grep_search') && input.cwd) {
      candidates.push(input.cwd);
    }
    if (resolvedTargetPath) candidates.push(resolvedTargetPath);
    if (candidates.some((c) => isProtectedPath(c, paths))) {
      return PROTECTED_READ_REASON;
    }
    if (input.tool_name === 'Grep' || input.tool_name === 'grep_search') {
      // Fail closed: the root decides, whatever `glob` or `type` the call carries.
      for (const c of candidates) {
        const leak = searchLeak(c, paths);
        if (leak) return recursiveSearchReason(leak);
      }
    }
    return null;
  }

  if (input.tool_name === 'Glob') {
    const ti = input.tool_input;
    const base = resolveMaybeRelative(
      typeof ti.path === 'string' && ti.path !== '' ? ti.path : (input.cwd ?? process.cwd()),
      input.cwd,
    );
    for (const root of globRoots(typeof ti.pattern === 'string' ? ti.pattern : '', base)) {
      const reason = searchRootReason(root, paths);
      if (reason) return reason;
    }
    return null;
  }

  if (OVERWRITE_TOOLS.has(input.tool_name)) {
    if (input.tool_name === 'write_file' && input.tool_input.Append === true) return null;
    const raw = targetPathOf(input);
    const candidates: string[] = [];
    if (raw) candidates.push(resolveMaybeRelative(raw, input.cwd));
    if (resolvedTargetPath) candidates.push(resolvedTargetPath);
    if (candidates.some((c) => isProtectedPath(c, paths))) {
      return PROTECTED_OVERWRITE_REASON;
    }
    return null;
  }

  if (isShellTool(input)) {
    const cmd = commandOf(input);
    if (!cmd) return null;
    const trimmed = cmd.trim();
    if (isRobinSecretCommand(trimmed, ROBIN_SECRET_SAFE_CMD_RE)) return null;
    if (SHELL_CLIPBOARD_READ_RE.test(cmd)) return CLIPBOARD_READ_REASON;
    if (SHELL_PRINTENV_RE.test(cmd)) return PROTECTED_READ_REASON;
    const cwd = input.cwd ?? process.cwd();
    const execMatch = ROBIN_SECRET_EXEC_RE.exec(trimmed);
    if (execMatch && EXEC_ENV_DUMP_RE.test(execMatch[1])) return PROTECTED_READ_REASON;
    if (execMatch && psEnvIn(analyzeShell(execMatch[1], cwd), execMatch[1])) return PS_ENV_REASON;
    const sh = analyzeShell(cmd, cwd);
    if (psEnvIn(sh, cmd)) return PS_ENV_REASON;
    // With a verified OS sandbox (Claude only), a sandboxed command can't read
    // the protected paths, so the text checks that stood in for that go. A
    // command that may run unsandboxed (`robin *`) keeps them.
    const relaxed =
      osSandbox !== undefined &&
      input.client !== 'agy' &&
      !mayRunUnsandboxed(cmd, sh, osSandbox.excludedCommands);
    if (!relaxed) {
      const named = backstopHit(cmd, canonicalSets(paths));
      if (named) return backstopReason(named);
      const search = shellSearchReason(sh, cmd, paths);
      if (search) return search;
    }
    if (SHELL_PRINT_READER_RE.test(cmd) || sh.commands.some((c) => c.chdir)) {
      const cwds = sh.allCwds;
      const sets = canonicalSets(paths);
      for (const tok of shellPathTokens(cmd)) {
        const expanded = expandHome(tok);
        if (isAbsolute(expanded)) {
          if (isProtectedPath(expanded, paths)) return PROTECTED_READ_REASON;
        } else {
          for (const c of cwds) {
            if (isProtectedPath(`${c}/${expanded}`, paths)) return PROTECTED_READ_REASON;
          }
          if (sh.unknownCwd && nameHit(expanded, sets.names, false, false)) {
            return PROTECTED_READ_REASON;
          }
        }
      }
      const isProt = (p: string): boolean => isProtectedPath(p, paths);
      const targets = { exact: sets.exact, dirs: sets.dirs };
      for (const c of sh.commands) {
        const inert = inertSedScripts(c, SED_FILE_RE);
        for (const w of c.words) {
          if (inert.has(w)) continue;
          if (shellWordHits(w, c, cwds, sets.names, isProt, targets)) return PROTECTED_READ_REASON;
        }
      }
      // Catch substring references to protected absolute paths inside inline scripts (e.g. `node -e "...vault.env..."`)
      for (const exact of paths.exact) {
        if (mentionsPath(cmd, exact)) return PROTECTED_READ_REASON;
        if (
          fold(cmd).includes(fold(basename(exact))) &&
          /(?:vault\.env|daemon\.env|config\/secrets\/\.env)/i.test(cmd)
        ) {
          return PROTECTED_READ_REASON;
        }
      }
      for (const d of paths.dirs) {
        if (mentionsPath(cmd, d)) return PROTECTED_READ_REASON;
      }
    }
  }
  return null;
}

// ── Project env files (`.env`, `.env.local`, …) ───────────────────────────
//
// Accidental-leak protection, not a boundary (see `../project-env.ts`). In
// every mode (strict, a verified sandbox, agy): file tools and Grep/Glob aimed
// at one, and shell commands that read one by a resolved path argument, are
// refused. Dev tools that load one themselves (`next dev`, prisma, dotenv)
// are not, and naming one (`ls`, `test -f`, `.gitignore` edits) is fine.

/** Deny reason for reading (or editing) a project env file. */
export function envReadReason(path: string): string {
  return `Project env files stay out of context: run \`robin secret check ${path}\` for key names and fingerprints, or \`robin secret set <NAME> --to ${path}\` to add a key.`;
}

/** Deny reason for overwriting an existing project env file. */
export function envOverwriteReason(path: string): string {
  return `Overwriting an existing project env file would wipe its keys: run \`robin secret set <NAME> --to ${path}\` to add one.`;
}

/** File tools that read or rewrite part of a file (all refused on an env file). */
const ENV_READ_EDIT_TOOLS = new Set([
  'Read',
  'read_file',
  'view_file',
  'NotebookRead',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

/** True when a file tool's target is an env file by name, or a link to one. */
function envToolTarget(raw: string | undefined, cwd?: string, resolved?: string): boolean {
  if (raw === undefined) return false;
  if (isProjectEnvFile(raw)) return true;
  const real = realpathNative(resolveMaybeRelative(raw, cwd));
  return [real, resolved].some((p) => p !== undefined && isProjectEnvFile(p));
}

function pathExists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when one glob segment (a file name) could name an env file. A shell
 * glob only reaches a dotfile when the pattern itself starts with a dot, so
 * callers skip the rest. `literalEnv` (the Grep/Glob tools) also requires the
 * letters `env` in the pattern, so `*` or `*.ts` is a folder search, not a
 * request for env files.
 */
function envGlobSegment(seg: string, literalEnv: boolean): boolean {
  if (!GLOB_CHAR_RE.test(seg)) return isProjectEnvFile(seg);
  if (literalEnv && !fold(seg).includes('env')) return false;
  const re = globRegExp(seg);
  const prefix = seg.slice(0, seg.search(GLOB_CHAR_RE));
  return [...ENV_NAME_SAMPLES, `${prefix}x`].some((n) => isProjectEnvFile(n) && re.test(n));
}

/** True when a Grep `glob` or a Glob `pattern` explicitly names an env file. */
function globNamesEnv(pattern: string): boolean {
  for (const alt of expandBraces(pattern) ?? [pattern]) {
    const seg = alt.slice(alt.lastIndexOf('/') + 1);
    if (seg !== '' && envGlobSegment(seg, true)) return true;
  }
  return false;
}

/**
 * Lists `bases` for a name matching `re` that is an env file: true on a
 * match, false when every folder was listed (or is missing) without one,
 * undefined when some folder couldn't be listed.
 */
function listedEnvMatch(bases: string[], re: RegExp): boolean | undefined {
  let complete = true;
  for (const b of bases) {
    let names: string[];
    try {
      names = readdirSync(b);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') complete = false;
      continue;
    }
    if (names.some((n) => re.test(n) && isProjectEnvFile(n))) return true;
  }
  return complete ? false : undefined;
}

/** Cap on folders a glob's directory part may expand to before the guard gives up listing. */
const ENV_GLOB_MAX_DIRS = 2000;

/**
 * The folders `segs` (a glob's directory part) expand to from `starts`, as
 * the shell would (a wildcard skips dotfiles unless the segment starts with a
 * dot). Undefined when the guard can't tell: `**`, an unreadable folder, or
 * past ENV_GLOB_MAX_DIRS.
 */
function expandGlobDirs(starts: string[], segs: string[]): string[] | undefined {
  let cur = starts;
  for (const s of segs) {
    if (s === '' || s === '.') continue;
    if (!GLOB_CHAR_RE.test(s)) {
      cur = cur.map((d) => (d === '/' ? `/${s}` : `${d}/${s}`));
      continue;
    }
    if (s.includes('**')) return undefined;
    const re = globRegExp(s);
    const next: string[] = [];
    for (const d of cur) {
      let names: string[];
      try {
        names = readdirSync(d);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        return undefined;
      }
      for (const n of names) {
        if (n.startsWith('.') && !s.startsWith('.')) continue;
        if (!re.test(n)) continue;
        next.push(d === '/' ? `/${n}` : `${d}/${n}`);
        if (next.length > ENV_GLOB_MAX_DIRS) return undefined;
      }
    }
    cur = next;
  }
  return cur;
}

/** The env file a glob word could expand to (as written), else undefined. */
function envGlobHit(t: string, c: ShellCommand): string | undefined {
  for (const alt of expandBraces(t) ?? [t]) {
    const segs = alt.split('/');
    const seg = segs[segs.length - 1];
    if (!GLOB_CHAR_RE.test(seg)) {
      if (isProjectEnvFile(seg)) return alt;
      continue;
    }
    // A wildcard reaches a dotfile only when the pattern itself starts with a dot.
    if (!seg.startsWith('.')) continue;
    let bases: string[] | undefined;
    if (isAbsolute(alt)) bases = expandGlobDirs(['/'], segs.slice(1, -1));
    else if (!c.unknownCwd) bases = expandGlobDirs(c.cwds, segs.slice(0, -1));
    if (bases !== undefined) {
      const listed = listedEnvMatch(bases, globRegExp(seg));
      if (listed === true) return alt;
      if (listed === false) continue;
    }
    // The folder can't be listed: judge the pattern by the names it could match.
    if (envGlobSegment(seg, false)) return alt;
  }
  return undefined;
}

/** The env file a shell word reads (as written), else undefined. */
function envWordHit(w: ShellWord, c: ShellCommand): string | undefined {
  const t = w.text;
  if (t === '') return undefined;
  if (!w.resolved) {
    const shown = t.replaceAll(UNRESOLVED, '…');
    const seg = t.slice(t.lastIndexOf('/') + 1);
    if (!seg.includes(UNRESOLVED)) return isProjectEnvFile(seg) ? shown : undefined;
    // `${X}.env`: the unknown parts match anything; a bare `$F` names nothing.
    const lits = seg.split(UNRESOLVED);
    if (lits.every((l) => l === '')) return undefined;
    const re = new RegExp(`^${lits.map(escapeRe).join('.*')}$`, CASE_FOLD ? 'is' : 's');
    return ENV_NAME_SAMPLES.some((n) => re.test(n)) ? shown : undefined;
  }
  if (w.glob) return envGlobHit(t, c);
  if (isProjectEnvFile(t)) return t;
  // A link to an env file reads it too.
  for (const p of isAbsolute(t) ? [t] : c.cwds.map((d) => `${d}/${t}`)) {
    const real = realpathNative(p);
    if (real !== undefined && isProjectEnvFile(real)) return t;
  }
  return undefined;
}

/** `table[key]` for an own key only (a command named `constructor` finds nothing). */
function own(table: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** Commands that print or transform every file operand they get. */
const ENV_FILE_READERS = new Set([
  'cat',
  'less',
  'more',
  'head',
  'tail',
  'bat',
  'batcat',
  'cut',
  'sort',
  'uniq',
  'strings',
  'xxd',
  'od',
  'hexdump',
  'base64',
  'diff',
  'cmp',
  'nl',
  'tac',
  'rev',
  'paste',
  'column',
  'fold',
  'view',
]);

/**
 * Commands whose first operand is a pattern or script unless an option gave
 * one; the letters are those options (`grep -e`, `sed -f`).
 */
const ENV_SCRIPT_OPTS: Record<string, string> = {
  grep: 'ef',
  egrep: 'ef',
  fgrep: 'ef',
  ggrep: 'ef',
  rg: 'ef',
  ag: '',
  sed: 'ef',
  gsed: 'ef',
  awk: 'f',
  gawk: 'ef',
  mawk: 'f',
  nawk: 'f',
  jq: 'f',
};

/** Short options that take a value (the next word, or the rest of the cluster). */
const ENV_VALUED_OPTS: Record<string, string> = {
  grep: 'ABCDdm',
  egrep: 'ABCDdm',
  fgrep: 'ABCDdm',
  ggrep: 'ABCDdm',
  rg: 'ABCEMTgjmrt',
  ag: 'ABCGgm',
  head: 'nc',
  tail: 'nc',
  cut: 'bcdf',
  sort: 'koStT',
  awk: 'vF',
  gawk: 'vF',
  mawk: 'vF',
  nawk: 'vF',
  base64: 'bo',
  od: 'AjNt',
  hexdump: 'enosf',
  xxd: 'cglos',
  diff: 'CDFILSUWx',
};

/** Short options whose value is itself a file the command reads. */
const ENV_FILE_OPTS: Record<string, string> = {
  grep: 'f',
  egrep: 'f',
  fgrep: 'f',
  ggrep: 'f',
  rg: 'f',
  sed: 'f',
  gsed: 'f',
  awk: 'f',
  gawk: 'f',
  mawk: 'f',
  nawk: 'f',
  jq: 'f',
  base64: 'i',
};

/** The operands of a reader that are files it reads (option values included). */
function readerFiles(name: string, args: ShellWord[]): ShellWord[] {
  const files: ShellWord[] = [];
  const ops: ShellWord[] = [];
  const valued = own(ENV_VALUED_OPTS, name) ?? '';
  const fileOpts = own(ENV_FILE_OPTS, name) ?? '';
  const scriptOpts = own(ENV_SCRIPT_OPTS, name);
  let scriptGiven = false;
  let endOpts = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    const t = w.text;
    if (endOpts || !t.startsWith('-') || t === '-') {
      ops.push(w);
      continue;
    }
    if (t === '--') {
      endOpts = true;
      continue;
    }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const opt = eq < 0 ? t : t.slice(0, eq);
      const isFile = opt === '--file' || opt === '--input';
      const isScript = opt === '--regexp' || opt === '--expression' || opt === '--file';
      if (isScript) scriptGiven = true;
      let value: ShellWord | undefined;
      if (eq >= 0) value = { ...w, text: t.slice(eq + 1) };
      else if (isFile || isScript) value = args[++i];
      if (value && (isFile || (eq >= 0 && !isScript))) files.push(value);
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k];
      const script = scriptOpts?.includes(ch) ?? false;
      if (!valued.includes(ch) && !fileOpts.includes(ch) && !script) continue;
      if (script) scriptGiven = true;
      const value = k + 1 < t.length ? { ...w, text: t.slice(k + 1) } : args[++i];
      if (value && fileOpts.includes(ch)) files.push(value);
      break;
    }
  }
  if (scriptOpts !== undefined && !scriptGiven) ops.shift();
  return [...files, ...ops];
}

/** Interpreters and the short flags that run inline code (`node -e`, `python -c`). */
const ENV_EVAL_FLAGS: Record<string, string> = {
  node: 'ep',
  nodejs: 'ep',
  tsx: 'ep',
  bun: 'e',
  python: 'c',
  python3: 'c',
  ruby: 'e',
  perl: 'eE',
  php: 'r',
};
/** Interpreter options whose value is the next word (`node -r dotenv/config`). */
const INTERPRETER_VALUED = new Set(['-r', '--require', '--import', '--loader', '-C', '-W', '-X']);

/** The inline code word of an interpreter call, else undefined. */
function evalScript(name: string, args: ShellWord[]): ShellWord | undefined {
  const letters = own(ENV_EVAL_FLAGS, name);
  if (letters === undefined) return undefined;
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t === '--' || !t.startsWith('-')) return undefined; // a script file: the rest are its args
    if (/^--(?:eval|print)=/.test(t)) return { ...args[i], text: t.slice(t.indexOf('=') + 1) };
    if (t === '--eval' || t === '--print') return args[i + 1];
    if (/^-[A-Za-z]+$/.test(t) && letters.includes(t[t.length - 1])) return args[i + 1];
    if (INTERPRETER_VALUED.has(t)) i++;
  }
  return undefined;
}

/** An env file named inside inline code (`readFileSync('.env.local')`), else undefined. */
function envInScript(text: string): string | undefined {
  return text.split(/[\s'"`()[\]{},;:+<>|&=]+/).find((tok) => tok !== '' && isProjectEnvFile(tok));
}

/** Commands that print the environment they were given. */
const ENV_DUMPERS = new Set(['printenv', 'env', 'set', 'export', 'declare', 'typeset']);

/** The env file one command reads, else undefined. `depth` bounds `dotenv -- cmd` nesting. */
function commandEnvHit(
  name: string,
  args: ShellWord[],
  c: ShellCommand,
  depth = 0,
): string | undefined {
  let cands: ShellWord[] = [];
  if (ENV_FILE_READERS.has(name) || own(ENV_SCRIPT_OPTS, name) !== undefined) {
    cands = readerFiles(name, args);
  } else if (name === 'cp' || name === 'gcp' || name === 'rsync' || name === 'scp') {
    // The last operand is the destination; the rest are read.
    const ops = readerFiles(name, args);
    cands = ops.slice(0, Math.max(1, ops.length - 1));
  } else if (name === 'source' || name === '.') {
    const first = args.find((a) => a.text !== '--');
    if (first) cands = [first];
  } else if (own(ENV_EVAL_FLAGS, name) !== undefined) {
    const script = evalScript(name, args);
    const hit = script?.resolved ? envInScript(script.text) : undefined;
    if (hit) return hit;
  } else if ((name === 'dotenv' || name === 'dotenvx') && depth < 2) {
    // `dotenv -e .env -- printenv` loads the file and prints it back.
    const dd = args.findIndex((a) => a.text === '--');
    if (dd >= 0) {
      const inner = args.slice(dd + 1);
      const innerName = fold(basename(inner[0]?.text ?? ''));
      const opt = args.slice(0, dd).findIndex((a) => a.text === '-e' || a.text === '-f');
      const file = (opt >= 0 ? args[opt + 1]?.text : undefined) ?? '.env';
      if (ENV_DUMPERS.has(innerName) || evalScript(innerName, inner.slice(1))) return file;
      return commandEnvHit(innerName, inner.slice(1), c, depth + 1);
    }
  }
  for (const w of cands) {
    const hit = envWordHit(w, c);
    if (hit) return hit;
  }
  return undefined;
}

/** A shell command that reads a project env file into its output, by path argument. */
function shellEnvReason(cmd: string, cwd: string): string | null {
  const sh = analyzeShell(cmd, cwd);
  for (const c of sh.commands) {
    for (const w of c.words) {
      if (!w.input) continue;
      const hit = envWordHit(w, c);
      if (hit) return envReadReason(hit);
    }
    const hit = commandEnvHit(fold(c.name), c.args, c);
    if (hit) return envReadReason(hit);
  }
  return null;
}

/** Project env files: file tools, Grep/Glob and shell readers, in every mode. */
function projectEnvAccess(input: HookInput, resolvedTargetPath?: string): string | null {
  const ti = input.tool_input;
  const raw = targetPathOf(input);
  if (ENV_READ_EDIT_TOOLS.has(input.tool_name)) {
    return envToolTarget(raw, input.cwd, resolvedTargetPath) ? envReadReason(raw ?? '') : null;
  }
  if (OVERWRITE_TOOLS.has(input.tool_name)) {
    if (input.tool_name === 'write_file' && ti.Append === true) return null;
    if (!raw || !envToolTarget(raw, input.cwd, resolvedTargetPath)) return null;
    return pathExists(resolveMaybeRelative(raw, input.cwd)) ? envOverwriteReason(raw) : null;
  }
  if (input.tool_name === 'Grep' || input.tool_name === 'grep_search') {
    if (envToolTarget(raw, input.cwd, resolvedTargetPath)) return envReadReason(raw ?? '');
    const globs = [ti.glob, ...(Array.isArray(ti.Includes) ? ti.Includes : [ti.Includes])];
    const named = globs.find((g): g is string => typeof g === 'string' && globNamesEnv(g));
    return named ? envReadReason(named) : null;
  }
  if (input.tool_name === 'Glob') {
    const path = typeof ti.path === 'string' && ti.path !== '' ? ti.path : undefined;
    if (envToolTarget(path, input.cwd)) return envReadReason(path ?? '');
    const pattern = typeof ti.pattern === 'string' ? ti.pattern : '';
    return globNamesEnv(pattern) ? envReadReason(pattern) : null;
  }
  if (isShellTool(input)) {
    const cmd = commandOf(input);
    if (!cmd || isRobinSecretCommand(cmd.trim(), ROBIN_SECRET_SAFE_CMD_RE)) return null;
    return shellEnvReason(cmd, input.cwd ?? process.cwd());
  }
  return null;
}

/**
 * When the window stops restricting other sessions (epoch ms): 10 min past its
 * expiry whatever its status — an expired open window may still show the key
 * (its agent died mid-flow), and a saved/aborted one until its tab closes. An
 * unparseable expiry never releases.
 */
export function windowReleaseAt(win: SecretWindow): number {
  const exp = new Date(win.expiresAt).getTime();
  return Number.isNaN(exp) ? Number.POSITIVE_INFINITY : exp + RELEASE_GRACE_MS;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Local HH:MM:SS. */
function clock(ms: number): string {
  if (!Number.isFinite(ms)) return 'an unknown time';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** True when an evaluate_script call names a script file instead of inline text. */
function namesScriptFile(ti: Record<string, unknown>): boolean {
  return (
    (ti.sourcePath !== undefined && ti.sourcePath !== '') ||
    (ti.filePath !== undefined && ti.filePath !== '')
  );
}

/**
 * Only inline `function` text, hashed here, runs: the bytes approved are the
 * bytes the MCP server executes. A `sourcePath` file is read by the server
 * after this hook returns, so it could be swapped in between.
 */
function agyEvaluateScriptAllowed(ti: Record<string, unknown>, win: SecretWindow): boolean {
  if (pageIdOf(ti) !== win.tabId) return false;
  if (namesScriptFile(ti)) return false;
  if (ti.args !== undefined && (!Array.isArray(ti.args) || ti.args.length > 0)) return false;
  if (ti.dialogAction !== undefined && ti.dialogAction !== 'dismiss') return false;
  if (typeof ti.function !== 'string' || ti.function.length === 0) return false;
  return win.scriptHashes.includes(hashText(ti.function));
}

function agyDevtoolsAllowed(tool: string, ti: Record<string, unknown>, win: SecretWindow): boolean {
  const devtools = devtoolsToolName(tool);
  if (devtools === undefined) return false;
  if (pageIdOf(ti) !== win.tabId) return false;
  switch (devtools) {
    case 'close_page':
      return true;
    case 'select_page':
      return true;
    case 'navigate_page':
      return (
        (ti.type === undefined || ti.type === 'url') &&
        !ti.initScript &&
        !ti.includeSnapshot &&
        isWebUrl(ti.url)
      );
    case 'click':
      return !ti.includeSnapshot;
    case 'press_key':
      return !ti.includeSnapshot && typeof ti.key === 'string' && AGY_SAFE_KEYS.has(ti.key);
    case 'evaluate_script':
      return agyEvaluateScriptAllowed(ti, win);
    default:
      return false;
  }
}

function sameSessionAllowed(input: HookInput, win: SecretWindow): boolean {
  const ti = input.tool_input;
  if (input.tool_name === 'ToolSearch') return true;
  if (isShellTool(input)) return isRobinSecretCommand(commandOf(input), SET_OR_ABORT_RE);
  if (input.client === 'agy') return agyDevtoolsAllowed(input.tool_name, ti, win);
  const chrome = chromeToolNameForAllow(input.tool_name);
  if (chrome === undefined || tabOf(ti) !== win.tabId) return false;
  switch (chrome) {
    case 'computer':
      if (ti.action === 'left_click') return true;
      return ti.action === 'key' && typeof ti.text === 'string' && CLAUDE_SAFE_KEYS.has(ti.text);
    case 'javascript_tool':
      return typeof ti.text === 'string' && win.scriptHashes.includes(hashText(ti.text));
    case 'tabs_close_mcp':
      return true;
    case 'navigate':
      return isWebUrl(ti.url);
    default:
      return false;
  }
}

function chromeTouchesWindowTab(tool: string, ti: Record<string, unknown>, tab: number): boolean {
  if (tool === 'browser_batch') {
    const actions = ti.actions;
    if (!Array.isArray(actions)) return true;
    return actions.some((a) => {
      if (typeof a !== 'object' || a === null) return true;
      const { name, input } = a as { name?: unknown; input?: unknown };
      if (typeof name !== 'string') return true;
      if (typeof input !== 'object' || input === null) return !TAB_AGNOSTIC.has(name);
      return chromeTouchesWindowTab(name, input as Record<string, unknown>, tab);
    });
  }
  if (TAB_AGNOSTIC.has(tool)) return false;
  const t = tabOf(ti);
  return t === undefined || t === tab;
}

function otherSessionDenied(input: HookInput, win: SecretWindow): boolean {
  const tool = input.tool_name;
  const chrome = chromeToolNameForDeny(tool);
  if (chrome !== undefined) return chromeTouchesWindowTab(chrome, input.tool_input, win.tabId);
  // Every computer-use tool can see the desktop (Chrome included) or the clipboard.
  if (tool.includes(COMPUTER_USE)) return true;
  // chrome-devtools-mcp addresses pages by its own index, not the tab id.
  if (tool.includes('chrome-devtools') || devtoolsToolName(tool) !== undefined) return true;
  const cmd = commandOf(input);
  return cmd !== undefined && SCREEN_OR_CLIPBOARD_RE.test(cmd);
}

export function decideGuard(
  input: HookInput,
  win: SecretWindow | null,
  now: Date,
  ctx?: GuardContext,
): GuardDecision {
  if (isMarkerEdit(input)) return deny(MARKER_EDIT_REASON);
  if (!win) {
    const tabId = armTab(input);
    if (tabId !== undefined) return { decision: 'allow', recordArm: { tabId } };
    if (ctx?.protectedPaths) {
      const blocked = isProtectedAccess(
        input,
        ctx.protectedPaths,
        ctx.resolvedTargetPath,
        ctx.osSandbox,
      );
      if (blocked) return deny(blocked);
    }
    return ALLOW;
  }

  if (input.session_id !== win.sessionId) {
    const releaseAt = windowReleaseAt(win);
    const released = now.getTime() >= releaseAt;
    const cmd = isShellTool(input) ? commandOf(input) : undefined;
    if (cmd !== undefined && ANY_ABORT_RE.test(cmd)) {
      return released
        ? ALLOW
        : deny(`A secret window is open in another session; it expires at ${clock(releaseAt)}.`);
    }
    if (ctx?.protectedPaths) {
      const blocked = isProtectedAccess(
        input,
        ctx.protectedPaths,
        ctx.resolvedTargetPath,
        ctx.osSandbox,
      );
      if (blocked) return deny(blocked);
    }
    if (released) return ALLOW;
    return otherSessionDenied(input, win)
      ? deny(
          `Another session has a blind secret window open: the browser tab, screen and clipboard are off limits until it closes, or until ${clock(releaseAt)}; after that, \`robin secret abort\` clears it.`,
        )
      : ALLOW;
  }

  if (win.status === 'open' && isExpired(win, now)) {
    return isShellTool(input) && isRobinSecretCommand(commandOf(input), ABORT_RE)
      ? ALLOW
      : deny(
          `Secret window expired with no save. Run \`robin secret abort\`, then tell the operator a ${win.provider} key may be live and unsaved.`,
        );
  }

  if (
    devtoolsToolName(input.tool_name) === 'evaluate_script' &&
    namesScriptFile(input.tool_input)
  ) {
    return deny(SOURCE_PATH_REASON);
  }
  if (sameSessionAllowed(input, win)) return ALLOW;
  const allowed =
    input.client === 'agy'
      ? `Allowed now (pageId ${win.tabId}): select_page, click (no snapshot), approved evaluate_script, press_key (Enter/Space/Meta+c/Escape), close_page or navigate_page (http/https), and \`robin secret set …\` / \`robin secret abort\`.`
      : 'Allowed now: left_click, safe keys (cmd+c/Return/space/Escape), approved scripts, tabs_close_mcp or navigate on that tab, ToolSearch, and `robin secret set …` / `robin secret abort` (no shell operators).';
  const closeHint = input.client === 'agy' ? 'close_page' : 'tabs_close_mcp';
  return deny(
    win.status === 'open'
      ? `A blind secret window is open on tab ${win.tabId}. ${allowed}`
      : `The secret window on tab ${win.tabId} is ${win.status}; close that tab with ${closeHint} to end it. If the tab is already gone, run \`robin secret abort\`. ${allowed}`,
  );
}

export const ARM_BUSY_REASON = 'Another session is arming a secret window; wait 10 s and retry.';

/**
 * Whether an existing arm-session record blocks `sessionId` from arming: it does
 * when another session wrote it within the arm TTL. A record that is stale,
 * future-dated, unreadable or our own may be overwritten.
 */
export function armBlocked(existing: unknown, sessionId: string, now: Date): boolean {
  if (typeof existing !== 'object' || existing === null) return false;
  const { sessionId: owner, at } = existing as { sessionId?: unknown; at?: unknown };
  if (typeof owner !== 'string' || owner === sessionId || typeof at !== 'string') return false;
  const age = now.getTime() - new Date(at).getTime();
  return Number.isFinite(age) && age >= 0 && age <= ARM_TTL_MS;
}

/** The step the guard was on when it failed closed. */
export type GuardStage = 'input' | 'check' | 'window' | 'arm';

const ABORT_HINT = 'Run `robin secret abort` (as a bare command) to clear it.';

/** The deny reason when the guard hits an internal error: says what actually failed. */
export function failClosedReason(hasWindow: boolean, stage: GuardStage): string {
  if (hasWindow) {
    switch (stage) {
      case 'input':
        return `Secret guard couldn't parse this tool call while a secret window is open, so it is blocked. ${ABORT_HINT}`;
      case 'window':
        return `Secret guard can't read the secret window, so this call is blocked. ${ABORT_HINT}`;
      default:
        return `Secret guard hit an error checking this call while a secret window is open, so it is blocked. ${ABORT_HINT}`;
    }
  }
  if (stage === 'arm') {
    return 'Secret guard could not record the arming session, so `robin secret arm` is blocked.';
  }
  return 'Secret guard hit an error checking this call for secret-file access (no secret window is open), so it is blocked. Retry it; if this keeps happening, run `robin doctor`.';
}
