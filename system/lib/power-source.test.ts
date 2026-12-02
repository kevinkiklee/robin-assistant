import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isOnBattery } from './power-source.ts';

describe('isOnBattery', () => {
  it('parses Battery Power as true and AC Power as false', () => {
    const batt =
      "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234)\t72%; discharging; 3:10 remaining present: true\n";
    const ac =
      "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234)\t100%; charged; 0:00 remaining present: true\n";

    assert.equal(isOnBattery({ probe: () => batt, cacheMs: 0 }), true);
    assert.equal(isOnBattery({ probe: () => ac, cacheMs: 0 }), false);
  });

  it('returns false on empty or unrecognized pmset output', () => {
    assert.equal(isOnBattery({ probe: () => '', cacheMs: 0 }), false);
    assert.equal(isOnBattery({ probe: () => 'unknown status', cacheMs: 0 }), false);
  });

  it('caches the probe result for cacheMs (default 60s) and refreshes after expiry', () => {
    let calls = 0;
    let now = 100_000;
    let output = "Now drawing from 'Battery Power'\n";
    const probe = () => {
      calls++;
      return output;
    };

    assert.equal(isOnBattery({ probe, now }), true);
    assert.equal(calls, 1);

    // Within 60s window: cached value returned without re-probing.
    output = "Now drawing from 'AC Power'\n";
    now += 59_999;
    assert.equal(isOnBattery({ probe, now }), true);
    assert.equal(calls, 1);

    // At >= 60s: cache expired, re-probes.
    now += 1;
    assert.equal(isOnBattery({ probe, now }), false);
    assert.equal(calls, 2);
  });

  it('does not share stale cache across distinct probe functions', () => {
    assert.equal(isOnBattery({ probe: () => "Now drawing from 'Battery Power'" }), true);
    assert.equal(isOnBattery({ probe: () => "Now drawing from 'AC Power'" }), false);
  });

  it('returns false when probe throws an error', () => {
    assert.equal(
      isOnBattery({
        probe: () => {
          throw new Error('pmset unavailable');
        },
        cacheMs: 0,
      }),
      false,
    );
  });

  it('returns false on non-darwin platforms without invoking probe', () => {
    let called = false;
    const probe = () => {
      called = true;
      return "Now drawing from 'Battery Power'\n";
    };
    assert.equal(isOnBattery({ platform: 'linux', probe, cacheMs: 0 }), false);
    assert.equal(isOnBattery({ platform: 'win32', probe, cacheMs: 0 }), false);
    assert.equal(called, false);
  });
});
