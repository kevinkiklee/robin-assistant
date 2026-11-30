/**
 * Alert-only weather hazards: NOAA SWPC geomagnetic aurora (Kp) and EPA AQI /
 * wildfire smoke (AirNow when AIRNOW_API_KEY is set, else Open-Meteo US AQI).
 *
 * Designed to be silent on normal days — fires deduped alerts through
 * `alert-store` + `notifyOperator` only when a threshold is crossed, and
 * silently resolves when conditions clear.
 */
import type { RobinDb } from '../../../brain/memory/db.ts';
import { listAlerts, recordAlert, resolveAlert } from '../../../kernel/runtime/alert-store.ts';
import { notifyOperator, type OperatorNotification } from '../../../lib/notify/operator.ts';
import { operatorTimeZone } from '../../../lib/operator-profile.ts';

export const SWPC_KP_URL =
  'https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json';
const FETCH_TIMEOUT_MS = 10_000;

/** Minimum planetary Kp index for photographic aurora visibility by latitude. */
export function auroraKpThreshold(lat: number): number {
  const abs = Math.abs(lat);
  if (abs >= 47) return 5;
  if (abs >= 40) return 6;
  if (abs >= 35) return 7;
  return 8;
}

export interface AuroraPeak {
  maxKp: number;
  noaaScale: string | null;
  peakTimeUtc: string;
  threshold: number;
}

/**
 * Parse NOAA SWPC `noaa-planetary-k-index-forecast.json` (array-of-arrays
 * starting with header `["time_tag","kp","observed","noaa_scale"]`) and find
 * the peak Kp inside [now - 3h, now + 24h].
 */
export function parseSwpcKpForecast(raw: unknown, lat: number, now: Date): AuroraPeak | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const threshold = auroraKpThreshold(lat);
  const startMs = now.getTime() - 3 * 3600_000;
  const endMs = now.getTime() + 24 * 3600_000;

  let best: AuroraPeak | null = null;
  for (let i = 1; i < raw.length; i++) {
    const row = raw[i];
    if (!Array.isArray(row) || row.length < 2) continue;
    const timeStr = String(row[0] ?? '').trim();
    const kp = Number.parseFloat(String(row[1] ?? ''));
    if (!timeStr || !Number.isFinite(kp)) continue;
    const iso = timeStr.includes('T') ? timeStr : `${timeStr.replace(' ', 'T')}Z`;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms) || ms < startMs || ms > endMs) continue;
    const scale = row[3] ? String(row[3]).trim() || null : null;
    if (!best || kp > best.maxKp) {
      best = { maxKp: Math.round(kp * 100) / 100, noaaScale: scale, peakTimeUtc: iso, threshold };
    }
  }
  return best && best.maxKp >= threshold ? best : null;
}

export interface AirQualityAlert {
  aqi: number;
  category: string;
  parameter: string;
  pm25?: number;
  source: 'airnow' | 'open-meteo';
}

export const AQI_ALERT_THRESHOLD = 101; // EPA "Unhealthy for Sensitive Groups"

export function aqiCategory(aqi: number): string {
  if (aqi >= 301) return 'Hazardous';
  if (aqi >= 201) return 'Very Unhealthy';
  if (aqi >= 151) return 'Unhealthy';
  if (aqi >= 101) return 'Unhealthy for Sensitive Groups';
  if (aqi >= 51) return 'Moderate';
  return 'Good';
}

export function parseAirNowCurrent(raw: unknown): AirQualityAlert | null {
  if (!Array.isArray(raw)) return null;
  let best: AirQualityAlert | null = null;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as {
      AQI?: number;
      ParameterName?: string;
      Category?: { Name?: string };
    };
    const aqi = Number(rec.AQI);
    if (!Number.isFinite(aqi) || aqi < AQI_ALERT_THRESHOLD) continue;
    if (!best || aqi > best.aqi) {
      best = {
        aqi: Math.round(aqi),
        category: rec.Category?.Name || aqiCategory(aqi),
        parameter: rec.ParameterName || 'AQI',
        source: 'airnow',
      };
    }
  }
  return best;
}

export function parseOpenMeteoAqi(raw: unknown): AirQualityAlert | null {
  if (!raw || typeof raw !== 'object') return null;
  const cur = (raw as { current?: { us_aqi?: number; pm2_5?: number } }).current;
  if (!cur) return null;
  const aqi = Number(cur.us_aqi);
  if (!Number.isFinite(aqi) || aqi < AQI_ALERT_THRESHOLD) return null;
  const pm25 = Number(cur.pm2_5);
  return {
    aqi: Math.round(aqi),
    category: aqiCategory(aqi),
    parameter: Number.isFinite(pm25) ? `PM2.5 ${pm25.toFixed(1)} µg/m³` : 'US AQI',
    pm25: Number.isFinite(pm25) ? pm25 : undefined,
    source: 'open-meteo',
  };
}

export interface HazardCheckResult {
  aurora: AuroraPeak | null;
  aqi: AirQualityAlert | null;
  fired: string[];
}

export async function checkWeatherHazards(opts: {
  db: RobinDb;
  fetch: typeof fetch;
  lat: number;
  lng: number;
  now: Date;
  timeZone?: string;
  airNowApiKey?: string;
  deliver?: (n: OperatorNotification) => Promise<unknown>;
}): Promise<HazardCheckResult> {
  const deliver = opts.deliver ?? ((n: OperatorNotification) => notifyOperator(n));
  const tz = opts.timeZone ?? operatorTimeZone();
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(opts.now);
  const safeDeliver = async (n: OperatorNotification) => {
    try {
      await deliver(n);
    } catch {
      // Best-effort notification: never fail the weather tick on transport errors.
    }
  };

  // 1) NOAA SWPC Kp forecast (best-effort, zero key)
  let aurora: AuroraPeak | null = null;
  let swpcOk = false;
  try {
    const r = await opts.fetch(SWPC_KP_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (r.ok) {
      aurora = parseSwpcKpForecast(await r.json(), opts.lat, opts.now);
      swpcOk = true;
    }
  } catch {
    aurora = null;
  }

  // 2) AirNow (if key set) else Open-Meteo US AQI (best-effort, zero key)
  let aqi: AirQualityAlert | null = null;
  let aqiOk = false;
  const airNowKey = opts.airNowApiKey ?? process.env.AIRNOW_API_KEY;
  try {
    if (airNowKey) {
      const url =
        `https://www.airnowapi.org/aq/observation/latLong/current/?format=application/json` +
        `&latitude=${opts.lat.toFixed(4)}&longitude=${opts.lng.toFixed(4)}&distance=50` +
        `&API_KEY=${encodeURIComponent(airNowKey)}`;
      const r = await opts.fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (r.ok) {
        aqi = parseAirNowCurrent(await r.json());
        aqiOk = true;
      }
    } else {
      const url =
        `https://air-quality-api.open-meteo.com/v1/air-quality` +
        `?latitude=${opts.lat.toFixed(4)}&longitude=${opts.lng.toFixed(4)}&current=us_aqi,pm2_5`;
      const r = await opts.fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (r.ok) {
        aqi = parseOpenMeteoAqi(await r.json());
        aqiOk = true;
      }
    }
  } catch {
    aqi = null;
  }

  const openKeys = new Set(
    listAlerts(opts.db, { includeAcked: true })
      .filter((a) => a.source === 'weather_hazard')
      .map((a) => a.key),
  );
  const fired: string[] = [];

  const auroraKey = `aurora:${day}`;
  if (aurora) {
    if (!openKeys.has(auroraKey)) {
      const scale = aurora.noaaScale ? ` (${aurora.noaaScale})` : '';
      const msg = `Aurora watch: NOAA SWPC forecast Kp ${aurora.maxKp}${scale} around ${aurora.peakTimeUtc.slice(11, 16)} UTC (threshold Kp ${aurora.threshold}).`;
      recordAlert(opts.db, {
        severity: 'info',
        source: 'weather_hazard',
        key: auroraKey,
        message: msg,
        context: { ...aurora },
      });
      await safeDeliver({
        title: 'Aurora watch',
        message: msg,
        silent: aurora.maxKp < aurora.threshold + 1,
      });
      fired.push(auroraKey);
    }
  } else if (swpcOk) {
    for (const k of openKeys) {
      if (k.startsWith('aurora:')) resolveAlert(opts.db, 'weather_hazard', k);
    }
  }

  const aqiKey = `aqi:${day}`;
  if (aqi) {
    if (!openKeys.has(aqiKey)) {
      const msg = `Air quality / smoke alert: US AQI ${aqi.aqi} (${aqi.category}, ${aqi.parameter}) via ${aqi.source}.`;
      recordAlert(opts.db, {
        severity: aqi.aqi >= 151 ? 'warning' : 'info',
        source: 'weather_hazard',
        key: aqiKey,
        message: msg,
        context: { ...aqi },
      });
      await safeDeliver({
        title: 'Air quality / smoke alert',
        message: msg,
        silent: aqi.aqi < 151,
      });
      fired.push(aqiKey);
    }
  } else if (aqiOk) {
    for (const k of openKeys) {
      if (k.startsWith('aqi:')) resolveAlert(opts.db, 'weather_hazard', k);
    }
  }

  return { aurora, aqi, fired };
}
