import { spawn as spawnStream, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { writeEnvKey, writeSecretFile } from './env-file.ts';
import { SHORT_VALUE_LENGTH, StreamRedactor } from './exec-redact.ts';
import { getMaster, secretsPaths } from './store.ts';

export type DeliveryTarget =
  | { kind: 'robin-env'; var: string }
  | { kind: 'env-local'; path: string; var: string }
  | { kind: 'secret-file'; path: string }
  | { kind: 'pipe'; argv: string[] };

type GitFn = (
  args: string[],
  cwd: string,
) => { status: number | null; stdout: string; stderr?: string };

const defaultGit: GitFn = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
}

/** `~` expanded, then absolute. */
function absPath(p: string): string {
  return resolve(expandHome(p));
}

function normalizeTarget(t: DeliveryTarget): DeliveryTarget {
  return t.kind === 'env-local' || t.kind === 'secret-file' ? { ...t, path: absPath(t.path) } : t;
}

export function readDeliveries(userData: string): Record<string, DeliveryTarget[]> {
  const f = secretsPaths(userData).deliveries;
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, 'utf8')) as Record<string, DeliveryTarget[]>;
  } catch (err) {
    throw new Error(`corrupt delivery registry ${f}: ${(err as Error).message}`);
  }
}

function writeDeliveries(userData: string, data: Record<string, DeliveryTarget[]>): void {
  const f = secretsPaths(userData).deliveries;
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, f);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function addDelivery(userData: string, name: string, target: DeliveryTarget): void {
  const t = normalizeTarget(target);
  const all = readDeliveries(userData);
  const list = all[name] ?? [];
  const key = JSON.stringify(t);
  if (list.some((x) => JSON.stringify(x) === key)) return;
  all[name] = [...list, t];
  writeDeliveries(userData, all);
}

function nearestExistingDir(p: string): string {
  let d = dirname(p);
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
  return d;
}

function ancestorHasGit(p: string): boolean {
  let d = dirname(p);
  for (;;) {
    if (existsSync(join(d, '.git'))) return true;
    if (dirname(d) === d) return false;
    d = dirname(d);
  }
}

/**
 * Fails closed: 'outside-repo' only when git ran, said "not a git repository",
 * and no ancestor holds a `.git`. Any other failure counts as 'not-ignored'.
 */
export function checkIgnored(
  path: string,
  git: GitFn = defaultGit,
): 'ignored' | 'outside-repo' | 'not-ignored' {
  const abs = absPath(path);
  const cwd = nearestExistingDir(abs);
  const top = git(['rev-parse', '--show-toplevel'], cwd);
  if (top.status !== 0) {
    const notRepo = top.status !== null && /not a git repository/i.test(top.stderr ?? '');
    return notRepo && !ancestorHasGit(abs) ? 'outside-repo' : 'not-ignored';
  }
  return git(['check-ignore', '-q', abs], cwd).status === 0 ? 'ignored' : 'not-ignored';
}

export function deliverToEnvLocal(
  path: string,
  varName: string,
  value: string,
  deps: { git?: GitFn } = {},
): void {
  const p = absPath(path);
  if (checkIgnored(p, deps.git) === 'not-ignored') {
    throw new Error(`refused: ${p} is not gitignored`);
  }
  // No backups: `.env.local.bak-<ts>` is not matched by a `.env.local` or
  // `.env*.local` gitignore pattern, so a backup would put the key in git.
  // The vault keeps the history.
  writeEnvKey(p, varName, value, { backups: false });
}

export function deliverFileTarget(userData: string, t: DeliveryTarget, value: string): void {
  switch (t.kind) {
    case 'robin-env': {
      const p = secretsPaths(userData).robinEnv;
      mkdirSync(dirname(p), { recursive: true });
      writeEnvKey(p, t.var, value);
      return;
    }
    case 'env-local':
      deliverToEnvLocal(t.path, t.var, value);
      return;
    case 'secret-file':
      writeSecretFile(absPath(t.path), value);
      return;
    case 'pipe':
      throw new Error('pipe targets never run implicitly');
  }
}

function targetDirGone(t: DeliveryTarget): boolean {
  return (
    (t.kind === 'env-local' || t.kind === 'secret-file') && !existsSync(dirname(absPath(t.path)))
  );
}

/** `opts.skip` returns a reason to leave a target unwritten (reported as failed). */
export function redeliverFileTargets(
  userData: string,
  name: string,
  value: string,
  opts: { skip?: (t: DeliveryTarget) => string | undefined } = {},
): {
  written: DeliveryTarget[];
  missing: DeliveryTarget[];
  failed: { target: DeliveryTarget; error: string }[];
  pipes: DeliveryTarget[];
} {
  const out = {
    written: [] as DeliveryTarget[],
    missing: [] as DeliveryTarget[],
    failed: [] as { target: DeliveryTarget; error: string }[],
    pipes: [] as DeliveryTarget[],
  };
  for (const t of readDeliveries(userData)[name] ?? []) {
    const skip = t.kind === 'pipe' ? undefined : opts.skip?.(t);
    if (t.kind === 'pipe') out.pipes.push(t);
    else if (targetDirGone(t)) out.missing.push(t);
    else if (skip !== undefined) out.failed.push({ target: t, error: skip });
    else {
      try {
        deliverFileTarget(userData, t, value);
        out.written.push(t);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        out.failed.push({ target: t, error: msg.split(value).join('[redacted]') });
      }
    }
  }
  return out;
}

export function pruneMissing(userData: string): DeliveryTarget[] {
  const all = readDeliveries(userData);
  const removed: DeliveryTarget[] = [];
  for (const name of Object.keys(all)) {
    const keep: DeliveryTarget[] = [];
    for (const t of all[name]) (targetDirGone(t) ? removed : keep).push(t);
    if (keep.length) all[name] = keep;
    else delete all[name];
  }
  if (removed.length) writeDeliveries(userData, all);
  return removed;
}

export function runPipe(
  argv: string[],
  value: string,
  spawn: typeof spawnSync = spawnSync,
): number {
  const [cmd, ...args] = argv;
  const r = spawn(cmd, args, { input: value, stdio: ['pipe', 'inherit', 'inherit'] });
  return r.status ?? 1;
}

export interface ExecIO {
  /** Undefined → `child_process.spawn`. */
  spawn?: typeof spawnStream;
  /** Where the child's redacted stdout / stderr go; undefined → this process's. */
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

/** A quiet stream's held tail is released (minus any secret prefix) after this. */
const EXEC_IDLE_FLUSH_MS = 50;
/** After the child exits, output still arriving this recently keeps exec waiting. */
const EXEC_EXIT_DRAIN_MS = 200;
/** Hard cap after the child exits: a grandchild still writing can't hold exec open. */
const EXEC_EXIT_MAX_WAIT_MS = 5_000;

function writeAndWait(sink: NodeJS.WritableStream, buf: Buffer): Promise<void> {
  return new Promise((done) => {
    sink.write(buf, () => done());
  });
}

/**
 * Runs `argv` with the named vault values in its env. The child's stdout and
 * stderr are piped through a `StreamRedactor` (raw, base64, URL, hex,
 * reversed and upper-case copies of each value, and any 12+ character run of
 * one → the marker; best-effort, other transforms pass) before reaching the
 * terminal; stdin stays inherited. A slow sink pauses the child's pipe
 * (back-pressure). Resolves with the child's exit code (1 if it could not
 * start or was killed) once the child has exited and its output has gone
 * quiet for EXEC_EXIT_DRAIN_MS (or the pipes closed), so a detached
 * grandchild holding the pipes can't hang exec.
 */
export async function runExec(
  names: string[],
  argv: string[],
  userData: string,
  io: ExecIO = {},
): Promise<number> {
  const env: Record<string, string | undefined> = { ...process.env };
  const values: string[] = [];
  const short: string[] = [];
  for (const n of names) {
    const v = getMaster(userData, n);
    if (v === undefined) throw new Error(`${n} is not in the vault`);
    env[n] = v;
    values.push(v);
    if (v.length < SHORT_VALUE_LENGTH) short.push(n);
  }
  const spawn = io.spawn ?? spawnStream;
  const sinks = { stdout: io.stdout ?? process.stdout, stderr: io.stderr ?? process.stderr };
  if (short.length) {
    sinks.stderr.write(
      `robin secret exec: ${short.join(', ')} ${short.length > 1 ? 'are' : 'is'} shorter than ${SHORT_VALUE_LENGTH} characters; output redaction can't hide a value that short reliably.\n`,
    );
  }
  const [cmd, ...args] = argv;

  return new Promise<number>((resolveExit) => {
    const child = spawn(cmd, args, { env, stdio: ['inherit', 'pipe', 'pipe'] });
    let lastData = Date.now();
    const streams = (['stdout', 'stderr'] as const).map((k) => {
      const src = child[k];
      const sink: NodeJS.WritableStream = sinks[k];
      const r = new StreamRedactor(values);
      const st = { ended: src === null, paused: false };
      let timer: NodeJS.Timeout | undefined;
      src?.on('data', (chunk: Buffer) => {
        lastData = Date.now();
        if (!sink.write(r.push(chunk)) && !st.paused) {
          st.paused = true;
          src.pause();
          sink.once('drain', () => {
            st.paused = false;
            src.resume();
          });
        }
        clearTimeout(timer);
        timer = setTimeout(() => {
          const out = r.drainIdle();
          if (out.length) sink.write(out);
        }, EXEC_IDLE_FLUSH_MS);
        timer.unref();
      });
      src?.on('end', () => {
        st.ended = true;
      });
      return {
        st,
        finish: () => {
          clearTimeout(timer);
          src?.destroy();
          return writeAndWait(sink, r.flush());
        },
      };
    });
    let settled = false;
    const settle = (code: number): void => {
      if (settled) return;
      settled = true;
      void Promise.all(streams.map((s) => s.finish())).then(() => resolveExit(code));
    };
    child.on('error', () => settle(1));
    child.on('close', (code) => settle(code ?? 1));
    child.on('exit', (code) => {
      const exitAt = Date.now();
      const check = (): void => {
        if (settled) return;
        const now = Date.now();
        const allEnded = streams.every((s) => s.st.ended);
        const quiet = now - lastData >= EXEC_EXIT_DRAIN_MS && streams.every((s) => !s.st.paused);
        if (allEnded || quiet || now - exitAt >= EXEC_EXIT_MAX_WAIT_MS) {
          settle(code ?? 1);
          return;
        }
        setTimeout(check, 50).unref();
      };
      setTimeout(check, 50).unref();
    });
  });
}
