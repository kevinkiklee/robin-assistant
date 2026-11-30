import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { closeDb, openDb } from '../../../brain/memory/db.ts';
import { allMigrations, applyMigrations } from '../../../brain/memory/migrations/index.ts';
import {
  auroraKpThreshold,
  checkWeatherHazards,
  parseAirNowCurrent,
  parseOpenMeteoAqi,
  parseSwpcKpForecast,
} from './hazards.ts';

function freshDb() {
  const db = openDb(':memory:');
  applyMigrations(db, allMigrations);
  return db;
}

describe('weather hazards (SWPC aurora + AirNow/Open-Meteo AQI)', () => {
  it('scales aurora Kp threshold by latitude', () => {
    assert.equal(auroraKpThreshold(48.0), 5);
    assert.equal(auroraKpThreshold(41.0), 6);
    assert.equal(auroraKpThreshold(36.0), 7);
    assert.equal(auroraKpThreshold(30.0), 8);
  });

  it('parses SWPC Kp forecast and ignores quiet or out-of-window rows', () => {
    const now = new Date('2026-10-10T18:00:00Z');
    const quiet = parseSwpcKpForecast(
      [
        ['time_tag', 'kp', 'observed', 'noaa_scale'],
        ['2026-10-10 21:00:00', '3.33', 'predicted', null],
      ],
      41.0,
      now,
    );
    assert.equal(quiet, null);

    const storm = parseSwpcKpForecast(
      [
        ['time_tag', 'kp', 'observed', 'noaa_scale'],
        ['2026-10-10 21:00:00', '6.67', 'predicted', 'G3'],
        ['2026-10-15 00:00:00', '9.00', 'predicted', 'G5'], // >24h away, ignored
      ],
      41.0,
      now,
    );
    assert.ok(storm);
    assert.equal(storm.maxKp, 6.67);
    assert.equal(storm.noaaScale, 'G3');
  });

  it('parses AirNow and Open-Meteo AQI only at or above 101', () => {
    assert.equal(parseAirNowCurrent([{ AQI: 45, ParameterName: 'PM2.5' }]), null);
    const an = parseAirNowCurrent([
      { AQI: 142, ParameterName: 'PM2.5', Category: { Name: 'Unhealthy for Sensitive Groups' } },
    ]);
    assert.equal(an?.aqi, 142);
    assert.equal(an?.source, 'airnow');

    assert.equal(parseOpenMeteoAqi({ current: { us_aqi: 75, pm2_5: 18 } }), null);
    const om = parseOpenMeteoAqi({ current: { us_aqi: 162, pm2_5: 76.4 } });
    assert.equal(om?.aqi, 162);
    assert.equal(om?.category, 'Unhealthy');
  });

  it('fires once per day on hazard spike and dedupes on repeat ticks', async () => {
    const db = freshDb();
    const sent: string[] = [];
    const now = new Date('2026-10-10T18:00:00Z');
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('swpc.noaa.gov')) {
        return new Response(
          JSON.stringify([
            ['time_tag', 'kp', 'observed', 'noaa_scale'],
            ['2026-10-10 21:00:00', '7.00', 'predicted', 'G3'],
          ]),
        );
      }
      if (url.includes('air-quality-api.open-meteo.com')) {
        return new Response(JSON.stringify({ current: { us_aqi: 155, pm2_5: 65.2 } }));
      }
      return new Response('', { status: 404 });
    };

    try {
      const r1 = await checkWeatherHazards({
        db,
        fetch: fetchMock,
        lat: 41.0,
        lng: -89.0,
        now,
        timeZone: 'America/Chicago',
        airNowApiKey: '',
        deliver: async (n) => {
          sent.push(n.message);
        },
      });
      assert.equal(r1.fired.length, 2);
      assert.equal(sent.length, 2);

      // Second call same local evening (across UTC midnight in America/Chicago) dedupes cleanly
      const r2 = await checkWeatherHazards({
        db,
        fetch: fetchMock,
        lat: 41.0,
        lng: -89.0,
        now: new Date('2026-10-11T01:00:00Z'), // 8pm CDT on Oct 10
        timeZone: 'America/Chicago',
        airNowApiKey: '',
        deliver: async () => {
          throw new Error('transport down');
        },
      });
      assert.equal(r2.fired.length, 0);
      assert.equal(sent.length, 2);
    } finally {
      closeDb(db);
    }
  });
});
