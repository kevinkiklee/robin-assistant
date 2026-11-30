import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PROBE_HOSTS,
  probeReachable,
  ReachabilityTracker,
  SingleFlightProbe,
} from './reachability.ts';

const t0 = new Date('2030-03-15T10:00:00.000Z');
const later = (s: number) => new Date(t0.getTime() + s * 1000);

test('reachability debounces a single failure', () => {
  const r = new ReachabilityTracker();
  assert.equal(r.unreachable, false);
  r.observe(false, t0);
  assert.equal(r.unreachable, false, 'one failed probe is a blip');
  assert.equal(r.since, null);
  r.observe(true, later(30));
  r.observe(false, later(60));
  assert.equal(r.unreachable, false, 'a success in between resets the count');
});

test('two failures mark unreachable, one success clears', () => {
  const r = new ReachabilityTracker();
  r.observe(false, t0);
  r.observe(false, later(30));
  assert.equal(r.unreachable, true);
  assert.deepEqual(r.since, t0, 'the stretch starts at the first failure');
  r.observe(false, later(60));
  assert.deepEqual(r.since, t0, 'later failures keep the start (manual-wins depends on it)');
  r.observe(true, later(90));
  assert.equal(r.unreachable, false);
  assert.equal(r.since, null);
});

// probeReachable with injected lookup/fetch: no test touches the real network.
test('probe: any HTTP response is reachable, even an error status', async () => {
  let method: string | undefined;
  const ok = await probeReachable({
    lookup: async () => undefined,
    fetch: async (_url, init) => {
      method = init?.method;
      return new Response(null, { status: 503 });
    },
  });
  assert.equal(ok, true);
  assert.equal(method, 'HEAD');
});

test('probe: a DNS failure is unreachable and skips the fetch', async () => {
  let fetched = false;
  const ok = await probeReachable({
    lookup: async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    },
    fetch: async () => {
      fetched = true;
      return new Response(null);
    },
  });
  assert.equal(ok, false);
  assert.equal(fetched, false);
});

test('probe: a fetch error is unreachable', async () => {
  const ok = await probeReachable({
    lookup: async () => undefined,
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(ok, false);
});

test('probe: a hung lookup or fetch resolves false at the timeout', async () => {
  const never = () => new Promise<never>(() => {});
  const t = Date.now();
  assert.equal(await probeReachable({ timeoutMs: 50, lookup: never, fetch: never }), false);
  assert.equal(
    await probeReachable({ timeoutMs: 50, lookup: async () => undefined, fetch: never }),
    false,
  );
  assert.ok(Date.now() - t < 2000, 'bounded by timeoutMs, not the network');
});

test('probe: the fetch gets an abort signal and the configured host', async () => {
  let seen: { url: string; signal: AbortSignal | null | undefined } | undefined;
  let looked: string | undefined;
  await probeReachable({
    host: 'example.test',
    lookup: async (h) => {
      looked = h;
    },
    fetch: async (url, init) => {
      seen = { url: String(url), signal: init?.signal };
      return new Response(null);
    },
  });
  assert.equal(looked, 'example.test');
  assert.equal(seen?.url, 'https://example.test/');
  assert.ok(seen?.signal instanceof AbortSignal);
});

test('single-flight probe: skips while the previous attempt is pending, runs again once it settles', async () => {
  let release: () => void = () => {};
  let lookups = 0;
  const probe = new SingleFlightProbe({
    timeoutMs: 20,
    host: 'probe.test',
    lookup: () => {
      lookups++;
      return new Promise<void>((r) => {
        release = r;
      });
    },
    fetch: async () => new Response(null),
  });
  assert.equal(await probe.run(), false, 'verdict at the deadline');
  assert.equal(await probe.run(), null, 'lookup still pending: skipped');
  assert.equal(lookups, 1);
  release();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await probe.run(), false, 'settled: a new attempt runs');
  assert.equal(lookups, 2);
});

const failDns = async () => {
  throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
};

test('probe: by default asks both the Gemini and the Anthropic host', async () => {
  const looked: string[] = [];
  await probeReachable({
    lookup: async (h) => {
      looked.push(h);
    },
    fetch: async () => new Response(null),
  });
  assert.deepEqual(looked.sort(), [...PROBE_HOSTS].sort());
  assert.ok(PROBE_HOSTS.includes('api.anthropic.com'));
  assert.ok(PROBE_HOSTS.includes('generativelanguage.googleapis.com'));
});

test('probe: one host failing (DNS filter, provider outage) is still reachable', async () => {
  for (const down of PROBE_HOSTS) {
    const ok = await probeReachable({
      lookup: (h) => (h === down ? failDns() : Promise.resolve()),
      fetch: async () => new Response(null),
    });
    assert.equal(ok, true, `${down} down alone`);
  }
});

test('probe: unreachable only when both hosts fail', async () => {
  assert.equal(
    await probeReachable({ lookup: failDns, fetch: async () => new Response(null) }),
    false,
  );
});

test('probe: one host hanging and the other failing still resolves false within the cap', async () => {
  const t = Date.now();
  const ok = await probeReachable({
    timeoutMs: 50,
    lookup: (h) => (h === PROBE_HOSTS[0] ? new Promise<never>(() => {}) : failDns()),
    fetch: async () => new Response(null),
  });
  assert.equal(ok, false);
  assert.ok(Date.now() - t < 2000);
});

test('probe: a fast host answers without waiting for a hung one', async () => {
  const t = Date.now();
  const ok = await probeReachable({
    timeoutMs: 5000,
    lookup: (h) => (h === PROBE_HOSTS[0] ? new Promise<never>(() => {}) : Promise.resolve()),
    fetch: async () => new Response(null),
  });
  assert.equal(ok, true);
  assert.ok(Date.now() - t < 1000, 'resolved on the first success, not the deadline');
});
