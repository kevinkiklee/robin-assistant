import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { loadPolicies } from '../../kernel/config/load.ts';
import type { Policies } from '../../kernel/config/schema.ts';
import { createLogger } from '../logging/logger.ts';
import { resolveUserDataDir } from '../paths.ts';
import {
  type BatteryState,
  type NetworkPathState,
  readBatteryStateMacOS,
  readLowPowerModeMacOS,
  readNetworkPathMacOS,
} from './macos.ts';
import { ReachabilityTracker, SingleFlightProbe } from './reachability.ts';
import { decideNetwork, decidePower, hasReason } from './rules.ts';

const CHECK_INTERVAL_MS = 30_000; // every 30s
/** While reachable on a metered path, probe this often instead of every tick. */
const METERED_PROBE_INTERVAL_MS = 5 * 60_000;
/** How long the probe cadence trusts a network-path read when no `on_metered` rule reads it anyway. */
const NETPATH_CACHE_MS = 5 * 60_000;

export interface PowerAutoMonitorOptions {
  pollIntervalMs?: number;
  /** Optional override for testing — read battery state from this function instead of pmset */
  readBattery?: () => Promise<BatteryState>;
  /** Test override for the Low Power Mode probe. */
  readLowPowerMode?: () => Promise<boolean | null>;
  /** Test override for the network-path (metered) probe. */
  readNetworkPath?: () => Promise<NetworkPathState>;
  /** Test override for the internet-reachability probe (DNS + HEAD, 3 s cap).
   *  null = skipped (a previous probe is still in flight): no observation. */
  probeReachable?: () => Promise<boolean | null>;
  /** Test override for the clock. */
  now?: () => Date;
}

export class PowerAutoMonitor {
  private timer: NodeJS.Timeout | null = null;
  private log = createLogger({ module: 'power-auto' });
  private meteredSince: Date | null = null;
  private reachability = new ReachabilityTracker();
  private defaultProbe = new SingleFlightProbe();
  private lastProbe: { at: number; ok: boolean } | null = null;
  /** Last network-path read (a subprocess), reused for the probe cadence for NETPATH_CACHE_MS. */
  private pathCache: { at: number; path: NetworkPathState } | null = null;

  constructor(private opts: PowerAutoMonitorOptions = {}) {}

  start(): void {
    if (this.timer) return;
    // One-time visibility into the effective auto-power config. `auto_resume_on_ac`
    // used to be a silent no-op without `on_battery_below_pct`; log the real shape
    // so a misconfigured policy is diagnosable instead of mysteriously inert.
    try {
      const policies = loadPolicies(resolveUserDataDir());
      this.log.info(
        {
          auto_resume_on_ac: policies.power.auto.auto_resume_on_ac ?? true,
          on_battery_below_pct: policies.power.auto.on_battery_below_pct ?? null,
          on_low_power_mode: policies.power.auto.on_low_power_mode ?? null,
          quiet_hours: policies.power.auto.quiet_hours ?? null,
          on_metered: policies.network.on_metered ?? null,
        },
        'power auto-monitor started',
      );
    } catch {
      // no config yet — nothing to report
    }
    const interval = this.opts.pollIntervalMs ?? CHECK_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.tick();
    }, interval);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Whether this tick probes reachability. Never under a manual non-online
   * mode (the result can't change it: manual choices are never loosened or
   * overridden by the unreachable rule). Every tick while the last probe failed,
   * so an outage and its recovery are seen fast. While reachable on a metered
   * path (hotspot, Low Data Mode), every METERED_PROBE_INTERVAL_MS instead,
   * to keep the HEAD requests off a paid link. The path read is a subprocess:
   * with an `on_metered` rule the tick reads it anyway (shared); without one it
   * is read at most every NETPATH_CACHE_MS, so a steady reachable link doesn't
   * spawn one every 30 s.
   */
  private async shouldProbe(
    net: Policies['network'],
    now: Date,
    readPath: () => Promise<NetworkPathState>,
  ): Promise<boolean> {
    if (net.set_by === 'user' && net.mode !== 'online') return false;
    const last = this.lastProbe;
    if (!last?.ok || this.reachability.unreachable) return true;
    if (now.getTime() - last.at >= METERED_PROBE_INTERVAL_MS) return true;
    const cached = this.pathCache;
    const p =
      !net.on_metered && cached && now.getTime() - cached.at < NETPATH_CACHE_MS
        ? cached.path
        : await readPath();
    return !(p.available && p.metered);
  }

  async tick(): Promise<void> {
    const userData = resolveUserDataDir();
    let policies: Policies;
    try {
      policies = loadPolicies(userData);
    } catch {
      return; // no config to act on
    }
    const now = this.opts.now?.() ?? new Date();
    const net = policies.network;

    // A restart mid-outage starts with an empty tracker; resume the persisted
    // state so the first tick doesn't restore `online` for one interval.
    if (net.set_by === 'auto' && hasReason(net.reason, 'unreachable')) {
      const since = net.since ? new Date(net.since) : now;
      this.reachability.seedUnreachable(Number.isFinite(since.getTime()) ? since : now);
    }

    let path: NetworkPathState | null = null;
    const readPath = async () => {
      if (!path) {
        path = await (this.opts.readNetworkPath ?? readNetworkPathMacOS)();
        this.pathCache = { at: now.getTime(), path };
      }
      return path;
    };

    if (await this.shouldProbe(net, now, readPath)) {
      const reachable = await (this.opts.probeReachable ?? (() => this.defaultProbe.run()))();
      if (reachable !== null) {
        this.lastProbe = { at: now.getTime(), ok: reachable };
        const wasUnreachable = this.reachability.unreachable;
        this.reachability.observe(reachable, now);
        if (this.reachability.unreachable !== wasUnreachable) {
          this.log.info(
            { unreachable: this.reachability.unreachable },
            this.reachability.unreachable ? 'internet unreachable' : 'internet reachable again',
          );
        }
        // The probe can take up to 3 s: re-read so a manual mode change made
        // meanwhile isn't overwritten with the stale copy below.
        try {
          policies = loadPolicies(userData);
        } catch {
          return;
        }
      }
    }
    const auto = policies.power.auto;

    // Probe only what a configured rule needs: each probe is a subprocess.
    const battery = await (this.opts.readBattery ?? readBatteryStateMacOS)();
    const lowPowerMode =
      auto.on_low_power_mode === 'paused'
        ? await (this.opts.readLowPowerMode ?? readLowPowerModeMacOS)()
        : null;
    let metered: boolean | null = null;
    if (policies.network.on_metered) {
      const p = await readPath();
      metered = p.available ? p.metered : null;
    }
    // In-memory, so a daemon restart restarts the stretch: a manual override made
    // while on a metered network is re-applied once after a restart.
    if (metered === true) this.meteredSince ??= now;
    else this.meteredSince = null;

    const powerPatch = decidePower(policies.power, { now, battery, lowPowerMode });
    const networkPatch = decideNetwork(policies.network, auto.quiet_hours, {
      now,
      metered,
      meteredSince: this.meteredSince,
      unreachable: this.reachability.unreachable,
      unreachableSince: this.reachability.since,
    });
    if (!powerPatch && !networkPatch) return;

    const next: Policies = {
      ...policies,
      power: powerPatch ? { ...policies.power, ...powerPatch } : policies.power,
      network: networkPatch ? { ...policies.network, ...networkPatch } : policies.network,
    };
    writeFileSync(join(userData, 'config', 'policies.yaml'), stringifyYaml(next));
    if (powerPatch) {
      this.log.warn(
        { state: powerPatch.state, reason: powerPatch.reason ?? null, percent: battery.percent },
        powerPatch.state === 'paused' ? 'auto-pause' : 'auto-resume',
      );
    }
    if (networkPatch) {
      this.log.warn(
        { from: policies.network.mode, to: networkPatch.mode, reason: networkPatch.reason ?? null },
        'auto network mode',
      );
    }
  }
}
