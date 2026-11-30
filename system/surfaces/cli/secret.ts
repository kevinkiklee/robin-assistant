// `robin secret …` — the agent-facing key manager. Everything printed here is
// read by an AI agent, so no path prints a key value: fingerprints only.

import { spawn as spawnStream, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  installAgySecretHooks,
  resolveClients,
  uninstallAgySecretHooks,
} from '../../lib/agy-plugin/install.ts';
import {
  type ClipboardIO,
  hashText,
  macClipboard,
  takeFreshCopy,
  waitForFreshCopy,
} from '../../lib/secrets/clipboard.ts';
import {
  addDelivery,
  checkIgnored,
  type DeliveryTarget,
  deliverFileTarget,
  deliverToEnvLocal,
  pruneMissing,
  readDeliveries,
  redeliverFileTargets,
  runExec,
  runPipe,
} from '../../lib/secrets/deliveries.ts';
import { readEnvFile } from '../../lib/secrets/env-file.ts';
import { refreshSecretSandbox, SANDBOX_FIX_HINT } from '../../lib/secrets/install.ts';
import { type ExecFn, MAC_TOOLS, realExec, TOOL_ENV } from '../../lib/secrets/mac-tools.ts';
import { googleIntegrationFor } from '../../lib/secrets/recipes/google.ts';
import { buildBlindScripts, getRecipe, type Recipe } from '../../lib/secrets/recipes/index.ts';
import {
  appendLog,
  assertNameAllowed,
  defaultShape,
  findShadowing,
  fingerprint,
  getMaster,
  importRobinEnv,
  secretsPaths,
  setMaster,
} from '../../lib/secrets/store.ts';
import {
  clearOp,
  closeWindow,
  isExpired,
  readOp,
  readWindow,
  removeWindowScripts,
  type SecretOp,
  type SecretWindow,
  takeArmSession,
  updateWindow,
  writeOp,
  writeWindow,
} from '../../lib/secrets/window.ts';

type GitFn = NonNullable<Parameters<typeof checkIgnored>[1]>;
export type ExecFileFn = (
  bin: string,
  args: string[],
) => { status: number | null; stdout: string; stderr: string };

export interface SecretDeps {
  userData: string;
  clipboard: ClipboardIO;
  env: NodeJS.ProcessEnv;
  /** Undefined → `launchctl getenv` (store.ts default). */
  launchctlGetenv?: (name: string) => string | undefined;
  /** Undefined → real git (deliveries.ts default). */
  git?: GitFn;
  spawn: typeof spawnSync;
  /** Streaming spawn for `exec`, whose output is piped through the redactor. */
  spawnStream: typeof spawnStream;
  /** Direct argv execution (never shell) for CLI-first `mint` recipes. */
  execFile: ExecFileFn;
  now: () => Date;
  out: (s: string) => void;
  restartDaemon: (userData: string) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  readStdin: () => Promise<string>;
  /** Operator-bound yes/no (macOS dialog). True only for an explicit "Send". */
  confirm: (title: string, body: string) => boolean;
  /** HOME whose ~/.claude gets the hooks and rule file (`install`/`uninstall`). */
  home: string;
  /** Compiled hooks root for `install`; undefined → this repo's dist/. */
  distRoot?: string;
}

const WINDOW_MS = 120_000;
const WAIT_MS = 120_000;
const POLL_MS = 1_000;
const OP_STALE_MS = 60 * 60_000;
const WAIT_HINT = '— give the Bash call a timeout of at least 150000 ms';
const ALREADY_OPEN = 'A secret window is already open; run `robin secret abort` first.';

const USAGE = `usage: robin secret <command>
  begin <provider> <NAME> [--rotate|--get] [--to <path> [--as VAR]] [--client claude|agy] [--project <id>] [--api-target <svc>...]
  arm --tab <id>
  set <NAME> [--from-clipboard | --wait | --stdin] [--to <path> [--as VAR]]
  mint <provider> <NAME> [--project <id>] [--api-target <svc>...] [--to <path> [--as VAR]]
  check <path>
  abort
  list
  exec <NAME>... -- <cmd…>        (output redaction is best-effort: raw, base64, URL, hex,
                                  reversed and upper-case copies and 12+ character runs only;
                                  never use exec to send a key to an outside service, use pipe)
  pipe <NAME> -- <cmd…>          (a dialog asks the operator first)
  deliver <NAME>
  deliveries [--prune]
  restart
  log [--limit N]
  import
  install | uninstall [--client claude|agy|all]  (hooks + global rule file)
  install --sandbox [--dry-run]   (also Claude Code's OS sandbox: reads and writes of every protected secret
                                  path denied; writes elsewhere in home (bar startup files, LaunchAgents,
                                  ~/.claude, git config, ~/.local/bin) and local ports allowed; robin * unsandboxed)
  install --strict-sandbox [--dry-run]  (no home writes, no local ports, no exclusions)
  uninstall --sandbox             (removes only Robin's sandbox and Read-deny entries)`;

/** Ends the command with an exit code and a (value-free) message. */
class CliExit extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

interface Ctx {
  d: SecretDeps;
  /** Every key value this run has held, scrubbed from any error text. */
  values: string[];
}

interface Parsed {
  pos: string[];
  flags: Map<string, string | true>;
  multi: Map<string, string[]>;
  /** Argv after a bare `--`, if one was given. */
  rest?: string[];
}

const VALUE_FLAGS = new Set(['to', 'as', 'tab', 'limit', 'client', 'project', 'api-target']);
const MULTI_FLAGS = new Set(['api-target']);

function parse(args: string[], allowed: string[]): Parsed {
  const sep = args.indexOf('--');
  const head = sep === -1 ? args : args.slice(0, sep);
  const out: Parsed = { pos: [], flags: new Map(), multi: new Map() };
  if (sep !== -1) out.rest = args.slice(sep + 1);
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    if (!a.startsWith('--')) {
      out.pos.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = a.slice(2, eq === -1 ? undefined : eq);
    if (!allowed.includes(key)) throw new CliExit(2, `unknown option --${key}\n${USAGE}`);
    if (VALUE_FLAGS.has(key)) {
      const v = eq === -1 ? head[++i] : a.slice(eq + 1);
      if (v === undefined || v === '') throw new CliExit(2, `--${key} needs a value\n${USAGE}`);
      out.flags.set(key, v);
      if (MULTI_FLAGS.has(key)) {
        out.multi.set(key, [...(out.multi.get(key) ?? []), v]);
      }
    } else {
      out.flags.set(key, true);
    }
  }
  return out;
}

function flag(p: Parsed, key: string): string | undefined {
  const v = p.flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function multiFlag(p: Parsed, key: string): string[] {
  return p.multi.get(key) ?? [];
}

function allowName(name: string | undefined): string {
  if (!name) throw new CliExit(2, USAGE);
  try {
    assertNameAllowed(name);
  } catch (err) {
    throw new CliExit(2, (err as Error).message);
  }
  return name;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function ymd(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function hms(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** The key's name in the provider's dashboard: `robin-<name>-<YYYYMMDD>`. */
export function dashboardKeyName(name: string, date: Date): string {
  return `robin-${name.toLowerCase().replace(/_/g, '-')}-${ymd(date)}`;
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
}

function normalize(t: DeliveryTarget): DeliveryTarget {
  return t.kind === 'env-local' || t.kind === 'secret-file'
    ? { ...t, path: resolve(expandHome(t.path)) }
    : t;
}

function sameTarget(a: DeliveryTarget, b: DeliveryTarget): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function uniqueTargets(ts: DeliveryTarget[]): DeliveryTarget[] {
  const out: DeliveryTarget[] = [];
  for (const t of ts.map(normalize)) if (!out.some((x) => sameTarget(x, t))) out.push(t);
  return out;
}

function toTarget(p: Parsed, name: string): DeliveryTarget | undefined {
  const to = flag(p, 'to');
  const as = flag(p, 'as');
  if (as !== undefined && to === undefined) throw new CliExit(2, `--as needs --to\n${USAGE}`);
  if (to === undefined) return undefined;
  const v = as ?? name;
  if (as !== undefined) allowName(as);
  return { kind: 'env-local', path: resolve(expandHome(to)), var: v };
}

function describe(t: DeliveryTarget): string {
  switch (t.kind) {
    case 'robin-env':
      return `Robin .env ${t.var}`;
    case 'env-local':
      return `${t.path} (${t.var})`;
    case 'secret-file':
      return t.path;
    case 'pipe':
      return `pipe: ${t.argv.join(' ')}`;
  }
}

/** Where a target lives, for missing/failed lines. */
function where(t: DeliveryTarget): string {
  switch (t.kind) {
    case 'robin-env':
      return `Robin .env ${t.var}`;
    case 'env-local':
    case 'secret-file':
      return t.path;
    case 'pipe':
      return t.argv.join(' ');
  }
}

function refuseUnignored(ctx: Ctx, targets: DeliveryTarget[]): void {
  for (const t of targets) {
    if (t.kind === 'env-local' && checkIgnored(t.path, ctx.d.git) === 'not-ignored') {
      throw new CliExit(2, `refused: ${t.path} is not gitignored; add it to .gitignore first.`);
    }
  }
}

/** Where an existing definition would override what `t` delivers, or null. */
function shadowOf(ctx: Ctx, t: DeliveryTarget): string | null {
  if (t.kind !== 'robin-env' && t.kind !== 'env-local') return null;
  return findShadowing(t.var, {
    env: ctx.d.env,
    launchctlGetenv: ctx.d.launchctlGetenv,
    daemonEnvPath: secretsPaths(ctx.d.userData).daemonEnv,
    target: t.kind,
  });
}

function refuseShadowed(ctx: Ctx, targets: DeliveryTarget[]): void {
  for (const t of targets) {
    const loc = shadowOf(ctx, t);
    if (loc && (t.kind === 'robin-env' || t.kind === 'env-local')) {
      throw new CliExit(
        2,
        `refused: ${t.var} is also defined in the ${loc}, which would override the delivered value. Remove it there, then re-run.`,
      );
    }
  }
}

/** A window file that exists but can't be parsed still counts as open. */
function windowExists(userData: string): boolean {
  try {
    return readWindow(userData) !== null;
  } catch {
    return true;
  }
}

function liveKeyWarning(provider: string, name: string, date: Date): string {
  return `A ${provider} key named ${dashboardKeyName(name, date)} may be live and unsaved — tell the operator.`;
}

function opDate(op: SecretOp | null, now: Date): Date {
  const d = op ? new Date(op.startedAt) : now;
  return Number.isNaN(d.getTime()) ? now : d;
}

/** Unparseable startedAt counts as stale. */
function opStale(op: SecretOp, now: Date): boolean {
  const t = new Date(op.startedAt).getTime();
  return Number.isNaN(t) || now.getTime() - t > OP_STALE_MS;
}

// ── begin ────────────────────────────────────────────────────────────────

type BeginClient = 'claude' | 'agy' | undefined;

function detectBeginClient(explicit: string | undefined, env: NodeJS.ProcessEnv): BeginClient {
  if (explicit !== undefined) {
    if (explicit === 'claude' || explicit === 'agy') return explicit;
    throw new CliExit(2, `invalid --client ${JSON.stringify(explicit)} (expected claude or agy)`);
  }
  const hasAgy = Object.keys(env).some(
    (k) => k.startsWith('ANTIGRAVITY_') || k === 'GEMINI_CLI' || k === 'AGY_SESSION_ID',
  );
  const hasClaude = Boolean(env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT);
  if (hasAgy && !hasClaude) return 'agy';
  if (hasClaude && !hasAgy) return 'claude';
  return undefined;
}

const ROTATE_CREATE_REVOKE =
  'At the revoke step, list the dashboard\'s key NAMES (never values) and ask the operator which to revoke, or "keep".';

function approvalLine(recipe: Recipe | undefined, mode: SecretOp['mode']): string {
  if (mode === 'get') return 'approval: none (re-read only — no OK pause)';
  if (!recipe) {
    return 'approval: check the form — auto-create free/non-billing keys without pausing; pause for OK only if paid/usage-billed or rolling/revoking an existing key';
  }
  const isRoll = mode === 'rotate' && recipe.rotate === 'roll';
  if (recipe.billing === 'paid' || isRoll) {
    return 'approval: pause for operator OK before creating/rolling (paid/billing key or destructive roll)';
  }
  return 'approval: auto-create without pausing for OK (free key; pause only for login/2FA/CAPTCHA or revoking an old key)';
}

export function beginLines(a: {
  recipe: Recipe | undefined;
  provider: string;
  name: string;
  mode: SecretOp['mode'];
  targets: DeliveryTarget[];
  now: Date;
  client?: BeginClient;
  cliMintReady?: { binary: string; project?: string; apiTargets?: string[]; mintCmd: string };
}): string[] {
  const { recipe, provider, name, mode, targets, now, client, cliMintReady } = a;
  const keyName = dashboardKeyName(name, now);
  const delivers = `delivers to: vault${targets.map((t) => `; ${describe(t)}`).join('')}`;

  if (recipe?.rotate === 'oauth') {
    const integration =
      (recipe.provider === 'google' ? googleIntegrationFor(name) : undefined) ??
      recipe.oauthIntegration ??
      provider;
    return [
      `${provider} · ${mode} · ${name}`,
      ...recipe.steps.map((s) => s.replace('<integration>', integration)),
    ];
  }

  const head = recipe
    ? `${provider} · ${mode} · ${name}`
    : `${provider} · universal${mode === 'manual' ? '' : ` ${mode}`} · ${name}`;
  const lines = [head];
  if (recipe) {
    lines.push(`url: ${recipe.startUrl}`);
    lines.push('steps:');
    recipe.steps.forEach((s, i) => {
      lines.push(`  ${i + 1}. ${s}`);
    });
  } else {
    lines.push(
      `No hardcoded recipe for ${provider} — universal blind capture scripts are armed automatically.`,
    );
  }
  if (mode !== 'get') lines.push(`dashboard key name: ${keyName}`);
  lines.push(delivers);
  lines.push(approvalLine(recipe, mode));

  if (cliMintReady) {
    lines.push(
      `cli-first: ${cliMintReady.binary} is authenticated (project: ${cliMintReady.project ?? 'default'}${cliMintReady.apiTargets?.length ? `; api-targets: ${cliMintReady.apiTargets.join(', ')}` : ''})`,
    );
    lines.push(
      `next (CLI-first): run \`${cliMintReady.mintCmd}\` directly — its 1-click macOS dialog IS the operator OK (do not double-prompt in chat).`,
    );
  }

  const bundle = buildBlindScripts(recipe);
  // Print inline scripts for every client:
  // - claude uses `javascript_tool` with the IIFE text
  // - agy uses `evaluate_script({ pageId, function })` with the arrow-function text
  //   (works in EVERY project; `sourcePath` is refused by the guard, since a file
  //   could change between the guard's hash and the MCP server's read).
  if (client === 'agy') {
    const agyScripts: [string, string | undefined][] = [
      ['precheck', bundle.files['precheck.js']],
      ['baseline', bundle.files['baseline.js']],
      ['copyNow', bundle.files['copy-now.js']],
      ['selectOnly', bundle.files['select-only.js']],
      ['inspectReveal', bundle.files['inspect-reveal.js']],
    ];
    for (const [label, text] of agyScripts) {
      if (text === undefined) continue;
      lines.push(
        `script ${label} sha256 ${hashText(text)} (run with evaluate_script function exactly as is):`,
      );
      lines.push(text);
    }
  } else {
    for (const [label, text] of Object.entries(bundle.inline)) {
      lines.push(
        `script ${label} sha256 ${hashText(text)} (run with javascript_tool exactly as is):`,
      );
      lines.push(text);
    }
    if (client === undefined) {
      for (const [label, file] of [
        ['copyNow', 'copy-now.js'],
        ['selectOnly', 'select-only.js'],
      ] as const) {
        const text = bundle.files[file];
        if (!text) continue;
        lines.push(
          `script ${label} sha256 ${hashText(text)} (agy: run with evaluate_script function exactly as is; pass --client agy for all arrow scripts):`,
        );
        lines.push(text);
      }
    }
  }

  const roll = recipe?.rotate === 'roll';
  if (mode === 'rotate') {
    lines.push(
      roll
        ? 'Rotation rolls the existing key in place; there is no revoke step.'
        : ROTATE_CREATE_REVOKE,
    );
  }

  const fallback = `Fallback only if automated capture fails: run inspectReveal, then robin secret set ${name} --wait ${WAIT_HINT}`;
  const actionBtn = roll && mode === 'rotate' ? 'Roll' : 'Create';
  const okClause =
    recipe?.billing === 'paid' || (roll && mode === 'rotate')
      ? 'pause for operator OK, then '
      : !recipe
        ? 'pause for OK only if paid/billing or destructive roll, then '
        : '';

  if (mode === 'get') {
    if (client === 'agy') {
      lines.push(
        `next (agy): new_page("about:blank") → select_page(pageId, bringToFront:true) → \`robin secret arm --tab <pageId>\` → navigate_page(url) → evaluate_script({ pageId, function: "<copyNow>" }) → \`robin secret set ${name} --from-clipboard\` → close_page(pageId). ${fallback}`,
      );
    } else if (client === 'claude') {
      lines.push(
        `next (claude): tabs_create → \`robin secret arm --tab <id>\` → navigate(url) → run locateReveal (if hidden) and locateCopy (left_click for mode=button, key cmd+c for mode=select) → \`robin secret set ${name} --from-clipboard\` → tabs_close_mcp. ${fallback}`,
      );
    } else {
      lines.push(
        `next: open blank tab → (agy: select_page bringToFront) → \`robin secret arm --tab <id>\` → navigate to key URL → agy: evaluate_script(copyNow) / claude: locateCopy + click or cmd+c → \`robin secret set ${name} --from-clipboard\` → close tab. ${fallback}`,
      );
    }
  } else if (client === 'agy') {
    lines.push(
      `next (agy): open dashboard, fill form, ${recipe?.precheck ? 'run precheck (must return {ok:true}), ' : ''}${okClause}pre-arm prep (select_page bringToFront → evaluate_script baseline → fresh take_snapshot for ${actionBtn} uid) → \`robin secret arm --tab <pageId>\` → click(${actionBtn}, includeSnapshot:false) → evaluate_script({ pageId, function: "<copyNow>" }) → \`robin secret set ${name} --from-clipboard\` (if unchanged, try press_key Enter or selectOnly + Meta+c) → close_page(pageId). ${fallback}`,
    );
  } else if (client === 'claude') {
    lines.push(
      `next (claude): open dashboard, fill form, ${recipe?.precheck ? 'run precheck (must return {ok:true}), ' : ''}${okClause}run baseline script → \`robin secret arm --tab <id>\` → click ${actionBtn} → run locateCopy (left_click for mode=button, key cmd+c for mode=select; retry once after 2 s if async) → \`robin secret set ${name} --from-clipboard\` → tabs_close_mcp. ${fallback}`,
    );
  } else {
    lines.push(
      `next: open dashboard, fill form, ${recipe?.precheck ? 'run precheck (must return {ok:true}), ' : ''}${okClause}capture baseline → \`robin secret arm --tab <id>\` → click ${actionBtn} → agy: evaluate_script(copyNow) / claude: locateCopy + click or cmd+c → \`robin secret set ${name} --from-clipboard\` → close tab. ${fallback}`,
    );
  }
  return lines;
}

function probeCliMint(
  ctx: Ctx,
  recipe: Recipe | undefined,
  mode: SecretOp['mode'],
  opts: {
    provider: string;
    name: string;
    project?: string;
    apiTargets: string[];
    toFlag?: string;
    asFlag?: string;
  },
): { binary: string; project?: string; apiTargets?: string[]; mintCmd: string } | undefined {
  if (!recipe?.cliMint || mode !== 'create') return undefined;
  const spec = recipe.cliMint;
  const check = ctx.d.execFile(spec.binary, spec.checkArgs);
  if (check.status !== 0 || !check.stdout.trim()) return undefined;
  let project = opts.project;
  if (!project && spec.defaultProjectArgs) {
    const pr = ctx.d.execFile(spec.binary, spec.defaultProjectArgs);
    const val = pr.stdout.trim();
    if (pr.status === 0 && val && val !== '(unset)') project = val;
  }
  const parts = ['robin secret mint', opts.provider, opts.name];
  if (project) parts.push('--project', project);
  for (const t of opts.apiTargets) parts.push('--api-target', t);
  if (opts.toFlag) parts.push('--to', opts.toFlag);
  if (opts.asFlag) parts.push('--as', opts.asFlag);
  return {
    binary: spec.binary,
    project,
    apiTargets: opts.apiTargets,
    mintCmd: parts.join(' '),
  };
}

function cmdBegin(ctx: Ctx, args: string[]): number {
  const p = parse(args, ['rotate', 'get', 'to', 'as', 'client', 'project', 'api-target']);
  const provider = p.pos[0];
  const name = allowName(p.pos[1]);
  if (!provider || p.pos.length > 2) throw new CliExit(2, USAGE);
  if (p.flags.has('rotate') && p.flags.has('get')) {
    throw new CliExit(2, '--rotate and --get are exclusive');
  }
  if (windowExists(ctx.d.userData)) throw new CliExit(2, ALREADY_OPEN);
  const client = detectBeginClient(flag(p, 'client'), ctx.d.env);
  const recipe = getRecipe(provider);
  const to = toTarget(p, name);
  const projectFlag = flag(p, 'project');
  const apiTargets = multiFlag(p, 'api-target');
  let mode: SecretOp['mode'] = 'manual';
  if (!recipe) {
    // Manual --get mints nothing; manual --rotate mints like create.
    if (p.flags.has('get')) mode = 'get';
    else if (p.flags.has('rotate')) mode = 'rotate';
  } else {
    const asked = p.flags.has('rotate') ? 'rotate' : p.flags.has('get') ? 'get' : undefined;
    mode = asked ?? (recipe.modes.includes('create') ? 'create' : recipe.modes[0]);
    if (!recipe.modes.includes(mode)) {
      throw new CliExit(2, `${provider} supports: ${recipe.modes.join(', ')}`);
    }
  }
  const now = ctx.d.now();
  if (recipe?.rotate === 'oauth') {
    // The token never renders: no op, no window.
    for (const l of beginLines({ recipe, provider, name, mode, targets: [], now, client }))
      ctx.d.out(l);
    return 0;
  }
  // A recipe's own target applies only to the name it was written for, so a
  // second key from the same provider never overwrites the first one's file.
  const targets = uniqueTargets([
    ...(recipe?.target && recipe.defaultName === name ? [recipe.target] : []),
    ...(to ? [to] : []),
  ]);
  refuseUnignored(ctx, targets);
  // Every recorded target of NAME gets the new value too, so check them all now.
  refuseShadowed(ctx, [...targets, ...(readDeliveries(ctx.d.userData)[name] ?? [])]);

  const cliMintReady = probeCliMint(ctx, recipe, mode, {
    provider,
    name,
    project: projectFlag,
    apiTargets,
    toFlag: flag(p, 'to'),
    asFlag: flag(p, 'as'),
  });
  const op: SecretOp = {
    provider,
    name,
    mode,
    targets,
    startedAt: now.toISOString(),
    ...((cliMintReady?.project ?? projectFlag)
      ? { project: cliMintReady?.project ?? projectFlag }
      : {}),
    ...(apiTargets.length ? { apiTargets } : {}),
  };
  writeOp(ctx.d.userData, op);
  for (const l of beginLines({
    recipe,
    provider,
    name,
    mode,
    targets,
    now,
    client,
    cliMintReady,
  })) {
    ctx.d.out(l);
  }
  return 0;
}

// ── arm ──────────────────────────────────────────────────────────────────

function cmdArm(ctx: Ctx, args: string[]): number {
  const p = parse(args, ['tab']);
  const tabRaw = flag(p, 'tab');
  if (!tabRaw || !/^\d+$/.test(tabRaw) || p.pos.length) throw new CliExit(2, USAGE);
  const tab = Number(tabRaw);
  if (!Number.isSafeInteger(tab)) throw new CliExit(2, USAGE);
  const { userData } = ctx.d;
  if (windowExists(userData)) throw new CliExit(2, ALREADY_OPEN);
  const now = ctx.d.now();
  const op = readOp(userData);
  if (!op) {
    throw new CliExit(2, 'No pending secret op; run `robin secret begin <provider> <NAME>` first.');
  }
  if (opStale(op, now)) {
    throw new CliExit(2, 'The pending secret op is over 1 h old; run `robin secret begin` again.');
  }
  const session = takeArmSession(userData, now);
  if (!session) {
    throw new CliExit(
      2,
      "arm must be run as a bare command exactly `robin secret arm --tab <id>` within 10 s of the guard recording it (no cd/&&, no --tab=); if hooks aren't installed run `robin secret install`",
    );
  }
  if (session.tabId !== tab) {
    throw new CliExit(2, `The arm record is for tab ${session.tabId}, not ${tab}; nothing armed.`);
  }
  const recipe = getRecipe(op.provider);
  const bundle = buildBlindScripts(recipe);
  // No script files: the guard runs only inline text it hashes itself.
  removeWindowScripts(userData);
  const expires = new Date(now.getTime() + WINDOW_MS);
  const win: SecretWindow = {
    sessionId: session.sessionId,
    tabId: tab,
    provider: op.provider,
    name: op.name,
    scriptHashes: bundle.hashes,
    clipboardHashAtArm: hashText(ctx.d.clipboard.read()),
    openedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    status: 'open',
  };
  writeWindow(userData, win);
  appendLog(userData, {
    op: 'arm',
    provider: op.provider,
    name: op.name,
    session: session.sessionId,
  });
  ctx.d.out(`window open for tab ${tab} until ${hms(expires)}`);
  ctx.d.out(
    'scripts: run them inline, exactly as `robin secret begin` printed them (evaluate_script `function` / javascript_tool text)',
  );
  return 0;
}

// ── set ──────────────────────────────────────────────────────────────────

type Source = 'from-clipboard' | 'wait' | 'stdin' | 'stored';

async function readValue(
  ctx: Ctx,
  a: {
    source: Source;
    name: string;
    provider: string;
    win: SecretWindow | null;
    op: SecretOp | null;
    shape: RegExp;
  },
): Promise<string> {
  const { d } = ctx;
  const { name, provider, win, shape } = a;
  const retry = `Run copyNow / locateCopy (or selectOnly + Meta+c), or run robin secret set ${name} --wait ${WAIT_HINT}.`;
  switch (a.source) {
    case 'stored': {
      const v = getMaster(d.userData, name);
      if (v === undefined) {
        throw new CliExit(
          2,
          `${name} is not in the vault; copy it with robin secret set ${name} --wait ${WAIT_HINT}, or --stdin.`,
        );
      }
      return v;
    }
    case 'stdin': {
      const raw = await d.readStdin();
      const v = raw.replace(/\r?\n$/, '');
      if (v === '') throw new CliExit(1, 'Nothing on stdin; nothing saved.');
      if (!shape.test(v)) {
        throw new CliExit(1, `stdin doesn't match the ${provider} key shape; nothing saved.`);
      }
      return v;
    }
    case 'from-clipboard': {
      // cmdSet refuses this source without a window, so the arm-time hash exists.
      const r = takeFreshCopy(d.clipboard, win?.clipboardHashAtArm ?? '', shape);
      if (r.ok) return r.value;
      if (r.reason === 'unchanged') {
        throw new CliExit(
          1,
          `The clipboard hasn't changed since arm (no fresh copy); nothing saved. ${retry}`,
        );
      }
      if (r.reason === 'empty')
        throw new CliExit(1, `The clipboard is empty; nothing saved. ${retry}`);
      throw new CliExit(
        1,
        `The clipboard text doesn't match the ${provider} key shape; nothing saved. ${retry}`,
      );
    }
    case 'wait': {
      const now = d.now();
      if (win)
        updateWindow(d.userData, { expiresAt: new Date(now.getTime() + WAIT_MS).toISOString() });
      // Without a window the baseline is the clipboard as it is now, so only a
      // copy made during the wait counts — never whatever was already there.
      const sinceHash = win ? win.clipboardHashAtArm : hashText(d.clipboard.read());
      const r = await waitForFreshCopy(d.clipboard, sinceHash, shape, {
        timeoutMs: WAIT_MS,
        pollMs: POLL_MS,
        sleep: d.sleep,
        message: `Click Copy on the ${provider} tab`,
      });
      if (r.ok) return r.value;
      const what =
        r.reason === 'shape'
          ? `A copy arrived in 2 min but it didn't look like a ${provider} key — copy only the key itself.`
          : 'No copy seen in 2 min.';
      if (!a.op) throw new CliExit(1, what);
      if (a.op.mode === 'get') throw new CliExit(1, `${what} Nothing saved.`);
      throw new CliExit(1, `${what} ${liveKeyWarning(provider, name, opDate(a.op, now))}`);
    }
  }
}

function deliverOne(ctx: Ctx, t: DeliveryTarget, value: string): void {
  if (t.kind === 'env-local') deliverToEnvLocal(t.path, t.var, value, { git: ctx.d.git });
  else deliverFileTarget(ctx.d.userData, t, value);
}

function scrub(ctx: Ctx, msg: string): string {
  let s = msg;
  for (const v of [...ctx.values].sort((x, y) => y.length - x.length)) {
    if (v) s = s.split(v).join('[redacted]');
  }
  return s;
}

interface DeliveryReport {
  written: DeliveryTarget[];
  /** Written, but the registry write failed: a rotation won't reach it. */
  unrecorded?: { target: DeliveryTarget; error: string }[];
  missing: DeliveryTarget[];
  failed: { target: DeliveryTarget; error: string }[];
  pipes: DeliveryTarget[];
}

function printReport(ctx: Ctx, name: string, r: DeliveryReport): void {
  const { out } = ctx.d;
  out(`delivered: ${r.written.length} files`);
  for (const u of r.unrecorded ?? []) {
    out(
      `delivered but not recorded (a rotation won't update it): ${where(u.target)} — ${scrub(ctx, u.error)}`,
    );
  }
  if (r.missing.length) {
    out(
      `missing: ${r.missing.map(where).join(', ')} (robin secret deliveries --prune forgets them)`,
    );
  }
  for (const f of r.failed) out(`failed: ${where(f.target)} — ${scrub(ctx, f.error)}`);
  for (const p of r.pipes) {
    if (p.kind === 'pipe') {
      out(
        `pipes to re-run: run \`robin secret pipe ${name} -- ${p.argv.join(' ')}\` (a dialog asks the operator)`,
      );
    }
  }
  refreshSandboxAfterDelivery(ctx, r.written);
}

/**
 * A new delivered file widens the protected set, so an installed `--sandbox`
 * gets its read-deny entries refreshed at once (doctor also flags any drift).
 * Never fails the delivery: a problem prints the fix instead.
 */
function refreshSandboxAfterDelivery(ctx: Ctx, written: DeliveryTarget[]): void {
  if (!written.some((t) => t.kind === 'env-local' || t.kind === 'secret-file')) return;
  try {
    const s = refreshSecretSandbox({ home: ctx.d.home, userData: ctx.d.userData });
    if (s && !s.dryRun) ctx.d.out('sandbox: read-deny rules refreshed for the new file');
  } catch (err) {
    ctx.d.out(
      `sandbox: refresh failed — ${scrub(ctx, (err as Error).message)} — ${SANDBOX_FIX_HINT}`,
    );
  }
}

async function cmdSet(ctx: Ctx, args: string[]): Promise<number> {
  const { d } = ctx;
  const p = parse(args, ['from-clipboard', 'wait', 'stdin', 'to', 'as']);
  const name = allowName(p.pos[0]);
  if (p.pos.length > 1) throw new CliExit(2, USAGE);
  const sources = (['from-clipboard', 'wait', 'stdin'] as const).filter((s) => p.flags.has(s));
  if (sources.length > 1) throw new CliExit(2, 'use one of --from-clipboard, --wait, --stdin');
  const now = d.now();

  const win = readWindow(d.userData);
  if (win && win.name !== name) {
    throw new CliExit(2, `The open secret window is for ${win.name}, not ${name}.`);
  }
  if (win && win.status === 'open' && isExpired(win, now)) {
    throw new CliExit(
      2,
      `Secret window expired with no save. Run \`robin secret abort\`, then tell the operator a ${win.provider} key may be live and unsaved.`,
    );
  }
  const pending = readOp(d.userData);
  const op = pending?.name === name ? pending : null;
  const provider = win?.provider ?? op?.provider;
  const label = provider ?? 'provider';
  const recipe = provider ? getRecipe(provider) : undefined;
  const shape = recipe?.shape ?? defaultShape;

  // Every check that can refuse runs before the value is read.
  const to = toTarget(p, name);
  const newTargets = uniqueTargets([...(op?.targets ?? []), ...(to ? [to] : [])]);
  const recorded = readDeliveries(d.userData)[name] ?? [];
  refuseUnignored(ctx, newTargets);
  // After a mint (create / rotate / manual) the key already exists at the
  // provider, so never refuse: save it, deliver what isn't shadowed, and
  // report the rest. Otherwise refuse before the value is read.
  const minted = op !== null && op.mode !== 'get';
  const shadowed = new Map<string, string>();
  if (minted) {
    for (const t of uniqueTargets([...newTargets, ...recorded])) {
      const loc = shadowOf(ctx, t);
      if (loc) shadowed.set(JSON.stringify(t), loc);
    }
  } else {
    refuseShadowed(ctx, [...newTargets, ...recorded]);
  }
  const shadowReason = (t: DeliveryTarget): string | undefined => {
    const loc = shadowed.get(JSON.stringify(normalize(t)));
    return loc ? `shadowed by ${loc}` : undefined;
  };

  // No source flag and no window: deliver the stored value (never a stray clipboard).
  const source: Source = sources[0] ?? (win ? 'from-clipboard' : 'stored');
  if (!win && (source === 'from-clipboard' || source === 'wait')) {
    if (op && op.mode !== 'get' && !opStale(op, now)) {
      throw new CliExit(
        2,
        `pending ${op.mode} for ${name} has no armed window; run \`robin secret arm --tab <id>\` first`,
      );
    }
    if (source === 'from-clipboard') {
      throw new CliExit(
        2,
        `no armed window — use --wait so the copy is fresh ${WAIT_HINT}, or --stdin`,
      );
    }
  }
  const value = await readValue(ctx, { source, name, provider: label, win, op, shape });
  ctx.values.push(value);

  const problems: string[] = [];
  let result: 'saved' | 'unchanged';
  try {
    result = setMaster(d.userData, name, value);
  } finally {
    if (source === 'from-clipboard' || source === 'wait') {
      try {
        d.clipboard.clear();
      } catch (err) {
        problems.push(`could not clear the clipboard — ${scrub(ctx, (err as Error).message)}`);
      }
    }
  }

  const report: DeliveryReport = { written: [], missing: [], failed: [], pipes: [] };
  if (result === 'saved') {
    // Registry as it was: new targets are added below, so nothing is written twice.
    try {
      const r = redeliverFileTargets(d.userData, name, value, { skip: shadowReason });
      report.written.push(...r.written);
      report.missing.push(...r.missing);
      report.failed.push(...r.failed);
      report.pipes.push(...r.pipes);
    } catch (err) {
      problems.push(`recorded deliveries — ${scrub(ctx, (err as Error).message)}`);
    }
  }
  for (const t of newTargets) {
    if (recorded.some((x) => sameTarget(x, t))) continue;
    if (t.kind === 'pipe') continue;
    const skip = shadowReason(t);
    if (skip) {
      report.failed.push({ target: t, error: skip });
      continue;
    }
    try {
      deliverOne(ctx, t, value);
    } catch (err) {
      report.failed.push({ target: t, error: scrub(ctx, (err as Error).message) });
      continue;
    }
    report.written.push(t);
    try {
      addDelivery(d.userData, name, t);
    } catch (err) {
      report.unrecorded = [
        ...(report.unrecorded ?? []),
        { target: t, error: scrub(ctx, (err as Error).message) },
      ];
    }
  }

  const attempt = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      problems.push(`${what} — ${scrub(ctx, (err as Error).message)}`);
    }
  };
  if (win) attempt('window status', () => updateWindow(d.userData, { status: 'saved' }));
  if (op) attempt('pending op', () => clearOp(d.userData));
  attempt('secret log', () =>
    appendLog(d.userData, {
      op: 'set',
      provider,
      name,
      fingerprint: fingerprint(value),
      session: win?.sessionId,
    }),
  );

  d.out(`${name} ${fingerprint(value)} · ${result === 'saved' ? 'saved' : 'already current'}`);
  printReport(ctx, name, report);
  for (const p of problems) d.out(`failed: ${p}`);
  if (win) d.out('next: close the tab');
  if (report.written.some((t) => t.kind === 'robin-env')) d.out('then: robin secret restart');
  return report.failed.length || problems.length || report.unrecorded?.length ? 1 : 0;
}

// ── abort ────────────────────────────────────────────────────────────────

function clearAbortedClipboard(d: SecretDeps, win: SecretWindow | null): void {
  if (!win) return;
  try {
    const shape = getRecipe(win.provider)?.shape ?? defaultShape;
    if (takeFreshCopy(d.clipboard, win.clipboardHashAtArm, shape).ok) {
      d.clipboard.clear();
    }
  } catch {
    // Best effort: clipboard trouble must never prevent aborting the window.
  }
}

function cmdAbort(ctx: Ctx): number {
  const { d } = ctx;
  let win: SecretWindow | null = null;
  let unreadable = false;
  try {
    win = readWindow(d.userData);
  } catch {
    unreadable = true;
  }
  const op = readOp(d.userData);
  const now = d.now();
  clearAbortedClipboard(d, win);
  // Manual mode counts as live-key risk: its flow clicks Create too.
  if (unreadable) {
    closeWindow(d.userData);
    d.out('window closed (its file was unreadable)');
    if (op && op.mode !== 'get') d.out(liveKeyWarning(op.provider, op.name, opDate(op, now)));
  } else if (win?.status === 'open') {
    updateWindow(d.userData, { status: 'aborted' });
    removeWindowScripts(d.userData);
    d.out('window aborted; close the tab to end it');
    if (op?.mode !== 'get') d.out(liveKeyWarning(win.provider, win.name, opDate(op, now)));
  } else if (win) {
    closeWindow(d.userData);
    d.out('window closed');
  } else {
    d.out('no secret window open');
  }
  if (op) {
    clearOp(d.userData);
    d.out(`pending ${op.provider} op for ${op.name} cleared`);
  }
  const subject = win ?? op;
  if (subject)
    appendLog(d.userData, { op: 'abort', provider: subject.provider, name: subject.name });
  return 0;
}

// ── check / mint ─────────────────────────────────────────────────────────

/** Value-free inspection of any .env / .env.local file: variable names + safe fingerprints only. */
function checkFingerprint(value: string): string {
  if (value.length === 0) return '(empty)';
  // Avoid revealing ≥50% of short values (e.g. 4-digit PINs or short passwords).
  if (value.length < 8) return `(${value.length} chars)`;
  return fingerprint(value);
}

function cmdCheck(ctx: Ctx, args: string[]): number {
  const p = parse(args, []);
  if (p.pos.length !== 1) throw new CliExit(2, USAGE);
  const abs = resolve(expandHome(p.pos[0]));
  if (!existsSync(abs)) throw new CliExit(1, `file not found: ${abs}`);
  if (!statSync(abs).isFile()) throw new CliExit(2, `not a regular file: ${abs}`);
  const entries = readEnvFile(abs);
  if (entries.size === 0) {
    ctx.d.out(`${abs}: empty (0 variables)`);
    return 0;
  }
  ctx.d.out(`${abs}: ${entries.size} variable${entries.size === 1 ? '' : 's'}`);
  for (const [k, v] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
    ctx.d.out(`  ${k} ${checkFingerprint(v)}`);
  }
  return 0;
}

function cmdMint(ctx: Ctx, args: string[]): number {
  const { d } = ctx;
  const p = parse(args, ['project', 'api-target', 'to', 'as']);
  const provider = p.pos[0];
  const name = allowName(p.pos[1]);
  if (!provider || p.pos.length > 2) throw new CliExit(2, USAGE);
  if (windowExists(d.userData)) throw new CliExit(2, ALREADY_OPEN);

  const recipe = getRecipe(provider);
  if (!recipe?.cliMint) {
    throw new CliExit(
      2,
      `${provider} does not support CLI minting; use \`robin secret begin ${provider} ${name}\` instead.`,
    );
  }

  const now = d.now();
  const op = readOp(d.userData);
  if (!op || op.provider !== provider || op.name !== name) {
    throw new CliExit(
      2,
      `No matching pending op for ${provider} ${name}; run \`robin secret begin ${provider} ${name}\` first.`,
    );
  }
  if (opStale(op, now)) {
    throw new CliExit(2, 'The pending secret op is over 1 h old; run `robin secret begin` again.');
  }

  const to = toTarget(p, name);
  const newTargets = uniqueTargets([...op.targets, ...(to ? [to] : [])]);
  const recorded = readDeliveries(d.userData)[name] ?? [];
  refuseUnignored(ctx, newTargets);
  refuseShadowed(ctx, [...newTargets, ...recorded]);

  const spec = recipe.cliMint;
  const project = flag(p, 'project') ?? op.project;
  const apiTargets =
    multiFlag(p, 'api-target').length > 0 ? multiFlag(p, 'api-target') : (op.apiTargets ?? []);
  const displayName = dashboardKeyName(name, now);

  let createArgs: string[];
  try {
    createArgs = spec.buildCreateArgs({ displayName, project, apiTargets });
  } catch (err) {
    throw new CliExit(2, (err as Error).message);
  }

  const targetSummary = ['vault', ...newTargets.map(describe)].join('; ');
  const bodyLines = [
    `Create ${provider} API key ${name} (${displayName})?`,
    project ? `Project: ${project}` : 'Project: default',
    apiTargets.length
      ? `API restrictions: ${apiTargets.join(', ')}`
      : 'API restrictions: none specified',
    `Delivers to: ${targetSummary}`,
    '',
    'Only Send if you want to create this key.',
  ];
  const approved = d.confirm(`Robin: create ${provider} API key?`, bodyLines.join('\n'));
  if (!approved) {
    appendLog(d.userData, { op: 'mint-denied', provider, name });
    throw new CliExit(
      2,
      `The operator did not approve minting ${provider} key ${name}; nothing created.`,
    );
  }

  const created = d.execFile(spec.binary, createArgs);
  if (created.status !== 0) {
    throw new CliExit(
      1,
      `${spec.binary} failed (exit ${created.status ?? 'unknown'}): ${scrub(ctx, created.stderr.trim() || created.stdout.trim())}`,
    );
  }

  let keyOut = created.stdout;
  if (spec.buildKeyStringArgs) {
    const nextArgs = spec.buildKeyStringArgs(created.stdout, { displayName, project, apiTargets });
    if (nextArgs) {
      const fetched = d.execFile(spec.binary, nextArgs);
      if (fetched.status !== 0) {
        throw new CliExit(
          1,
          `${spec.binary} get-key-string failed (exit ${fetched.status ?? 'unknown'}). ${liveKeyWarning(provider, name, now)}`,
        );
      }
      keyOut = fetched.stdout;
    }
  }

  const value = spec.parseKey(keyOut);
  if (!value || !recipe.shape.test(value)) {
    throw new CliExit(
      1,
      `Could not extract a valid ${provider} key from ${spec.binary} output. ${liveKeyWarning(provider, name, now)}`,
    );
  }
  ctx.values.push(value);

  const result = setMaster(d.userData, name, value);
  const problems: string[] = [];
  const report: DeliveryReport = { written: [], missing: [], failed: [], pipes: [] };
  if (result === 'saved') {
    try {
      const r = redeliverFileTargets(d.userData, name, value);
      report.written.push(...r.written);
      report.missing.push(...r.missing);
      report.failed.push(...r.failed);
      report.pipes.push(...r.pipes);
    } catch (err) {
      problems.push(`recorded deliveries — ${scrub(ctx, (err as Error).message)}`);
    }
  }
  for (const t of newTargets) {
    if (recorded.some((x) => sameTarget(x, t))) continue;
    if (t.kind === 'pipe') continue;
    try {
      deliverOne(ctx, t, value);
    } catch (err) {
      report.failed.push({ target: t, error: scrub(ctx, (err as Error).message) });
      continue;
    }
    report.written.push(t);
    try {
      addDelivery(d.userData, name, t);
    } catch (err) {
      report.unrecorded = [
        ...(report.unrecorded ?? []),
        { target: t, error: scrub(ctx, (err as Error).message) },
      ];
    }
  }
  try {
    clearOp(d.userData);
  } catch (err) {
    problems.push(`pending op — ${scrub(ctx, (err as Error).message)}`);
  }
  try {
    appendLog(d.userData, { op: 'mint', provider, name, fingerprint: fingerprint(value) });
  } catch (err) {
    problems.push(`secret log — ${scrub(ctx, (err as Error).message)}`);
  }

  d.out(`${name} ${fingerprint(value)} · ${result === 'saved' ? 'saved' : 'already current'}`);
  printReport(ctx, name, report);
  for (const pr of problems) d.out(`failed: ${pr}`);
  if (report.written.some((t) => t.kind === 'robin-env')) d.out('then: robin secret restart');
  return report.failed.length || problems.length || report.unrecorded?.length ? 1 : 0;
}

// ── list / deliveries / log ──────────────────────────────────────────────

interface LogEntry {
  op?: string;
  provider?: string;
  name?: string;
  fingerprint?: string;
  ts?: string;
}

function readLog(userData: string): LogEntry[] {
  const f = secretsPaths(userData).log;
  if (!existsSync(f)) return [];
  const out: LogEntry[] = [];
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as LogEntry);
    } catch {
      // skip a torn line
    }
  }
  return out;
}

function cmdList(ctx: Ctx): number {
  const { d } = ctx;
  const vault = readEnvFile(secretsPaths(d.userData).vault);
  if (vault.size === 0) {
    d.out("vault is empty (robin secret import copies keys from Robin's .env)");
    return 0;
  }
  const deliveries = readDeliveries(d.userData);
  const lastSet = new Map<string, string>();
  for (const e of readLog(d.userData)) {
    if ((e.op === 'set' || e.op === 'mint') && e.name && e.ts)
      lastSet.set(e.name, e.ts.slice(0, 10));
  }
  for (const [name, value] of [...vault].sort(([a], [b]) => a.localeCompare(b))) {
    const set = lastSet.get(name);
    const targets = deliveries[name] ?? [];
    d.out(
      `${name} ${fingerprint(value)}${set ? ` · set ${set}` : ''}${
        targets.length ? ` → ${targets.map(describe).join('; ')}` : ''
      }`,
    );
  }
  return 0;
}

function cmdDeliveries(ctx: Ctx, args: string[]): number {
  const { d } = ctx;
  const p = parse(args, ['prune']);
  if (p.flags.has('prune')) {
    const removed = pruneMissing(d.userData);
    d.out(removed.length ? `pruned: ${removed.map(where).join(', ')}` : 'nothing to prune');
  }
  const all = readDeliveries(d.userData);
  const names = Object.keys(all).sort();
  if (!names.length) d.out('no recorded deliveries');
  for (const n of names) d.out(`${n} → ${all[n].map(describe).join('; ')}`);
  return 0;
}

function cmdLog(ctx: Ctx, args: string[]): number {
  const p = parse(args, ['limit']);
  const raw = flag(p, 'limit') ?? '20';
  if (!/^\d+$/.test(raw)) throw new CliExit(2, '--limit takes a whole number');
  const limit = Number(raw);
  if (limit === 0) return 0; // slice(-0) would return every entry
  const entries = readLog(ctx.d.userData).slice(-limit);
  if (!entries.length) ctx.d.out('no secret log entries');
  for (const e of entries) {
    ctx.d.out(
      [e.ts ?? '-', e.op ?? '-', e.provider ?? '-', e.name ?? '-', e.fingerprint ?? '']
        .join(' ')
        .trimEnd(),
    );
  }
  return 0;
}

// ── exec / pipe / deliver / restart / import ─────────────────────────────

async function cmdExec(ctx: Ctx, args: string[]): Promise<number> {
  const p = parse(args, []);
  if (!p.pos.length || !p.rest?.length) throw new CliExit(2, USAGE);
  const names = p.pos.map((n) => allowName(n));
  try {
    return await runExec(names, p.rest, ctx.d.userData, { spawn: ctx.d.spawnStream });
  } catch (err) {
    throw new CliExit(1, (err as Error).message);
  }
}

function cmdPipe(ctx: Ctx, args: string[]): number {
  const { d } = ctx;
  const p = parse(args, []);
  const name = allowName(p.pos[0]);
  const argv = p.rest;
  if (p.pos.length > 1 || !argv?.length) throw new CliExit(2, USAGE);
  const value = getMaster(d.userData, name);
  if (value === undefined) throw new CliExit(1, `${name} is not in the vault`);
  ctx.values.push(value);
  // Operator-bound: an agent's own say-so (a flag) is not consent to send a key out.
  const shown = argv.map(dialogWord).join(' ');
  const approved = d.confirm(
    'Robin: send a key to an outside service?',
    `Send ${name} on stdin to:\n\n${shown}\n\nOnly Send if you asked for this.`,
  );
  if (!approved) {
    appendLog(d.userData, { op: 'pipe-denied', name });
    throw new CliExit(
      2,
      `The operator did not approve sending ${name} to ${argv[0]}; nothing sent.`,
    );
  }
  const code = runPipe(argv, value, d.spawn);
  if (code === 0) addDelivery(d.userData, name, { kind: 'pipe', argv });
  appendLog(d.userData, { op: 'pipe', name, fingerprint: fingerprint(value) });
  d.out(`piped ${name} ${fingerprint(value)} to ${argv[0]} · exit ${code}`);
  return code === 0 ? 0 : 1;
}

function cmdDeliver(ctx: Ctx, args: string[]): number {
  const { d } = ctx;
  const p = parse(args, []);
  const name = allowName(p.pos[0]);
  if (p.pos.length > 1) throw new CliExit(2, USAGE);
  const value = getMaster(d.userData, name);
  if (value === undefined) throw new CliExit(1, `${name} is not in the vault`);
  ctx.values.push(value);
  const r = redeliverFileTargets(d.userData, name, value);
  appendLog(d.userData, { op: 'deliver', name, fingerprint: fingerprint(value) });
  d.out(`${name} ${fingerprint(value)}`);
  printReport(ctx, name, r);
  if (r.written.some((t) => t.kind === 'robin-env')) d.out('then: robin secret restart');
  return r.failed.length ? 1 : 0;
}

async function cmdRestart(ctx: Ctx): Promise<number> {
  const bounced = await ctx.d.restartDaemon(ctx.d.userData);
  ctx.d.out(bounced ? 'daemon restarted' : 'daemon not running; nothing to restart');
  ctx.d.out('run /mcp in open Claude sessions that use Robin tools');
  return 0;
}

function cmdImport(ctx: Ctx): number {
  const { d } = ctx;
  const names = importRobinEnv(d.userData);
  for (const n of names) {
    try {
      assertNameAllowed(n);
    } catch {
      continue; // kept in the vault (so it is redacted), never delivered
    }
    addDelivery(d.userData, n, { kind: 'robin-env', var: n });
    appendLog(d.userData, { op: 'import', name: n });
  }
  d.out(names.length ? `imported: ${names.join(', ')}` : 'nothing to import');
  return 0;
}

function resolveClientSelection(flagValue: string | undefined, home: string) {
  try {
    return resolveClients(flagValue, home);
  } catch (err) {
    throw new CliExit(2, (err as Error).message);
  }
}

async function cmdInstall(ctx: Ctx, args: string[]): Promise<number> {
  const { d } = ctx;
  const p = parse(args, ['client', 'sandbox', 'strict-sandbox', 'dry-run']);
  if (p.pos.length > 0) throw new CliExit(2, USAGE);
  const strict = p.flags.get('strict-sandbox') === true;
  const sandbox = strict || p.flags.get('sandbox') === true;
  const mode = strict ? 'strict' : 'open';
  const dryRun = p.flags.get('dry-run') === true;
  if (dryRun && !sandbox) throw new CliExit(2, `--dry-run goes with --sandbox\n${USAGE}`);
  const clients = resolveClientSelection(flag(p, 'client'), d.home);
  if (sandbox && !clients.claude) {
    throw new CliExit(2, '--sandbox configures Claude Code only; drop --client agy');
  }

  if (dryRun) {
    // Nothing else runs: no hooks, no rule file, no settings write.
    const { formatSandboxChanges, installSecretSandbox } = await import(
      '../../lib/secrets/install.ts'
    );
    const r = installSecretSandbox({ home: d.home, userData: d.userData, mode, dryRun: true });
    for (const line of formatSandboxChanges(r)) d.out(line);
    return 0;
  }

  if (clients.claude) {
    const { installSecretHooks } = await import('../../lib/secrets/install.ts');
    const { installRuleFile } = await import('../../lib/secrets/rule-file.ts');
    const r = installSecretHooks({ home: d.home, userData: d.userData, distRoot: d.distRoot });
    if (r.skipped) {
      // Nothing installed, rule file included: it would send agents to a flow
      // whose `arm` needs the hooks.
      d.out(`secret hooks: skipped — ${r.message}`);
      return 1;
    }
    d.out(`hooks: ${r.replaced ? 'updated' : 'installed'} PreToolUse + PostToolUse in ${r.path}`);
    d.out(`rule file: ${installRuleFile(d.home)}`);
    if (sandbox) {
      const { formatSandboxChanges, installSecretSandbox } = await import(
        '../../lib/secrets/install.ts'
      );
      const s = installSecretSandbox({ home: d.home, userData: d.userData, mode });
      d.out('sandbox:');
      for (const line of formatSandboxChanges(s)) d.out(`  ${line}`);
      d.out(
        '  takes effect at the next sandboxed command; failIfUnavailable applies from the next session start',
      );
      d.out(
        mode === 'open'
          ? '  robin * runs outside the sandbox (it reads the secrets .env); robin secret exec|pipe stay gated by the hook'
          : '  strict: nothing is excluded, so robin commands that need keys (robin secret …) fail inside the sandbox; run them yourself with ! or in a terminal',
      );
      if (s.flagged.length) return 1;
    }
  }

  if (clients.agy) {
    const { installAgyRuleFile } = await import('../../lib/secrets/rule-file.ts');
    const ar = installAgySecretHooks({ home: d.home, userData: d.userData, distRoot: d.distRoot });
    if (ar.skipped) {
      d.out(`agy secret hooks: skipped — ${ar.message}`);
      return 1;
    }
    d.out(
      `agy hooks: ${ar.replaced ? 'updated' : 'installed'} PreToolUse + PostToolUse in ${ar.path}`,
    );
    d.out(`agy rule file: ${installAgyRuleFile(d.home)}`);
    d.out(
      "note: agy lacks PostToolUse output redaction and PreToolUse onFailure: 'block' — never echo, log, or read back secret values.",
    );
  }

  return 0;
}

async function cmdUninstall(ctx: Ctx, args: string[]): Promise<number> {
  const { d } = ctx;
  const p = parse(args, ['client', 'sandbox']);
  if (p.pos.length > 0) throw new CliExit(2, USAGE);
  if (p.flags.get('sandbox') === true) {
    if (p.flags.has('client')) throw new CliExit(2, '--sandbox configures Claude Code only');
    // Only the sandbox entries: the hooks and rule file stay.
    const { uninstallSecretSandbox } = await import('../../lib/secrets/install.ts');
    const r = uninstallSecretSandbox({ home: d.home, userData: d.userData });
    if (r.unreadable) {
      d.out(`sandbox: settings.json unreadable (${r.path}); nothing removed`);
      return 1;
    }
    d.out(
      r.removed ? `sandbox: Robin's entries removed from ${r.path}` : 'sandbox: none installed',
    );
    return 0;
  }
  const clients = resolveClientSelection(flag(p, 'client'), d.home);

  let exitCode = 0;
  if (clients.claude) {
    const { uninstallSecretHooks } = await import('../../lib/secrets/install.ts');
    const { uninstallRuleFile } = await import('../../lib/secrets/rule-file.ts');
    const r = uninstallSecretHooks({ home: d.home });
    if (r.unreadable) {
      d.out(`hooks: settings.json unreadable (${r.path}); nothing removed`);
      exitCode = 1;
    } else {
      d.out(r.replaced ? `hooks: removed from ${r.path}` : 'hooks: none installed');
    }
    d.out(uninstallRuleFile(d.home) ? 'rule file: removed' : 'rule file: none installed');
  }

  if (clients.agy) {
    const { uninstallAgyRuleFile } = await import('../../lib/secrets/rule-file.ts');
    const ar = uninstallAgySecretHooks({ home: d.home });
    if (ar.unreadable) {
      d.out(`agy hooks: hooks.json unreadable (${ar.path}); nothing removed`);
      exitCode = 1;
    } else {
      d.out(ar.replaced ? `agy hooks: removed from ${ar.path}` : 'agy hooks: none installed');
    }
    d.out(
      uninstallAgyRuleFile(d.home) ? 'agy rule file: removed' : 'agy rule file: none installed',
    );
  }

  return exitCode;
}

// ── entry ────────────────────────────────────────────────────────────────

/** AppleScript string literal: escape `\` and `"`, spell out newlines, drop other controls. */
export function appleScriptString(s: string): string {
  const body = s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, '\\n')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping controls is the point
    .replace(/[\x00-\x1f\x7f]/g, ' ');
  return `"${body}"`;
}

/** The dialog script; only an explicit "Send" (not a give-up) approves. */
export function confirmScript(title: string, body: string): string {
  return `display dialog ${appleScriptString(body)} with title ${appleScriptString(title)} buttons {"Deny", "Send"} default button "Deny" cancel button "Deny" giving up after 120`;
}

/**
 * The operator dialog via /usr/bin/osascript (absolute path, fixed env: a fake
 * osascript on PATH must not be able to "click" Send). Deny closes the dialog
 * with error -128 (exec throws) → false.
 */
export function macConfirmWith(exec: ExecFn): (title: string, body: string) => boolean {
  return (title, body) => {
    try {
      const out = String(
        exec(MAC_TOOLS.osascript, ['-e', confirmScript(title, body)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 130_000,
          env: TOOL_ENV,
        }),
      );
      return /button returned:Send\b/.test(out) && !/gave up:true/.test(out);
    } catch {
      return false;
    }
  };
}

/**
 * An argv word as the dialog shows it. Anything outside printable ASCII
 * (bidi overrides, zero-width chars, newlines) is spelled `\uXXXX`, so the
 * dialog can't be made to show a different command than the one that runs.
 */
export function dialogWord(a: string): string {
  if (/^[\w@%+=:,./-]+$/.test(a)) return a;
  const esc = a
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `"${esc}"`;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

const defaultExecFile: ExecFileFn = (bin, args) => {
  const r = spawnSync(bin, args, { encoding: 'utf8' });
  return {
    status: r.error ? null : r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  };
};

async function withDefaults(deps: Partial<SecretDeps>): Promise<SecretDeps> {
  let userData = deps.userData;
  if (userData === undefined) {
    const { resolveUserDataDir } = await import('../../lib/paths.ts');
    userData = resolveUserDataDir();
  }
  return {
    clipboard: macClipboard,
    env: process.env,
    spawn: spawnSync,
    spawnStream,
    execFile: defaultExecFile,
    now: () => new Date(),
    out: (s) => console.log(s),
    restartDaemon: async (u) => {
      const { bounceDaemonIfRunning } = await import('./reauth.ts');
      return bounceDaemonIfRunning(u);
    },
    sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    readStdin: readAllStdin,
    confirm: macConfirmWith(realExec),
    home: homedir(),
    ...deps,
    userData,
  };
}

async function dispatch(ctx: Ctx, args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'begin':
      return cmdBegin(ctx, rest);
    case 'arm':
      return cmdArm(ctx, rest);
    case 'set':
      return cmdSet(ctx, rest);
    case 'mint':
      return cmdMint(ctx, rest);
    case 'check':
      return cmdCheck(ctx, rest);
    case 'abort':
      return cmdAbort(ctx);
    case 'list':
      return cmdList(ctx);
    case 'exec':
      return cmdExec(ctx, rest);
    case 'pipe':
      return cmdPipe(ctx, rest);
    case 'deliver':
      return cmdDeliver(ctx, rest);
    case 'deliveries':
      return cmdDeliveries(ctx, rest);
    case 'restart':
      return cmdRestart(ctx);
    case 'log':
      return cmdLog(ctx, rest);
    case 'import':
      return cmdImport(ctx);
    case 'install':
      return cmdInstall(ctx, rest);
    case 'uninstall':
      return cmdUninstall(ctx, rest);
    default:
      ctx.d.out(USAGE);
      return 2;
  }
}

/** Commands that can change the secrets `.env`, or are the documented way to refresh the cache. */
const REFRESHES_SCAN_TERMS = new Set(['set', 'mint', 'deliver', 'install', 'restart', 'import']);

/**
 * Rewrites private-scan's host cache: `robin *` runs outside the OS sandbox,
 * where the secrets `.env` is readable. Never fails the command.
 */
async function refreshScanTerms(ctx: Ctx): Promise<void> {
  try {
    const { refreshScanTermsCache } = await import('../../lib/secrets/scan-terms.ts');
    await refreshScanTermsCache(ctx.d.userData);
  } catch (err) {
    ctx.d.out(`private-scan host cache: not refreshed — ${scrub(ctx, (err as Error).message)}`);
  }
}

export async function runSecretCommand(
  args: string[],
  deps: Partial<SecretDeps> = {},
): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const ctx: Ctx = { d: undefined as unknown as SecretDeps, values: [] };
  try {
    ctx.d = await withDefaults(deps);
    const code = await dispatch(ctx, args);
    if (REFRESHES_SCAN_TERMS.has(args[0]) && !args.includes('--dry-run')) {
      await refreshScanTerms(ctx);
    }
    return code;
  } catch (err) {
    if (err instanceof CliExit) {
      if (err.message) out(scrub(ctx, err.message));
      return err.code;
    }
    out(`robin secret: ${scrub(ctx, err instanceof Error ? err.message : String(err))}`);
    return 1;
  }
}
