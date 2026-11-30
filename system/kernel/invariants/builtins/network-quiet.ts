import { inReconnectGrace } from '../../../lib/power-auto/rules.ts';
import type { Policies } from '../../config/schema.ts';

/** Policy access for invariants that judge network-fed integration state. */
export interface NetworkQuietOptions {
  /** Omitted → never quiet (the invariant judges as before). */
  policies?: () => Policies;
  now?: () => Date;
}

/**
 * True while integration ticks are held by the network mode (local-only /
 * offline, e.g. the `unreachable` rule) or inside the reconnect grace after it
 * returns to online: counters left over from the outage say nothing new until
 * the integrations have had a chance to tick again. An unreadable policy is
 * never quiet, so a broken config can't hide a real fault.
 */
export function networkQuiet(opts: NetworkQuietOptions): boolean {
  if (!opts.policies) return false;
  let net: Policies['network'];
  try {
    net = opts.policies().network;
  } catch {
    return false;
  }
  if (net.mode !== 'online') return true;
  return inReconnectGrace(net, opts.now?.() ?? new Date());
}
