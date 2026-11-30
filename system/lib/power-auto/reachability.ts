import { lookup as dnsLookup } from 'node:dns/promises';

/**
 * Hosts the probe resolves and HEADs: the two clouds Robin's network jobs use
 * (Gemini, Anthropic). The network counts as reachable if EITHER answers, so a
 * single-host DNS filter or one provider's outage doesn't hold every network job.
 */
export const PROBE_HOSTS = ['generativelanguage.googleapis.com', 'api.anthropic.com'] as const;
const PROBE_TIMEOUT_MS = 3000;

export interface ProbeOptions {
  /** Total cap for the whole probe (all hosts run concurrently). */
  timeoutMs?: number;
  /** Probe only this host (overrides `hosts`). */
  host?: string;
  hosts?: readonly string[];
  /** Test seams: no test may touch the real network. */
  lookup?: (host: string) => Promise<unknown>;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

interface StartedProbe {
  /** The verdict, settled within `timeoutMs`. */
  result: Promise<boolean>;
  /** Settles when the underlying lookup/fetch does (a hung lookup can outlive the deadline). */
  settled: Promise<void>;
}

function startProbe(opts: ProbeOptions): StartedProbe {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const hosts = opts.host ? [opts.host] : (opts.hosts ?? PROBE_HOSTS);
  const lookup = opts.lookup ?? ((h: string) => dnsLookup(h));
  const doFetch = opts.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const signal = AbortSignal.timeout(timeoutMs);
  const attempts = hosts.map((host) =>
    (async () => {
      await lookup(host);
      const res = await doFetch(`https://${host}/`, { method: 'HEAD', signal });
      await res.body?.cancel().catch(() => {});
      return true;
    })().catch(() => false),
  );
  // Reachable as soon as any host answers; unreachable once all have failed.
  const anyOk = new Promise<boolean>((resolve) => {
    for (const a of attempts) void a.then((ok) => ok && resolve(true));
    void Promise.all(attempts).then(() => resolve(false));
  });
  // dns.lookup can't be aborted, so race the attempts against the deadline.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  const result = Promise.race([anyOk, deadline]).finally(() => clearTimeout(timer));
  return { result, settled: Promise.all(attempts).then(() => undefined) };
}

/**
 * Is the internet reachable? Per host, a DNS lookup then a HEAD request: any
 * HTTP response (even a 4xx/5xx) counts, from either host. Never throws and never takes longer than
 * `timeoutMs` (default 3 s): every error, and a hung lookup, map to false, so
 * the power monitor's tick can't stall on a dead network.
 */
export function probeReachable(opts: ProbeOptions = {}): Promise<boolean> {
  return startProbe(opts).result;
}

/**
 * probeReachable, single-flight: while the previous attempt's lookup/fetch is
 * still pending (a hung `dns.lookup` holds a libuv threadpool thread past the
 * 3 s verdict), `run()` returns null — skipped, no observation — instead of
 * stacking another lookup behind it.
 */
export class SingleFlightProbe {
  private inFlight: Promise<void> | null = null;

  constructor(private opts: ProbeOptions = {}) {}

  async run(): Promise<boolean | null> {
    if (this.inFlight) return null;
    const p = startProbe(this.opts);
    const settled = p.settled.finally(() => {
      if (this.inFlight === settled) this.inFlight = null;
    });
    this.inFlight = settled;
    return p.result;
  }
}

/** Consecutive failed probes before the network counts as unreachable. */
const FAILURES_TO_UNREACHABLE = 2;

/**
 * Debounces probe results: two consecutive failures mark the network
 * unreachable, one success clears it. In-memory, so a daemon restart restarts
 * the stretch (like `meteredSince`).
 */
export class ReachabilityTracker {
  private failures = 0;
  private firstFailureAt: Date | null = null;

  observe(ok: boolean, now: Date): void {
    if (ok) {
      this.failures = 0;
      this.firstFailureAt = null;
      return;
    }
    if (this.failures === 0) this.firstFailureAt = now;
    this.failures++;
  }

  /**
   * Restore a persisted unreachable state (daemon restart mid-outage) without
   * waiting for two fresh failures, so the first tick can't flip the mode back
   * to online for one probe interval. Only the way into unreachable is
   * debounced; one success still clears it.
   */
  seedUnreachable(since: Date): void {
    if (this.unreachable) return;
    this.failures = FAILURES_TO_UNREACHABLE;
    this.firstFailureAt = since;
  }

  get unreachable(): boolean {
    return this.failures >= FAILURES_TO_UNREACHABLE;
  }

  /** Start of the current unreachable stretch (its first failed probe); null while reachable. */
  get since(): Date | null {
    return this.unreachable ? this.firstFailureAt : null;
  }
}
