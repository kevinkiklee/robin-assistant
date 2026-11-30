// Wires the secret guard (PreToolUse) and redaction (PostToolUse) hooks into
// ~/.claude/settings.json for every interactive Claude session on this Mac.
// Same signature-substring find/replace as lib/claude-hooks/install.ts, minus
// its `|| true` (these hooks must not fail open). Robin's own Agent SDK
// sessions (system/agent/sdk.ts) don't load user settings, so they get neither
// hook; they are bounded by runAgent's tool allowlist and sandbox instead.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveUserDataDir } from '../paths.ts';
import { loadProtectedPaths, tryRealpathOrParent } from './hooks/guard-paths.ts';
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
/** Shell `case` patterns that trigger Node outside an open blind window (pure shell, zero forks). */
export const GUARD_FASTPATH_PATTERNS = `*'robin secret arm'*|*'[REDACTED-SECRET]'*|*'"Read"'*|*'"read_file"'*|*'"view_file"'*|*'"Grep"'*|*'"grep_search"'*|*'"NotebookRead"'*|*'"Write"'*|*'"write_file"'*|*'"write_to_file"'*|*'.env'*|*'.ENV'*|*'"env"'*|*'"env '*|*' env'*|*';env'*|*'|env'*|*'&env'*|*'/env'*|*'cat '*|*'head '*|*'tail '*|*'node -e'*|*'node -p'*|*'node --eval'*|*'node --print'*|*'python3 -c'*|*'python -c'*|*'vault'*|*'secret'*|*'SECRET'*|*'token'*|*'TOKEN'*|*'pbpaste'*|*'PBPASTE'*|*'clipboard'*|*'pasteboard'*|*'osascript'*|*'OSASCRIPT'*|*'printenv'*|*'PRINTENV'*|*'key'*|*'KEY'*|*'cred'*|*'auth'*|*'password'*|*'netrc'*|*'cloudflare'*`;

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

function settingsPathFor(home: string): string {
  return join(home, '.claude', 'settings.json');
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
// fail-if-unavailable, a denyRead entry and a `Read(...)` deny rule per
// protected secret path, and Robin's own CLI in `excludedCommands` (it loads
// the secrets `.env`). Settings arrays hold plain strings and the settings
// schema may reject unknown keys, so ownership lives in a sidecar under
// `state/runtime/`: exactly the entries Robin added, the booleans it set (with
// what was there before) and the containers it created.

export const SANDBOX_FIX_HINT = 'run robin secret install --sandbox';

type SandboxFlag = 'enabled' | 'allowUnsandboxedCommands' | 'failIfUnavailable';

/** The booleans `--sandbox` sets. `enabled` is restored last on uninstall. */
export const SANDBOX_FLAGS: Readonly<Record<SandboxFlag, boolean>> = {
  enabled: true,
  allowUnsandboxedCommands: false,
  failIfUnavailable: true,
};

type SandboxList = 'denyRead' | 'deny' | 'excludedCommands';

/** Where each list lives in settings.json, as the dry run prints it. */
const LIST_KEYS: Readonly<Record<SandboxList, string>> = {
  denyRead: 'sandbox.filesystem.denyRead',
  deny: 'permissions.deny',
  excludedCommands: 'sandbox.excludedCommands',
};

const CONTAINERS = [
  'sandbox',
  'sandbox.filesystem',
  'sandbox.filesystem.denyRead',
  'sandbox.excludedCommands',
  'permissions',
  'permissions.deny',
] as const;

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
  /** Compiled CLI root the `node …/surfaces/cli/index.js` exclusion points at. */
  distRoot: string;
  /** Exactly the entries Robin added (absent before it), per list. */
  added: Record<SandboxList, string[]>;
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
  deny: string[];
  excludedCommands: string[];
  /** Protected paths with no `Read(...)` rule (a character the rule syntax can't hold). */
  skippedRules: string[];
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
  after: boolean;
}

export interface SandboxInstallResult {
  path: string;
  sidecarPath: string;
  dryRun: boolean;
  lists: SandboxChange[];
  flags: SandboxFlagChange[];
  skippedRules: string[];
}

export function sandboxSidecarPath(userData: string): string {
  return join(userData, 'state', 'runtime', 'secret-sandbox.json');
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
 */
export function sandboxProtectedPaths(userData: string): { dirs: string[]; files: string[] } {
  const sp = secretsPaths(userData);
  const pp = loadProtectedPaths(sp);
  if (pp.dynamicDegraded) {
    throw new Error(
      `secret sandbox: ${sp.deliveries} or the redact file list is unreadable, so the protected set is incomplete; fix it, then ${SANDBOX_FIX_HINT}`,
    );
  }
  const files = new Set(pp.exact);
  for (const f of [sp.deliveries, sp.window, sp.armSession, sp.op]) {
    files.add(resolve(f));
    const real = tryRealpathOrParent(f);
    if (real) files.add(real);
  }
  const dropFolded = (set: Set<string>, all: Set<string>): string[] =>
    [...set].filter(
      (p) =>
        process.platform !== 'darwin' ||
        p !== p.toLowerCase() ||
        ![...all].some((o) => o !== p && o.toLowerCase() === p),
    );
  const all = new Set([...files, ...pp.dirs]);
  const dirList = dropFolded(pp.dirs, all);
  const dirs = dirList.filter((d) => !dirList.some((o) => o !== d && isUnder(d, o))).sort();
  const fileList = dropFolded(files, all)
    .filter((f) => !dirs.some((d) => isUnder(f, d)))
    .sort();
  return { dirs, files: fileList };
}

/** A path the `Read(...)` rule syntax can't hold literally (glob, escape, parens, edge space). */
const RULE_UNSAFE = /[()*?[\]\\\n\r]|^\s|\s$/;

/** What `--sandbox` wants in settings.json for this user-data and dist root. */
export function sandboxDesired(userData: string, distRoot: string): SandboxDesired {
  if (/[\n\r]/.test(distRoot)) throw new Error('secret sandbox: distRoot contains a newline');
  const { dirs, files } = sandboxProtectedPaths(userData);
  const skippedRules: string[] = [];
  const deny: string[] = [];
  for (const [p, rule] of [
    ...dirs.map((d) => [d, `Read(/${d}/**)`]),
    ...files.map((f) => [f, `Read(/${f})`]),
  ]) {
    if (RULE_UNSAFE.test(p)) skippedRules.push(p);
    else deny.push(rule);
  }
  return {
    denyRead: [...dirs, ...files],
    deny,
    excludedCommands: ['robin *', `node ${distRoot}/surfaces/cli/index.js *`],
    skippedRules,
  };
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
      key.endsWith('denyRead') || key.endsWith('excludedCommands') || key === 'permissions.deny';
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
  if (!Array.isArray(fs.denyRead)) fs.denyRead = [];
  return fs.denyRead as unknown[];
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
  if (parsed?.version !== 1 || !isPlainObject(parsed.added)) {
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
  distRoot?: string;
  /** Compute and report the change; write nothing. */
  dryRun?: boolean;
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
  const distRoot = opts.distRoot ?? prev?.distRoot ?? defaultDistRoot();
  const desired = sandboxDesired(userData, distRoot);

  const priorSandboxHash = prev?.priorSandboxHash ?? sandboxHash(settings.sandbox);
  const created = new Set(prev?.created ?? []);
  for (const key of CONTAINERS) if (getKey(settings, key) === undefined) created.add(key);

  const added: Record<SandboxList, string[]> = { denyRead: [], deny: [], excludedCommands: [] };
  const lists: SandboxChange[] = [];
  for (const which of ['denyRead', 'deny', 'excludedCommands'] as const) {
    const want = new Set(desired[which]);
    const list = listFor(settings, which);
    const prevAdded = prev?.added[which] ?? [];
    // Robin's old entries that are no longer wanted go; wanted ones stay put.
    const removed = removeEntries(
      list,
      prevAdded.filter((e) => !want.has(e)),
    );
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
  const flagRecords: Partial<Record<SandboxFlag, FlagRecord>> = {};
  const flags: SandboxFlagChange[] = [];
  for (const [flag, value] of Object.entries(SANDBOX_FLAGS) as [SandboxFlag, boolean][]) {
    const before = sandbox[flag];
    flagRecords[flag] = prev?.flags[flag] ?? {
      set: value,
      hadPrior: Object.hasOwn(sandbox, flag),
      ...(Object.hasOwn(sandbox, flag) ? { prior: before } : {}),
    };
    if (before !== value) flags.push({ key: `sandbox.${flag}`, before, after: value });
    sandbox[flag] = value;
  }

  const sidecarPath = sandboxSidecarPath(userData);
  const result: SandboxInstallResult = {
    path,
    sidecarPath,
    dryRun: opts.dryRun === true,
    lists,
    flags,
    skippedRules: desired.skippedRules,
  };
  if (opts.dryRun) return result;
  // Sidecar first: a crash between the two writes leaves a record that owns
  // entries not yet written (harmless), never written entries nobody owns.
  writeSidecar(userData, {
    version: 1,
    settingsPath: path,
    distRoot,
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
 * delivery), keeping the recorded dist root. Returns null when it isn't.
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
  const show = (v: unknown): string =>
    v === undefined ? '(unset)' : typeof v === 'boolean' ? String(v) : `(a ${typeof v})`;
  for (const f of r.flags) out.push(`~ ${f.key}: ${show(f.before)} -> ${f.after}`);
  for (const c of r.lists) {
    if (!c.added.length && !c.removed.length) continue;
    out.push(`  ${c.key}:`);
    for (const e of c.removed) out.push(`-   ${JSON.stringify(e)}`);
    for (const e of c.added) out.push(`+   ${JSON.stringify(e)}`);
  }
  if (!r.flags.length && r.lists.every((c) => !c.added.length && !c.removed.length)) {
    out.push('(no change)');
  }
  for (const p of r.skippedRules) {
    out.push(
      `note: no Read() rule for ${JSON.stringify(p)} (unsafe characters); denyRead still covers it`,
    );
  }
  return out;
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
  for (const which of ['denyRead', 'deny', 'excludedCommands'] as const) {
    const list = getKey(settings, LIST_KEYS[which]);
    if (Array.isArray(list)) removeEntries(list, sidecar.added[which] ?? []);
  }
  const sandbox = isPlainObject(settings.sandbox) ? settings.sandbox : undefined;
  const restore = (flag: SandboxFlag): void => {
    const rec = sidecar.flags[flag];
    if (!sandbox || !rec || sandbox[flag] !== rec.set) return;
    if (rec.hadPrior) sandbox[flag] = rec.prior;
    else delete sandbox[flag];
  };
  restore('allowUnsandboxedCommands');
  restore('failIfUnavailable');
  const created = new Set(sidecar.created);
  const pruneIfEmpty = (key: string): void => {
    if (!created.has(key)) return;
    const v = getKey(settings, key);
    const empty = Array.isArray(v) ? v.length === 0 : isPlainObject(v) && !Object.keys(v).length;
    if (!empty) return;
    const parts = key.split('.');
    const parent = parts.length === 1 ? settings : getKey(settings, parts.slice(0, -1).join('.'));
    if (isPlainObject(parent)) delete parent[parts[parts.length - 1]];
  };
  for (const key of [
    'sandbox.filesystem.denyRead',
    'sandbox.filesystem',
    'sandbox.excludedCommands',
    'permissions.deny',
    'permissions',
  ]) {
    pruneIfEmpty(key);
  }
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
 * Doctor check: problems with an installed `--sandbox` (null when it isn't
 * installed for this HOME). Flags protected paths missing from the live
 * denyRead / Read-deny lists (a new delivery, an edited redact list), Robin
 * entries that no longer match a protected path, and switched-off booleans.
 * Messages carry counts and keys, never values.
 */
export function secretSandboxProblems(opts: { home?: string; userData: string }): string[] | null {
  const path = settingsPathFor(opts.home ?? homedir());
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
  let desired: SandboxDesired;
  try {
    desired = sandboxDesired(opts.userData, sidecar.distRoot);
  } catch (e) {
    return [(e as Error).message];
  }
  const problems: string[] = [];
  let missing = 0;
  let stale = 0;
  for (const which of ['denyRead', 'deny', 'excludedCommands'] as const) {
    const live = getKey(settings, LIST_KEYS[which]);
    const liveList = Array.isArray(live) ? live : [];
    const want = new Set(desired[which]);
    missing += desired[which].filter((e) => !liveList.includes(e)).length;
    stale += (sidecar.added[which] ?? []).filter(
      (e) => !want.has(e) && liveList.includes(e),
    ).length;
  }
  if (missing || stale) {
    problems.push(
      `sandbox read-deny rules in ${path} differ from the protected secret paths (${missing} missing, ${stale} stale) — ${SANDBOX_FIX_HINT}`,
    );
  }
  for (const [flag, value] of Object.entries(SANDBOX_FLAGS) as [SandboxFlag, boolean][]) {
    if (getKey(settings, `sandbox.${flag}`) !== value) {
      problems.push(`sandbox.${flag} in ${path} is not ${value} — ${SANDBOX_FIX_HINT}`);
    }
  }
  return problems;
}
