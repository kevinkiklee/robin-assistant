// Wires the secret guard (PreToolUse) and redaction (PostToolUse) hooks into
// ~/.claude/settings.json for every interactive Claude session on this Mac.
// Same signature-substring find/replace as lib/claude-hooks/install.ts, minus
// its `|| true` (these hooks must not fail open). Robin's own Agent SDK
// sessions (system/agent/sdk.ts) don't load user settings, so they get neither
// hook; they are bounded by runAgent's tool allowlist and sandbox instead.

import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUserDataDir } from '../paths.ts';
import { loadProtectedPaths, tryRealpath, tryRealpathOrParent } from './hooks/guard-paths.ts';
import type { OsSandbox, ProtectedPaths } from './hooks/guard-policy.ts';
import { PROJECT_ENV_READ_DENY } from './project-env.ts';
import { secretsPaths } from './store.ts';

/** Every secret hook command contains this; nothing else should. */
export const SECRET_HOOK_SIGNATURE = '/lib/secrets/hooks/';

export const HOOK_TIMEOUT_SECONDS = 10;

export interface SecretHookPaths {
  nodeBin: string;
  distRoot: string;
  userData: string;
}

export interface SecretInstallOptions extends Partial<SecretHookPaths> {
  /** Override HOME for tests. */
  home?: string;
}

export const DIST_MISSING_MESSAGE = 'run pnpm build first, then robin secret install';

export interface SecretInstallResult {
  path: string;
  /** True when a prior secret hook entry was replaced (install) or removed (uninstall). */
  replaced: boolean;
  /** Install wrote nothing: a compiled hook script is missing (Ruling 16). */
  skipped?: 'dist-missing';
  /** Why it was skipped (with `skipped`). */
  message?: string;
  /** Uninstall: settings.json exists but isn't valid JSON, so nothing was removed. */
  unreadable?: boolean;
}

interface HookEntry {
  type: string;
  command: string;
  timeout?: number;
  /** PreToolUse only: a hook that crashes or times out blocks the call. */
  onFailure?: 'block';
}

interface MatcherGroup {
  matcher?: string;
  hooks?: HookEntry[];
}

interface SettingsShape {
  hooks?: Record<string, MatcherGroup[] | undefined>;
  [k: string]: unknown;
}

/**
 * The repo's dist dir, from this module's own location: `system/lib/secrets/`
 * under tsx and `dist/lib/secrets/` compiled are both three levels below the repo.
 */
export function defaultDistRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'dist');
}

/** Paths go inside single quotes; refuse anything that could break out or expand. */
function quote(label: string, value: string): string {
  if (/['\n\r$]/.test(value)) {
    throw new Error(`secret hooks: ${label} contains a quote, newline or $: refusing to install`);
  }
  return `'${value}'`;
}

function hookInvocation(p: SecretHookPaths, script: string): string {
  const userData = quote('userData', p.userData);
  const nodeBin = quote('nodeBin', p.nodeBin);
  const target = quote('distRoot', `${p.distRoot}/lib/secrets/hooks/${script}`);
  return `ROBIN_USER_DATA_DIR=${userData} ${nodeBin} ${target}`;
}

/**
 * PreToolUse command. The shell fast path exits 0 before Node starts unless a
 * window file exists (any type), the runtime dir can't be searched (so its
 * absence can't be confirmed), or the call mentions `robin secret arm` or the
 * redaction marker (deliberate supersets of the guard's exact checks; node
 * applies the exact ones). stdin is read once and re-fed byte-for-byte (the
 * `x` sentinel keeps trailing newlines that `$(…)` would strip). Any node
 * failure becomes exit 2, the only exit code Claude Code treats as blocking.
 */
/**
 * Shell `case` patterns that trigger Node outside an open blind window (pure
 * shell, zero forks). The last one is any `ps` word in any case (`ps`, `PS`,
 * `/bin/ps`, `xargs ps`, `$(echo ps)`): the input is JSON, so the command
 * text is always bounded by a quote, and the guard's `PS_TOKEN_RE` decides.
 */
export const GUARD_FASTPATH_PATTERNS = `*'robin secret arm'*|*'[REDACTED-SECRET]'*|*'"Read"'*|*'"read_file"'*|*'"view_file"'*|*'"Grep"'*|*'"grep_search"'*|*'"NotebookRead"'*|*'"Write"'*|*'"write_file"'*|*'"write_to_file"'*|*.[Ee][Nn][Vv]*|*'"env"'*|*'"env '*|*' env'*|*';env'*|*'|env'*|*'&env'*|*'/env'*|*'cat '*|*'head '*|*'tail '*|*'node -e'*|*'node -p'*|*'node --eval'*|*'node --print'*|*'python3 -c'*|*'python -c'*|*'vault'*|*'secret'*|*'SECRET'*|*'token'*|*'TOKEN'*|*'pbpaste'*|*'PBPASTE'*|*'clipboard'*|*'pasteboard'*|*'osascript'*|*'OSASCRIPT'*|*'printenv'*|*'PRINTENV'*|*'key'*|*'KEY'*|*'cred'*|*'auth'*|*'password'*|*'netrc'*|*'cloudflare'*|*[!A-Za-z0-9_.][Pp][Ss][!A-Za-z0-9_.]*`;

export function secretGuardCommand(p: SecretHookPaths): string {
  const windowPath = secretsPaths(p.userData).window;
  const window = quote('userData', windowPath);
  const runtime = quote('userData', dirname(windowPath));
  const run = hookInvocation(p, 'guard.js');
  return (
    `in=$(cat; printf x); in=\${in%x}; ` +
    `[ -e ${window} ] || [ ! -x ${runtime} ] || ` +
    `case "$in" in ${GUARD_FASTPATH_PATTERNS}) ;; *) exit 0;; esac; ` +
    `printf '%s' "$in" | ${run} ` +
    `|| { echo 'secret guard failed; blocking while a secret window may be open' >&2; exit 2; }`
  );
}

/** PostToolUse command: redaction and window close-out. */
export function secretPostToolCommand(p: SecretHookPaths): string {
  return hookInvocation(p, 'post-tool.js');
}

/**
 * The user settings file Claude Code reads: `$CLAUDE_CONFIG_DIR/settings.json`
 * when that variable is set ("Override the configuration directory (default:
 * `~/.claude`). All settings, session history, and plugins are stored under
 * this path." — code.claude.com/docs/en/env-vars), else
 * `~/.claude/settings.json`. A relative value has no documented base, so it
 * throws: install refuses and the guard's check stays strict.
 */
export function claudeUserSettingsPath(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  if (dir === undefined || dir === '') return join(home, '.claude', 'settings.json');
  if (!isAbsolute(dir)) {
    throw new Error('CLAUDE_CONFIG_DIR is not an absolute path; set it to one');
  }
  return join(resolve(dir), 'settings.json');
}

function settingsPathFor(home: string): string {
  return claudeUserSettingsPath(home);
}

function readSettings(path: string): SettingsShape {
  if (!existsSync(path)) return {};
  // A corrupt settings.json throws: rewriting it would wipe the user's settings.
  return JSON.parse(readFileSync(path, 'utf8')) as SettingsShape;
}

function writeSettings(path: string, settings: SettingsShape): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2));
  renameSync(tmp, path);
}

/** Drops secret hook entries from the groups; returns the rest and whether any went. */
function strip(groups: MatcherGroup[] | undefined): { kept: MatcherGroup[]; removed: boolean } {
  let removed = false;
  const kept: MatcherGroup[] = [];
  for (const group of groups ?? []) {
    const hooks = (group.hooks ?? []).filter((h) => {
      const ours = typeof h.command === 'string' && h.command.includes(SECRET_HOOK_SIGNATURE);
      if (ours) removed = true;
      return !ours;
    });
    if (hooks.length === (group.hooks ?? []).length) kept.push(group);
    else if (hooks.length > 0) kept.push({ ...group, hooks });
  }
  return { kept, removed };
}

const EVENTS = ['PreToolUse', 'PostToolUse'] as const;

/**
 * Adds (or replaces) the guard and redaction hooks. Idempotent; other hooks,
 * including the user's own PreToolUse groups, are left as they were.
 */
export function installSecretHooks(opts: SecretInstallOptions = {}): SecretInstallResult {
  const home = opts.home ?? homedir();
  const p: SecretHookPaths = {
    nodeBin: opts.nodeBin ?? process.execPath,
    distRoot: opts.distRoot ?? defaultDistRoot(),
    userData: opts.userData ?? resolveUserDataDir(),
  };
  // Build both commands first so a refused path leaves settings.json untouched.
  const commands = { PreToolUse: secretGuardCommand(p), PostToolUse: secretPostToolCommand(p) };
  const path = settingsPathFor(home);
  // A hook pointing at a missing script would fail closed on every call (the
  // guard) or withhold nothing (post-tool), so install nothing until built.
  for (const script of ['guard.js', 'post-tool.js']) {
    if (!existsSync(join(p.distRoot, 'lib', 'secrets', 'hooks', script))) {
      return { path, replaced: false, skipped: 'dist-missing', message: DIST_MISSING_MESSAGE };
    }
  }
  const settings = readSettings(path);
  if (!settings.hooks) settings.hooks = {};
  let replaced = false;
  for (const event of EVENTS) {
    const { kept, removed } = strip(settings.hooks[event]);
    if (removed) replaced = true;
    // PostToolUse redacts only successful calls: a FAILED call's output goes to
    // PostToolUseFailure, which can't replace output, so it is never redacted
    // (the rule file tells agents not to print secrets even while debugging).
    const entry: HookEntry = {
      type: 'command',
      command: commands[event],
      timeout: HOOK_TIMEOUT_SECONDS,
    };
    if (event === 'PreToolUse') entry.onFailure = 'block';
    kept.push({ matcher: '.*', hooks: [entry] });
    settings.hooks[event] = kept;
  }
  writeSettings(path, settings);
  return { path, replaced };
}

/** Removes only the secret hook entries (a no-op when none are installed). */
export function uninstallSecretHooks(opts: { home?: string } = {}): SecretInstallResult {
  const path = settingsPathFor(opts.home ?? homedir());
  if (!existsSync(path)) return { path, replaced: false };
  let settings: SettingsShape;
  try {
    settings = readSettings(path);
  } catch {
    return { path, replaced: false, unreadable: true };
  }
  if (!settings.hooks) return { path, replaced: false };
  let replaced = false;
  for (const event of EVENTS) {
    const { kept, removed } = strip(settings.hooks[event]);
    if (!removed) continue;
    replaced = true;
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (replaced) writeSettings(path, settings);
  return { path, replaced };
}

// ── OS sandbox read-deny rules (`robin secret install --sandbox`) ──────────
//
// The guard above reads command text, so it can't be a boundary: a script
// written to disk or a copied parent dir gets past it. Claude Code's own
// sandbox (Seatbelt on macOS) enforces `sandbox.filesystem.denyRead` on every
// sandboxed Bash command and its children. This merges, into the same user
// settings file: the sandbox switched on, the unsandboxed retry off,
// fail-if-unavailable, and for every protected secret path a denyRead entry,
// a denyWrite entry (so a sandboxed command can't rewrite the lists that
// define the set, the sidecar, or a vault it can no longer read) and a
// `Read(...)` deny rule. The default (open) mode also lets sandboxed commands
// write anywhere in home (`allowWrite: ["~/"]`, still under every denyWrite and
// the sandbox's own protected paths), bind local ports, and run `robin *`
// unsandboxed (it must read the secrets `.env`); to keep that from turning
// into code execution at login or in an unsandboxed process, it write-denies
// the shell startup files, LaunchAgents, `~/.claude`, git's global config and
// `~/.local/bin` (where the `robin` wrapper lives). Accepted gap: `robin` runs
// the repo's `dist/`, which `pnpm build` must be able to write, so a
// sandboxed command can change it before the next `robin` call.
// `--strict-sandbox` leaves out the home writes, local ports, the `robin`
// exclusion and the startup-file denies (with no home writes they add nothing).
// Settings arrays hold plain strings and the settings schema may reject
// unknown keys, so ownership lives in a sidecar (`secretsPaths().sandboxRecord`,
// itself protected): the entries Robin added, the booleans it set (with what
// was there before) and the containers it created. Only entries of Robin's own
// shape are ever removed, whatever the sidecar says.

export const SANDBOX_FIX_HINT = 'run robin secret install --sandbox';

/** Dotted keys under `sandbox`. */
type SandboxFlag =
  | 'enabled'
  | 'allowUnsandboxedCommands'
  | 'failIfUnavailable'
  | 'network.allowLocalBinding';

export type SandboxMode = 'open' | 'strict';

/** The booleans `--sandbox` sets, per mode. `enabled` is restored last on uninstall. */
export function sandboxFlags(mode: SandboxMode): Partial<Record<SandboxFlag, boolean>> {
  return {
    enabled: true,
    allowUnsandboxedCommands: false,
    failIfUnavailable: true,
    ...(mode === 'open' ? { 'network.allowLocalBinding': true } : {}),
  };
}

const ALL_FLAGS: readonly SandboxFlag[] = [
  'enabled',
  'allowUnsandboxedCommands',
  'failIfUnavailable',
  'network.allowLocalBinding',
];

/**
 * Open mode only: Robin's CLI, which loads the secrets `.env`. `robin secret
 * exec|pipe` stay gated by the PreToolUse text guard.
 */
export const SANDBOX_EXCLUDED_COMMANDS: readonly string[] = ['robin *'];

/** Exclusions an earlier install wrote; a re-install removes them. */
const LEGACY_EXCLUSIONS: readonly string[] = ['git push *', 'git pull *', 'git fetch *'];

/** Writes anywhere in home, under every denyWrite (open mode only). */
const OPEN_ALLOW_WRITE = '~/';

/**
 * Open mode only: paths that run code at login or in an unsandboxed process,
 * or that the `robin *` exclusion trusts, so `allowWrite ["~/"]` can't reach
 * them. Sandbox path syntax: `~/` is the home directory; a directory covers
 * its subtree.
 */
export const OPEN_DENY_WRITE: readonly string[] = [
  '~/.zshrc',
  '~/.zshenv',
  '~/.zprofile',
  '~/.zlogin',
  '~/.bashrc',
  '~/.bash_profile',
  '~/.profile',
  '~/Library/LaunchAgents',
  '~/.claude',
  '~/.gitconfig',
  '~/.config/git',
  '~/.local/bin',
  '~/.zlogout',
  '~/.p10k.zsh',
  '~/.oh-my-zsh',
  // `ProxyCommand`/`Match exec`/`rc` run on ssh and git-over-ssh calls.
  '~/.ssh',
  // Package-manager config can point at scripts or registries.
  '~/.npmrc',
  '~/.config/pnpm',
  '~/Library/Preferences/pnpm',
  '~/.yarnrc',
  '~/.yarnrc.yml',
  '~/.config/yarn',
];

/**
 * Open-mode denyWrite paths an earlier install wrote and a later one dropped
 * (`~/.ssh/config` became all of `~/.ssh`). Still Robin's to remove, or they
 * outlive the sidecar and keep `sandbox.enabled` on after uninstall.
 */
const LEGACY_OPEN_DENY_WRITE: readonly string[] = ['~/.ssh/config'];

type SandboxList = 'denyRead' | 'denyWrite' | 'allowWrite' | 'deny' | 'excludedCommands';

/** Where each list lives in settings.json, as the dry run prints it. */
const LIST_KEYS: Readonly<Record<SandboxList, string>> = {
  denyRead: 'sandbox.filesystem.denyRead',
  denyWrite: 'sandbox.filesystem.denyWrite',
  allowWrite: 'sandbox.filesystem.allowWrite',
  deny: 'permissions.deny',
  excludedCommands: 'sandbox.excludedCommands',
};

const LISTS = ['denyRead', 'denyWrite', 'allowWrite', 'deny', 'excludedCommands'] as const;

const CONTAINERS = [
  'sandbox',
  'sandbox.filesystem',
  'sandbox.filesystem.denyRead',
  'sandbox.filesystem.denyWrite',
  'sandbox.filesystem.allowWrite',
  'sandbox.network',
  'sandbox.excludedCommands',
  'permissions',
  'permissions.deny',
] as const;

/**
 * Characters that are glob or escape syntax in the `Read(...)` rule syntax
 * (gitignore patterns) or the sandbox path lists, plus leading/trailing
 * whitespace. No escape is documented for either. Such a path still gets its
 * sandbox denyRead/denyWrite entries as written (a wildcard widens what is
 * denied, which is fail-safe; whether `\` or edge whitespace still match the
 * literal path isn't documented) but no `Read()` rule, and is flagged.
 */
const GLOB_CHARS = /[()*?[\]{}!\\\n\r]|^\s|\s$/;

interface FlagRecord {
  /** The value Robin wrote. */
  set: boolean;
  /** Whether the key existed before Robin's first install. */
  hadPrior: boolean;
  prior?: unknown;
}

export interface SandboxSidecar {
  version: 1;
  /** The settings file these entries were merged into. */
  settingsPath: string;
  /** Open (default) or strict; a refresh and the doctor check keep it. */
  mode?: SandboxMode;
  /** The entries Robin added (absent before it), per list. Removal re-checks their shape. */
  added: Partial<Record<SandboxList, string[]>>;
  flags: Partial<Record<SandboxFlag, FlagRecord>>;
  /** Dotted container keys Robin created; uninstall drops them once empty. */
  created: string[];
  /**
   * sha256 of the user's own `sandbox` object (minus `enabled`) before the
   * first install. Uninstall turns `enabled` back only when what remains
   * still matches: sandbox config added since then may rely on it.
   */
  priorSandboxHash: string;
}

/** Key-sorted JSON, so the hash ignores key order. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Hash of `sandbox` without `enabled` (absent → `{}`). */
function sandboxHash(sandbox: unknown): string {
  const rest = typeof sandbox === 'object' && sandbox !== null ? { ...sandbox } : {};
  delete (rest as Record<string, unknown>).enabled;
  return createHash('sha256').update(stableJson(rest)).digest('hex');
}

export interface SandboxDesired {
  denyRead: string[];
  denyWrite: string[];
  allowWrite: string[];
  deny: string[];
  excludedCommands: string[];
  /** Protected paths with glob or escape characters (see GLOB_CHARS); the fix is renaming them. */
  flagged: string[];
}

export interface SandboxChange {
  /** Dotted settings key. */
  key: string;
  added: string[];
  removed: string[];
}

export interface SandboxFlagChange {
  key: string;
  /** `undefined` when the key was absent. */
  before: unknown;
  /** `undefined` when the key is removed (a strict re-install restoring the prior state). */
  after: unknown;
}

export interface SandboxInstallResult {
  path: string;
  sidecarPath: string;
  dryRun: boolean;
  mode: SandboxMode;
  lists: SandboxChange[];
  flags: SandboxFlagChange[];
  /** Protected paths with glob or escape characters: still denied, but flagged. */
  flagged: string[];
  /** Old Robin-recorded entries left in place: not of Robin's shape, so never removed. */
  kept: string[];
}

export function sandboxSidecarPath(userData: string): string {
  return secretsPaths(userData).sandboxRecord;
}

function isUnder(p: string, dir: string): boolean {
  return p === dir || p.startsWith(`${dir}/`);
}

/**
 * Every path the guard protects, as sandbox `denyRead` entries: the secrets
 * dir, `redact-files.txt` entries, delivered files, and the `state/runtime`
 * secret files and `secret-scripts/`. Built from `loadProtectedPaths` (logical
 * and realpath forms; the guard's case-folded duplicates are dropped on
 * darwin) plus the runtime files the guard covers by name. Entries inside a
 * protected dir are left out, since the dir covers its subtree. Throws when a
 * dynamic list is unreadable: a partial set would quietly leave paths open.
 * `writeOnly` is the guard's locked-but-readable set (private-scan's host
 * cache): denyWrite only, never denyRead or a `Read()` rule.
 */
export function sandboxProtectedPaths(
  userData: string,
  preloaded?: ProtectedPaths,
): { dirs: string[]; files: string[]; writeOnly: string[] } {
  const sp = secretsPaths(userData);
  const pp = preloaded ?? loadProtectedPaths(sp);
  if (pp.dynamicDegraded) {
    throw new Error(
      `secret sandbox: ${sp.deliveries} or the redact file list is unreadable, so the protected set is incomplete; fix it, then ${SANDBOX_FIX_HINT}`,
    );
  }
  // Each entry also gets its realpath-or-parent form, so a path that doesn't
  // exist yet (the sidecar before the first install) has the same set before
  // and after it is created, and the guard's case-folded form always has a
  // mixed-case twin to be dropped against.
  const withReal = (set: Iterable<string>): Set<string> => {
    const out = new Set<string>();
    for (const p of set) {
      out.add(resolve(p));
      const real = tryRealpathOrParent(p);
      if (real) out.add(real);
    }
    return out;
  };
  const files = withReal([...pp.exact, sp.deliveries, sp.window, sp.armSession, sp.op]);
  const dirSet = withReal(pp.dirs);
  const dropFolded = (set: Set<string>, all: Set<string>): string[] =>
    [...set].filter(
      (p) =>
        process.platform !== 'darwin' ||
        p !== p.toLowerCase() ||
        ![...all].some((o) => o !== p && o.toLowerCase() === p),
    );
  const all = new Set([...files, ...dirSet]);
  const dirList = dropFolded(dirSet, all);
  const dirs = dirList.filter((d) => !dirList.some((o) => o !== d && isUnder(d, o))).sort();
  const fileList = dropFolded(files, all)
    .filter((f) => !dirs.some((d) => isUnder(f, d)))
    .sort();
  const readable = withReal(pp.lockedReadable ?? []);
  const writeOnly = dropFolded(readable, readable)
    .filter((f) => !dirs.some((d) => isUnder(f, d)) && !fileList.includes(f))
    .sort();
  return { dirs, files: fileList, writeOnly };
}

/** The user-data dir in its logical and realpath forms. */
function userDataRoots(userData: string): string[] {
  const roots = new Set([resolve(userData)]);
  const real = tryRealpath(userData);
  if (real) roots.add(real);
  return [...roots];
}

/**
 * Open mode only: a `CLAUDE_CONFIG_DIR` outside `~/.claude` holds the
 * settings file, so it is write-denied like `~/.claude` is.
 */
function configDirDenies(home: string, settingsPath: string, mode: SandboxMode): string[] {
  const dir = dirname(settingsPath);
  return mode === 'open' && dir !== join(home, '.claude') ? [dir] : [];
}

/**
 * What `--sandbox` wants in settings.json for this user-data. Every protected
 * path gets its denyRead and denyWrite entries, never dropped; a path with
 * glob characters gets no `Read()` rule and is reported in `flagged`.
 * `extraDenyWrite` adds a moved config dir (`configDirDenies`).
 */
export function sandboxDesired(
  userData: string,
  mode: SandboxMode = 'open',
  extraDenyWrite: readonly string[] = [],
): SandboxDesired {
  const { dirs, files, writeOnly } = sandboxProtectedPaths(userData);
  const open = mode === 'open';
  const out: SandboxDesired = {
    denyRead: [],
    denyWrite: [],
    allowWrite: open ? [OPEN_ALLOW_WRITE] : [],
    deny: [],
    excludedCommands: open ? [...SANDBOX_EXCLUDED_COMMANDS] : [],
    flagged: [],
  };
  for (const [p, isDir] of [
    ...dirs.map((d) => [d, true] as const),
    ...files.map((f) => [f, false] as const),
  ]) {
    out.denyRead.push(p);
    out.denyWrite.push(p);
    if (GLOB_CHARS.test(p)) out.flagged.push(p);
    else out.deny.push(isDir ? `Read(/${p}/**)` : `Read(/${p})`);
  }
  // Project env files get NO Read() rule: Claude Code merges Read deny rules into
  // the sandbox's read-deny, which would stop dev tools (next, prisma) in
  // sandboxed Bash from loading them. The guard hook blocks the file tools
  // instead. PROJECT_ENV_READ_DENY stays Robin-shaped so a re-install removes
  // the rules an earlier version wrote.
  // Readable but never writable from a sandboxed command (it could empty it).
  out.denyWrite.push(...writeOnly);
  if (open) out.denyWrite.push(...OPEN_DENY_WRITE);
  for (const p of extraDenyWrite) if (!out.denyWrite.includes(p)) out.denyWrite.push(p);
  return out;
}

/** The path inside a `Read(//…)` rule of Robin's shape, else undefined. */
function rulePath(rule: string): string | undefined {
  const m = /^Read\((\/\/[^()]*?)(\/\*\*)?\)$/.exec(rule);
  return m ? m[1].slice(1) : undefined;
}

/**
 * Whether a sidecar-recorded entry is of Robin's generated shape, so a
 * re-install or uninstall may remove it: still wanted, or an absolute path
 * (or its `Read(//…)` rule) under user-data. A tampered record naming the
 * user's own entries (a rule elsewhere, `/etc/hosts`) removes nothing. For
 * `excludedCommands`, `allowWrite` and the open-mode `denyWrite` paths the
 * shapes are the fixed strings Robin writes, plus the exclusions an earlier
 * install wrote.
 */
function robinShaped(
  which: SandboxList,
  entry: string,
  desired: SandboxDesired,
  roots: string[],
): boolean {
  if (which === 'excludedCommands') {
    return (
      SANDBOX_EXCLUDED_COMMANDS.includes(entry) ||
      LEGACY_EXCLUSIONS.includes(entry) ||
      /^node \/[^\n]*\/surfaces\/cli\/index\.js \*$/.test(entry)
    );
  }
  if (which === 'allowWrite') return entry === OPEN_ALLOW_WRITE;
  if (
    which === 'denyWrite' &&
    (OPEN_DENY_WRITE.includes(entry) || LEGACY_OPEN_DENY_WRITE.includes(entry))
  ) {
    return true;
  }
  if (which === 'deny' && PROJECT_ENV_READ_DENY.includes(entry)) return true;
  if (desired[which].includes(entry)) return true;
  const p = which === 'deny' ? rulePath(entry) : entry;
  if (p === undefined || !p.startsWith('/') || GLOB_CHARS.test(p)) return false;
  return roots.some((r) => isUnder(p, r));
}

/**
 * `readSettings`, but a parse error never carries the file's text (V8 quotes
 * a snippet, which could hold an `env` value) into a printed message.
 */
function readSettingsValueFree(path: string): SettingsShape {
  try {
    return readSettings(path);
  } catch {
    throw new Error(`secret sandbox: ${path} is not valid JSON; refusing to rewrite it`);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Walks a dotted key; `undefined` when any step is missing. */
function getKey(root: Record<string, unknown>, key: string): unknown {
  let cur: unknown = root;
  for (const part of key.split('.')) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** Refuses a settings file whose sandbox/permissions shape Robin would have to clobber. */
function assertSandboxShape(settings: SettingsShape, path: string): void {
  for (const key of CONTAINERS) {
    const v = getKey(settings, key);
    if (v === undefined) continue;
    const isList =
      key.endsWith('denyRead') ||
      key.endsWith('denyWrite') ||
      key.endsWith('allowWrite') ||
      key.endsWith('excludedCommands') ||
      key === 'permissions.deny';
    if (isList ? !Array.isArray(v) : !isPlainObject(v)) {
      throw new Error(
        `secret sandbox: ${key} in ${path} is not ${isList ? 'an array' : 'an object'}; refusing to rewrite it`,
      );
    }
  }
}

function ensureObject(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  if (!isPlainObject(parent[key])) parent[key] = {};
  return parent[key] as Record<string, unknown>;
}

function listFor(settings: SettingsShape, which: SandboxList): unknown[] {
  if (which === 'deny') {
    const perms = ensureObject(settings, 'permissions');
    if (!Array.isArray(perms.deny)) perms.deny = [];
    return perms.deny as unknown[];
  }
  const sandbox = ensureObject(settings, 'sandbox');
  if (which === 'excludedCommands') {
    if (!Array.isArray(sandbox.excludedCommands)) sandbox.excludedCommands = [];
    return sandbox.excludedCommands as unknown[];
  }
  const fs = ensureObject(sandbox, 'filesystem');
  if (!Array.isArray(fs[which])) fs[which] = [];
  return fs[which] as unknown[];
}

function readSidecar(userData: string, settingsPath: string): SandboxSidecar | null {
  const path = sandboxSidecarPath(userData);
  if (!existsSync(path)) return null;
  let parsed: SandboxSidecar;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as SandboxSidecar;
  } catch {
    throw new Error(`secret sandbox: ${path} is not valid JSON; move it aside and reinstall`);
  }
  const listsOk =
    isPlainObject(parsed?.added) &&
    Object.values(parsed.added).every(
      (l) => Array.isArray(l) && l.every((e) => typeof e === 'string'),
    ) &&
    isPlainObject(parsed.flags) &&
    Array.isArray(parsed.created);
  if (parsed?.version !== 1 || !listsOk) {
    throw new Error(`secret sandbox: ${path} is not a sandbox record; move it aside and reinstall`);
  }
  // A record for another settings file (another HOME) owns nothing here.
  return parsed.settingsPath === settingsPath ? parsed : null;
}

function writeSidecar(userData: string, sidecar: SandboxSidecar): void {
  const path = sandboxSidecarPath(userData);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(sidecar, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Removes one occurrence of each string in `drop` from `list`, in place; returns those removed. */
function removeEntries(list: unknown[], drop: Iterable<string>): string[] {
  const removed: string[] = [];
  for (const entry of drop) {
    const i = list.indexOf(entry);
    if (i === -1) continue;
    list.splice(i, 1);
    removed.push(entry);
  }
  return removed;
}

export interface SandboxInstallOptions {
  home?: string;
  userData?: string;
  /** Open (writes in home + local binding) or strict; default: the installed mode, else open. */
  mode?: SandboxMode;
  /** Compute and report the change; write nothing. */
  dryRun?: boolean;
}

/** Every container but `sandbox` itself, innermost first. */
const PRUNE_ORDER = [
  'sandbox.filesystem.denyRead',
  'sandbox.filesystem.denyWrite',
  'sandbox.filesystem.allowWrite',
  'sandbox.filesystem',
  'sandbox.network',
  'sandbox.excludedCommands',
  'permissions.deny',
  'permissions',
];

/** Drops each container Robin created that is now empty (an empty list or object). */
function pruneCreated(settings: SettingsShape, created: Set<string>, keys: string[]): void {
  for (const key of keys) {
    if (!created.has(key)) continue;
    const v = getKey(settings, key);
    const empty = Array.isArray(v) ? v.length === 0 : isPlainObject(v) && !Object.keys(v).length;
    if (!empty) continue;
    const parts = key.split('.');
    const parent = parts.length === 1 ? settings : getKey(settings, parts.slice(0, -1).join('.'));
    if (isPlainObject(parent)) delete parent[parts[parts.length - 1]];
  }
}

/** Reads a dotted flag under `sandbox`. */
function flagGet(sandbox: Record<string, unknown>, flag: SandboxFlag): unknown {
  return getKey(sandbox, flag);
}

function flagSet(sandbox: Record<string, unknown>, flag: SandboxFlag, value: unknown): void {
  const parts = flag.split('.');
  let cur = sandbox;
  for (const part of parts.slice(0, -1)) cur = ensureObject(cur, part);
  cur[parts[parts.length - 1]] = value;
}

/**
 * Puts a flag back to what was there before Robin's first install, only while
 * it still holds Robin's value. Returns whether it changed anything.
 */
function restoreFlag(
  sandbox: Record<string, unknown>,
  flag: SandboxFlag,
  rec: FlagRecord,
): boolean {
  if (flagGet(sandbox, flag) !== rec.set) return false;
  if (rec.hadPrior) {
    flagSet(sandbox, flag, rec.prior);
  } else {
    const parts = flag.split('.');
    const parent = parts.length === 1 ? sandbox : getKey(sandbox, parts.slice(0, -1).join('.'));
    if (isPlainObject(parent)) delete parent[parts[parts.length - 1]];
  }
  return true;
}

/**
 * Merges Robin's sandbox entries into ~/.claude/settings.json (see the section
 * comment). A re-install replaces exactly the entries the sidecar says Robin
 * added; every other key and every entry the user wrote stays as it was. A
 * corrupt settings.json or sidecar throws.
 */
export function installSecretSandbox(opts: SandboxInstallOptions = {}): SandboxInstallResult {
  const home = opts.home ?? homedir();
  const userData = opts.userData ?? resolveUserDataDir();
  const path = settingsPathFor(home);
  const settings = readSettingsValueFree(path);
  assertSandboxShape(settings, path);
  const prev = readSidecar(userData, path);
  const mode: SandboxMode = opts.mode ?? prev?.mode ?? 'open';
  const desired = sandboxDesired(userData, mode, configDirDenies(home, path, mode));
  const roots = userDataRoots(userData);

  const priorSandboxHash = prev?.priorSandboxHash ?? sandboxHash(settings.sandbox);
  const created = new Set(prev?.created ?? []);
  for (const key of CONTAINERS) if (getKey(settings, key) === undefined) created.add(key);

  const added: Record<SandboxList, string[]> = {
    denyRead: [],
    denyWrite: [],
    allowWrite: [],
    deny: [],
    excludedCommands: [],
  };
  const lists: SandboxChange[] = [];
  const kept: string[] = [];
  for (const which of LISTS) {
    const want = new Set(desired[which]);
    const prevAdded = (prev?.added[which] ?? []).filter((e) => typeof e === 'string');
    const stale = prevAdded.filter((e) => !want.has(e));
    // Leave an untouched, absent list absent (excludedCommands now wants nothing).
    if (!want.size && !stale.length) {
      lists.push({ key: LIST_KEYS[which], added: [], removed: [] });
      continue;
    }
    const list = listFor(settings, which);
    // Robin's old entries that are no longer wanted go, but only those of
    // Robin's own shape; wanted ones stay put.
    const removable = stale.filter((e) => robinShaped(which, e, desired, roots));
    for (const e of stale) if (!removable.includes(e) && list.includes(e)) kept.push(e);
    const removed = removeEntries(list, removable);
    const fresh: string[] = [];
    for (const e of desired[which]) {
      if (list.includes(e)) {
        if (prevAdded.includes(e)) added[which].push(e);
        continue;
      }
      list.push(e);
      fresh.push(e);
      added[which].push(e);
    }
    lists.push({ key: LIST_KEYS[which], added: fresh, removed });
  }

  const sandbox = ensureObject(settings, 'sandbox');
  const want = sandboxFlags(mode);
  const flagRecords: Partial<Record<SandboxFlag, FlagRecord>> = {};
  const flags: SandboxFlagChange[] = [];
  for (const flag of ALL_FLAGS) {
    const value = want[flag];
    const before = flagGet(sandbox, flag);
    const rec = prev?.flags[flag];
    if (value === undefined) {
      // Not set in this mode: put back what an earlier install replaced.
      if (rec && restoreFlag(sandbox, flag, rec)) {
        flags.push({ key: `sandbox.${flag}`, before, after: flagGet(sandbox, flag) });
      }
      continue;
    }
    flagRecords[flag] = rec ?? {
      set: value,
      hadPrior: before !== undefined,
      ...(before !== undefined ? { prior: before } : {}),
    };
    if (before !== value) flags.push({ key: `sandbox.${flag}`, before, after: value });
    flagSet(sandbox, flag, value);
  }
  // A mode switch can empty a list or object Robin created (strict drops allowWrite).
  pruneCreated(settings, created, PRUNE_ORDER);

  const sidecarPath = sandboxSidecarPath(userData);
  const result: SandboxInstallResult = {
    path,
    sidecarPath,
    dryRun: opts.dryRun === true,
    mode,
    lists,
    flags,
    flagged: desired.flagged,
    kept,
  };
  if (opts.dryRun) return result;
  // Sidecar first: a crash between the two writes leaves a record that owns
  // entries not yet written (harmless), never written entries nobody owns.
  writeSidecar(userData, {
    version: 1,
    settingsPath: path,
    mode,
    added,
    flags: flagRecords,
    created: CONTAINERS.filter((k) => created.has(k)),
    priorSandboxHash,
  });
  writeSettings(path, settings);
  return result;
}

/**
 * Re-runs `--sandbox` when it is installed for this HOME (after a new
 * delivery), writing only on a change. Returns null when it isn't installed.
 */
export function refreshSecretSandbox(opts: {
  home?: string;
  userData?: string;
}): SandboxInstallResult | null {
  const home = opts.home ?? homedir();
  const userData = opts.userData ?? resolveUserDataDir();
  if (!readSidecar(userData, settingsPathFor(home))) return null;
  const preview = installSecretSandbox({ home, userData, dryRun: true });
  const changed =
    preview.flags.length > 0 || preview.lists.some((c) => c.added.length || c.removed.length);
  return changed ? installSecretSandbox({ home, userData }) : preview;
}

/** Value-free dry-run printout: only the keys `--sandbox` changes, as a diff. */
export function formatSandboxChanges(r: SandboxInstallResult): string[] {
  const out = [
    `${r.path}${r.dryRun ? ' (dry run: nothing written)' : ''}`,
    `ownership record: ${r.sidecarPath}`,
  ];
  out.push(
    `mode: ${r.mode}${r.mode === 'open' ? ' (writes in home bar startup/trust paths, local ports, robin * unsandboxed; --strict-sandbox for none)' : ''}`,
  );
  const show = (v: unknown): string =>
    v === undefined ? '(unset)' : typeof v === 'boolean' ? String(v) : `(a ${typeof v})`;
  for (const f of r.flags) out.push(`~ ${f.key}: ${show(f.before)} -> ${show(f.after)}`);
  for (const c of r.lists) {
    if (!c.added.length && !c.removed.length) continue;
    out.push(`  ${c.key}:`);
    for (const e of c.removed) out.push(`-   ${JSON.stringify(e)}`);
    for (const e of c.added) out.push(`+   ${JSON.stringify(e)}`);
  }
  if (!r.flags.length && r.lists.every((c) => !c.added.length && !c.removed.length)) {
    out.push('(no change)');
  }
  out.push(...flaggedLines(r.flagged));
  for (const e of r.kept) {
    out.push(
      `kept: ${JSON.stringify(e)} (recorded as Robin's but not of Robin's shape; remove by hand if unwanted)`,
    );
  }
  return out;
}

/**
 * One line per protected path with glob or escape characters. Wording claims
 * only what holds: the sandbox entries are written as given and may match
 * more than the path; there is no Read() rule.
 */
export function flaggedLines(list: string[]): string[] {
  return list.map(
    (path) =>
      `FLAGGED: ${JSON.stringify(path)} has glob or escape characters: its sandbox denyRead/denyWrite entries are written as given and may also deny other paths; no Read() rule, so Claude's file tools rely on the PreToolUse guard — rename it`,
  );
}

export interface SandboxUninstallResult {
  path: string;
  removed: boolean;
  unreadable?: boolean;
}

/**
 * Removes only what the sidecar says Robin added, restores the booleans it set
 * (when they still hold Robin's value), drops containers it created that are
 * now empty, and turns `sandbox.enabled` back to its prior state only when no
 * other sandbox config remains. Deletes the sidecar.
 */
export function uninstallSecretSandbox(
  opts: { home?: string; userData?: string } = {},
): SandboxUninstallResult {
  const home = opts.home ?? homedir();
  const userData = opts.userData ?? resolveUserDataDir();
  const path = settingsPathFor(home);
  const sidecar = readSidecar(userData, path);
  if (!sidecar) return { path, removed: false };
  let settings: SettingsShape;
  try {
    settings = readSettings(path);
    assertSandboxShape(settings, path);
  } catch {
    return { path, removed: false, unreadable: true };
  }
  // The set as it is now decides "still wanted"; an unreadable dynamic list
  // falls back to the user-data shape test alone.
  let desired: SandboxDesired;
  try {
    const mode = sidecar.mode ?? 'open';
    desired = sandboxDesired(userData, mode, configDirDenies(home, path, mode));
  } catch {
    desired = {
      denyRead: [],
      denyWrite: [],
      allowWrite: [],
      deny: [],
      excludedCommands: [],
      flagged: [],
    };
  }
  const roots = userDataRoots(userData);
  for (const which of LISTS) {
    const list = getKey(settings, LIST_KEYS[which]);
    const recorded = (sidecar.added[which] ?? []).filter((e) => typeof e === 'string');
    if (Array.isArray(list)) {
      removeEntries(
        list,
        recorded.filter((e) => robinShaped(which, e, desired, roots)),
      );
    }
  }
  const sandbox = isPlainObject(settings.sandbox) ? settings.sandbox : undefined;
  const restore = (flag: SandboxFlag): void => {
    const rec = sidecar.flags[flag];
    if (sandbox && rec) restoreFlag(sandbox, flag, rec);
  };
  for (const flag of ALL_FLAGS) if (flag !== 'enabled') restore(flag);
  const created = new Set(sidecar.created);
  const pruneIfEmpty = (key: string): void => pruneCreated(settings, created, [key]);
  pruneCreated(settings, created, PRUNE_ORDER);
  // `enabled` goes back only when no other sandbox config remains, or what
  // remains is exactly the user's config from before the first install.
  if (
    sandbox &&
    (Object.keys(sandbox).every((k) => k === 'enabled') ||
      sandboxHash(sandbox) === sidecar.priorSandboxHash)
  ) {
    restore('enabled');
  }
  pruneIfEmpty('sandbox');
  writeSettings(path, settings);
  rmSync(sandboxSidecarPath(userData), { force: true });
  return { path, removed: true };
}

/**
 * The system dir holding file-based managed settings: `managed-settings.json`
 * plus an optional `managed-settings.d/` ("Claude Code merges
 * `managed-settings.json` first, then every `*.json` file in the directory in
 * alphabetical order … ignores hidden files and files that don't end in
 * `.json`." — code.claude.com/docs/en/managed-settings). Managed settings
 * outrank the user's, so a policy there can weaken the sandbox.
 */
export const MANAGED_SETTINGS_DIR =
  process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';

/** `dir` and each ancestor up to `/`. */
function ancestors(dir: string): string[] {
  const out: string[] = [];
  for (let d = resolve(dir); ; d = dirname(d)) {
    out.push(d);
    if (dirname(d) === d) return out;
  }
}

/**
 * The main checkout of the git repo holding `dir`, when `dir` is in a linked
 * worktree (Claude Code keeps `settings.local.json` "at the main checkout's
 * root" — code.claude.com/docs/en/settings). The repo root itself is one of
 * `dir`'s ancestors, so only a worktree adds a dir. Null when a `.git` file
 * can't be followed (doubt); [] outside git or in a main checkout.
 */
function mainCheckout(dir: string): string[] | null {
  for (const a of ancestors(dir)) {
    const dotGit = join(a, '.git');
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(dotGit);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return null;
    }
    if (st.isDirectory()) return [];
    if (!st.isFile()) return null;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!m) return null;
    const gitdir = resolve(a, m[1]);
    let common: string;
    try {
      common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim());
    } catch (e) {
      // No commondir: a submodule's own git dir, not a linked worktree.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      return null;
    }
    return [dirname(common)];
  }
  return [];
}

interface OtherSource {
  file: string;
  /** Where a relative sandbox path resolves; undefined when no base is documented. */
  base?: string;
}

/**
 * Settings files other than the user's that Claude Code may read: managed
 * settings (file and drop-ins), and `.claude/settings{,.local}.json` in each
 * project dir, its ancestors (the git root among them) and a worktree's main
 * checkout. Null when a drop-in dir or a `.git` file can't be read.
 */
function otherSettingsSources(
  userSettings: string,
  projectDirs: string[],
  managedDir: string,
): OtherSource[] | null {
  const out = new Map<string, OtherSource>();
  const add = (s: OtherSource): void => {
    if (s.file !== userSettings && !out.has(s.file)) out.set(s.file, s);
  };
  add({ file: join(managedDir, 'managed-settings.json') });
  const dropIns = join(managedDir, 'managed-settings.d');
  let names: string[] = [];
  try {
    names = readdirSync(dropIns);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  for (const n of names.filter((n) => !n.startsWith('.') && n.endsWith('.json')).sort()) {
    add({ file: join(dropIns, n) });
  }
  const roots = new Set<string>();
  for (const d of projectDirs) {
    const main = mainCheckout(d);
    if (main === null) return null;
    for (const r of [d, ...main]) for (const a of ancestors(r)) roots.add(a);
  }
  for (const a of roots) {
    // A relative sandbox path "resolves to the project root when the
    // configuration lives in project settings" (docs: sandboxing).
    add({ file: join(a, '.claude', 'settings.json'), base: a });
    add({ file: join(a, '.claude', 'settings.local.json'), base: a });
  }
  return [...out.values()];
}

/** Paths a sandbox allow list must not reach: read-protected, and write-protected. */
interface Protected {
  read: string[];
  write: string[];
}

const fold = (p: string): string => (process.platform === 'darwin' ? p.toLowerCase() : p);

/**
 * Whether a sandbox `allowRead`/`allowWrite` entry reaches a protected path:
 * equals it, sits under it, or (with `contains`) holds it. `~/` resolves in
 * HOME, a relative path at `base` (no base: doubt), and a glob is taken as
 * its literal parent dir, holding whatever it might match. Compared in both
 * logical and realpath forms, case-folded on darwin. A non-string is doubt.
 */
function allowReaches(
  entry: unknown,
  base: string | undefined,
  home: string,
  targets: string[],
  contains: boolean,
): boolean {
  if (typeof entry !== 'string' || entry === '') return true;
  let p = entry;
  if (p === '~' || p.startsWith('~/')) p = join(home, p.slice(1));
  else if (!p.startsWith('/')) {
    if (base === undefined) return true;
    p = join(base, p);
  }
  let holds = contains;
  const g = p.search(/[*?[\]{}]/);
  if (g >= 0) {
    p = p.slice(0, p.lastIndexOf('/', g) + 1) || '/';
    holds = true;
  }
  const forms = new Set([resolve(p)]);
  const real = tryRealpathOrParent(resolve(p));
  if (real) forms.add(real);
  const under = (x: string, d: string): boolean => d === '/' || isUnder(x, d);
  for (const raw of forms) {
    const c = fold(raw);
    for (const t of targets) {
      const f = fold(t);
      if (under(c, f) || (holds && under(f, c))) return true;
    }
  }
  return false;
}

/**
 * Whether a parsed settings file (not the user's) could weaken the sandbox:
 * it turns it off, re-allows the unsandboxed retry, drops fail-if-unavailable,
 * turns filesystem isolation off, opens a protected path through
 * `allowRead`/`allowWrite`, or excludes a command other than `robin *`. A
 * shape Claude Code would reject counts as weakening too.
 */
function weakens(s: unknown, base: string | undefined, home: string, prot: Protected): boolean {
  if (!isPlainObject(s)) return true;
  const sandbox = s.sandbox;
  if (sandbox === undefined) return false;
  if (!isPlainObject(sandbox)) return true;
  if (sandbox.enabled === false) return true;
  if (sandbox.allowUnsandboxedCommands === true) return true;
  if (sandbox.failIfUnavailable === false) return true;
  const fs = sandbox.filesystem;
  if (fs !== undefined) {
    if (!isPlainObject(fs) || fs.disabled === true) return true;
    for (const [key, targets] of [
      ['allowRead', prot.read],
      ['allowWrite', prot.write],
    ] as const) {
      const list = fs[key];
      if (list === undefined) continue;
      if (!Array.isArray(list)) return true;
      if (list.some((e) => allowReaches(e, base, home, targets, true))) return true;
    }
  }
  const ex = sandbox.excludedCommands;
  if (ex === undefined) return false;
  return !Array.isArray(ex) || ex.some((e) => !SANDBOX_EXCLUDED_COMMANDS.includes(e));
}

/**
 * The guard's relax check: the OS sandbox is installed and healthy for this
 * user settings file (`CLAUDE_CONFIG_DIR` honoured), so sandboxed Bash can't
 * read any protected path. All must hold:
 * - the sidecar exists and is a record for this settings file;
 * - settings.json has `sandbox.enabled: true`, `allowUnsandboxedCommands:
 *   false`, `failIfUnavailable: true` and filesystem isolation on;
 * - its `denyRead` holds every path of the current protected set, and its
 *   `denyWrite` every entry the install writes (protected paths, the host
 *   cache, and in open mode the startup paths and a moved config dir);
 * - its own `allowRead`/`allowWrite` don't re-open a protected path (equal
 *   or under it: `allowWrite ["~/"]` is the open mode's own entry);
 * - no managed, drop-in, project or local settings file weakens it
 *   (`weakens`), fails to read, or fails to parse.
 * Returns the commands that still run unsandboxed (they stay strict), or null
 * on any doubt. Reads each file once; never throws.
 */
export function verifiedSecretSandbox(opts: {
  home?: string;
  userData: string;
  /** The guard's already-loaded set, to skip a second load. */
  protectedPaths?: ProtectedPaths;
  /** Project dirs (`CLAUDE_PROJECT_DIR`, the call's cwd) whose settings could override. */
  projectDirs?: string[];
  /** Override the managed settings dir (tests). */
  managedDir?: string;
}): OsSandbox | null {
  try {
    const home = opts.home ?? homedir();
    const path = settingsPathFor(home);
    const sidecar = readSidecar(opts.userData, path);
    if (!sidecar) return null;
    const settings = readSettings(path);
    if (!isPlainObject(settings)) return null;
    if (getKey(settings, 'sandbox.enabled') !== true) return null;
    if (getKey(settings, 'sandbox.allowUnsandboxedCommands') !== false) return null;
    if (getKey(settings, 'sandbox.failIfUnavailable') !== true) return null;
    if (getKey(settings, 'sandbox.filesystem.disabled') === true) return null;
    const denyRead = getKey(settings, 'sandbox.filesystem.denyRead');
    const denyWrite = getKey(settings, 'sandbox.filesystem.denyWrite');
    if (!Array.isArray(denyRead) || !Array.isArray(denyWrite)) return null;
    const { dirs, files, writeOnly } = sandboxProtectedPaths(opts.userData, opts.protectedPaths);
    const prot: Protected = {
      read: [...dirs, ...files],
      write: [...dirs, ...files, ...writeOnly],
    };
    const liveRead = new Set(denyRead);
    if (!prot.read.every((p) => liveRead.has(p))) return null;
    const mode = sidecar.mode ?? 'open';
    const wantWrite = [
      ...prot.write,
      ...(mode === 'open' ? OPEN_DENY_WRITE : []),
      ...configDirDenies(home, path, mode),
    ];
    const liveWrite = new Set(denyWrite);
    if (!wantWrite.every((p) => liveWrite.has(p))) return null;
    // The user's own allow lists: a narrower allow re-opens a denied path.
    const userBase = dirname(path);
    for (const [key, targets] of [
      ['allowRead', prot.read],
      ['allowWrite', prot.write],
    ] as const) {
      const list = getKey(settings, `sandbox.filesystem.${key}`);
      if (list === undefined) continue;
      if (!Array.isArray(list)) return null;
      if (list.some((e) => allowReaches(e, userBase, home, targets, false))) return null;
    }
    const ex = getKey(settings, 'sandbox.excludedCommands') ?? [];
    if (!Array.isArray(ex) || !ex.every((e) => typeof e === 'string')) return null;
    const sources = otherSettingsSources(
      path,
      opts.projectDirs ?? [],
      opts.managedDir ?? MANAGED_SETTINGS_DIR,
    );
    if (sources === null) return null;
    const extra: string[] = [];
    for (const src of sources) {
      let raw: string;
      try {
        raw = readFileSync(src.file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return null;
      }
      let s: unknown;
      try {
        s = JSON.parse(raw);
      } catch {
        return null;
      }
      if (weakens(s, src.base, home, prot)) return null;
      const more = getKey(s as Record<string, unknown>, 'sandbox.excludedCommands');
      if (Array.isArray(more)) extra.push(...(more as string[]));
    }
    return { excludedCommands: [...new Set([...ex, ...extra])] };
  } catch {
    return null;
  }
}

/**
 * Doctor check: problems with an installed `--sandbox` (null when it isn't
 * installed for this HOME). Flags protected paths missing from the live
 * denyRead / Read-deny lists (a new delivery, an edited redact list), Robin
 * entries that no longer match a protected path, and switched-off booleans.
 * Messages carry counts and keys, never values.
 */
export function secretSandboxProblems(opts: { home?: string; userData: string }): string[] | null {
  const home = opts.home ?? homedir();
  let path: string;
  try {
    path = settingsPathFor(home);
  } catch (e) {
    return [(e as Error).message];
  }
  let sidecar: SandboxSidecar | null;
  try {
    sidecar = readSidecar(opts.userData, path);
  } catch (e) {
    return [(e as Error).message];
  }
  if (!sidecar) return null;
  let settings: SettingsShape;
  try {
    settings = readSettings(path);
  } catch {
    return [`${path} is not valid JSON, so the sandbox rules can't be checked`];
  }
  const mode = sidecar.mode ?? 'open';
  let desired: SandboxDesired;
  try {
    desired = sandboxDesired(opts.userData, mode, configDirDenies(home, path, mode));
  } catch (e) {
    return [(e as Error).message];
  }
  const roots = userDataRoots(opts.userData);
  const problems: string[] = [];
  let missing = 0;
  let stale = 0;
  for (const which of LISTS) {
    const live = getKey(settings, LIST_KEYS[which]);
    const liveList = Array.isArray(live) ? live : [];
    const want = new Set(desired[which]);
    missing += desired[which].filter((e) => !liveList.includes(e)).length;
    stale += (sidecar.added[which] ?? []).filter(
      (e) =>
        typeof e === 'string' &&
        !want.has(e) &&
        liveList.includes(e) &&
        robinShaped(which, e, desired, roots),
    ).length;
  }
  problems.push(...flaggedLines(desired.flagged));
  if (missing || stale) {
    problems.push(
      `sandbox deny rules in ${path} differ from the protected secret paths (${missing} missing, ${stale} stale) — ${SANDBOX_FIX_HINT}`,
    );
  }
  for (const [flag, value] of Object.entries(sandboxFlags(mode))) {
    if (getKey(settings, `sandbox.${flag}`) !== value) {
      problems.push(`sandbox.${flag} in ${path} is not ${value} — ${SANDBOX_FIX_HINT}`);
    }
  }
  return problems;
}
