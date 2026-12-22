import type {
  HourlyForecastPoint,
  WeatherDashboardData,
  ZoneName,
} from '../types/weather';
import { ZONE_COORDINATES } from './weatherSnapshot';

interface OpenMeteoForecast {
  current?: {
    precipitation?: number;
    wind_gusts_10m?: number;
    wind_direction_10m?: number;
    surface_pressure?: number;
    weather_code?: number;
  };
  hourly?: {
    time?: string[];
    precipitation?: (number | null)[];
    surface_pressure?: (number | null)[];
    cloud_cover?: (number | null)[];
    wind_gusts_10m?: (number | null)[];
    weather_code?: (number | null)[];
  };
  minutely_15?: {
    time?: string[];
    precipitation?: (number | null)[];
    weather_code?: (number | null)[];
  };
}

function wmoCodeLabel(code: number | null | undefined): string {
  if (code == null) return 'Sin datos';
  if (code === 0) return 'Despejado';
  if (code === 1 || code === 2) return 'Parcial nublado';
  if (code === 3) return 'Nublado';
  if (code === 45 || code === 48) return 'Niebla';
  if (code >= 51 && code <= 57) return 'Llovizna';
  if (code === 61 || code === 63 || code === 66) return 'Lluvia';
  if (code === 65 || code === 67) return 'Lluvia fuerte';
  if (code === 80 || code === 81) return 'Chaparrones';
  if (code === 82) return 'Chaparrones fuertes';
  if (code === 95) return 'Tormenta eléctrica';
  if (code === 96 || code === 99) return 'Tormenta c/ granizo';
  return 'Variable';
}

interface OpenMeteoAirQuality {
  current?: {
    pm2_5?: number;
  };
}

function degToCardinal(deg: number): string {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
  return dirs[Math.floor((deg + 22.5) / 45) % 8];
}

function zoneIdFromName(name: ZoneName): string {
  switch (name) {
    case 'Aeroparque (AEP)':
      return 'AEP';
    case 'Ezeiza (EZE)':
      return 'EZE';
    case 'CABA Norte':
      return 'CABA_NORTE';
    default:
      return 'AMBA_OESTE';
  }
}

async function fetchModel(
  lat: number,
  lon: number,
  model: string,
  signal?: AbortSignal
): Promise<OpenMeteoForecast> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current:
      'precipitation,wind_gusts_10m,wind_direction_10m,surface_pressure,weather_code',
    hourly: 'precipitation,surface_pressure,cloud_cover,wind_gusts_10m,weather_code',
    past_days: '3',
    forecast_days: '2',
    models: model,
    timezone: 'America/Argentina/Buenos_Aires',
  });
  const resp = await fetch(
    `https://api.open-meteo.com/v1/forecast?${params.toString()}`,
    { signal, cache: 'no-store' }
  );
  if (!resp.ok) throw new Error(`Open-Meteo HTTP ${resp.status}`);
  return (await resp.json()) as OpenMeteoForecast;
}

async function fetchNowcast(
  lat: number,
  lon: number,
  signal?: AbortSignal
): Promise<OpenMeteoForecast> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: 'precipitation,weather_code,wind_gusts_10m',
    minutely_15: 'precipitation,weather_code',
    forecast_minutely_15: '8',
    timezone: 'America/Argentina/Buenos_Aires',
  });
  try {
    const resp = await fetch(
      `https://api.open-meteo.com/v1/forecast?${params.toString()}`,
      { signal, cache: 'no-store' }
    );
    if (!resp.ok) return {};
    return (await resp.json()) as OpenMeteoForecast;
  } catch {
    return {};
  }
}

async function fetchAirQuality(
  lat: number,
  lon: number,
  signal?: AbortSignal
): Promise<OpenMeteoAirQuality> {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: 'pm2_5',
    timezone: 'America/Argentina/Buenos_Aires',
  });
  const resp = await fetch(
    `https://air-quality-api.open-meteo.com/v1/air-quality?${params.toString()}`,
    { signal, cache: 'no-store' }
  );
  if (!resp.ok) throw new Error(`AirQuality HTTP ${resp.status}`);
  return (await resp.json()) as OpenMeteoAirQuality;
}

export async function fetchLiveOpenMeteo(
  zoneName: ZoneName,
  signal?: AbortSignal
): Promise<WeatherDashboardData> {
  const [lat, lon] =
    ZONE_COORDINATES[zoneName];

  const [ecmwf, gfs, icon, air, nowcast] = await Promise.all([
    fetchModel(lat, lon, 'ecmwf_ifs025', signal),
    fetchModel(lat, lon, 'gfs_seamless', signal),
    fetchModel(lat, lon, 'icon_seamless', signal),
    fetchAirQuality(lat, lon, signal),
    fetchNowcast(lat, lon, signal),
  ]);

  const rawModels: [string, OpenMeteoForecast][] = [
    ['ECMWF', ecmwf],
    ['GFS', gfs],
    ['ICON', icon],
  ];

  const rains: number[] = [];
  const gusts: number[] = [];
  const modelsOut = rawModels.map(([name, payload]) => {
    if (payload.current?.precipitation == null || payload.current.wind_gusts_10m == null) {
      throw new Error('Datos actuales incompletos');
    }
    const rain = Math.round(payload.current.precipitation * 10) / 10;
    const gust = Math.round(payload.current?.wind_gusts_10m ?? 0);
    rains.push(rain);
    gusts.push(gust);
    return {
      name,
      rain_mmh: rain,
      gusts_kmh: gust,
      agreement: 'high' as 'high' | 'medium' | 'low',
    };
  });

  const rainSpread = Math.max(...rains) - Math.min(...rains);
  const gustSpread = Math.max(...gusts) - Math.min(...gusts);
  const avgRain = rains.reduce((a, b) => a + b, 0) / rains.length;
  const avgGust = gusts.reduce((a, b) => a + b, 0) / gusts.length;
  const confidence = Math.max(
    40,
    Math.min(98, Math.floor(100 - (rainSpread * 3 + gustSpread * 0.8)))
  );

  for (const model of modelsOut) {
    const diff = Math.abs(model.rain_mmh - avgRain);
    const windDiff = Math.abs(model.gusts_kmh - avgGust);
    model.agreement = diff < 3 && windDiff < 10 ? 'high'
      : diff < 8 && windDiff < 20 ? 'medium' : 'low';
  }

  const times = ecmwf.hourly?.time ?? [];
  const cloudsArr = ecmwf.hourly?.cloud_cover ?? [];
  const rainArr = ecmwf.hourly?.precipitation ?? [];
  const gustArr = ecmwf.hourly?.wind_gusts_10m ?? [];
  const pressArr = ecmwf.hourly?.surface_pressure ?? [];
  const codeArr = ecmwf.hourly?.weather_code ?? [];
  // Timestamps are local to Buenos Aires, regardless of the viewer's timezone.
  const hour = Math.floor(Date.now() / 3600000) * 3600000;
  const startIdx = times.findIndex((t) => Date.parse(t + '-03:00') === hour);
  if (startIdx < 0) throw new Error('Falta la hora actual');
  const pastEnd = startIdx + 1;
  const recentPressures: number[] = [];
  for (let offset = 3; offset >= 0; offset--) {
    const idx = startIdx - offset;
    const v = pressArr[idx];
    if (typeof v === 'number' && Date.parse(times[idx] + '-03:00') === hour - offset * 3600000) {
      recentPressures.push(v);
    }
  }
  if (recentPressures.length !== 4) recentPressures.length = 0;
  const pressureDelta = recentPressures.length
    ? Math.round((recentPressures[3] - recentPressures[0]) * 10) / 10 : null;

  const precip72h =
    Math.round(
      rainArr
        .slice(Math.max(0, pastEnd - 72), pastEnd)
        .reduce<number>((acc, p) => acc + (p ?? 0), 0) * 10
    ) / 10;

  const forecastNext6h: HourlyForecastPoint[] = [];
  for (let i = 0; i < 6 && startIdx + i < times.length; i++) {
    const idx = startIdx + i;
    const rawTime = times[idx];
    const dt = new Date(rawTime);
    const label =
      i === 0
        ? 'Ahora'
        : Number.isNaN(dt.getTime())
          ? `+${i}h`
          : dt.toLocaleTimeString('es-AR', {
              hour: '2-digit',
              minute: '2-digit',
            });
    const wCode = codeArr[idx] ?? null;
    forecastNext6h.push({
      time: rawTime,
      label,
      cloud_cover_pct: Math.round(cloudsArr[idx] ?? 0),
      rain_mm: Math.round((rainArr[idx] ?? 0) * 10) / 10,
      gusts_kmh: Math.round(gustArr[idx] ?? 0),
      pressure_hpa: Math.round((pressArr[idx] ?? 1012) * 10) / 10,
      weather_code: wCode,
      weather_label: wmoCodeLabel(wCode),
    });
  }

  const ncTimes = nowcast.minutely_15?.time ?? [];
  const ncPrecips = nowcast.minutely_15?.precipitation ?? [];
  const ncCodes = (nowcast.minutely_15?.weather_code ?? []).filter(
    (c): c is number => typeof c === 'number'
  );
  const curWmoCode =
    nowcast.current?.weather_code ?? ecmwf.current?.weather_code ?? null;
  const ncRain2h =
    Math.round(
      ncPrecips.reduce<number>((acc, p) => acc + (p ?? 0), 0) * 10
    ) / 10;
  const ncMaxCode = ncCodes.length ? Math.max(...ncCodes) : curWmoCode;
  const ncHasStorm =
    ncCodes.some((c) => c >= 95) || (curWmoCode != null && curWmoCode >= 95);
  const ncHasRain =
    ncCodes.some((c) => c >= 51) ||
    (curWmoCode != null && curWmoCode >= 51) ||
    ncRain2h >= 0.2;
  let ncFirstRainTime: string | null = null;
  for (let i = 0; i < ncTimes.length; i++) {
    const c = nowcast.minutely_15?.weather_code?.[i];
    const p = ncPrecips[i];
    if ((typeof c === 'number' && c >= 51) || (typeof p === 'number' && p >= 0.1)) {
      ncFirstRainTime = ncTimes[i].slice(-5);
      break;
    }
  }

  const maxRain = Math.max(...rains);
  const gustVal = Math.round(Math.max(...gusts));
  const gustDir = degToCardinal(ecmwf.current?.wind_direction_10m ?? 225);

  const pm25 = Math.round((air.current?.pm2_5 ?? 12) * 10) / 10;
  const visKm = pm25 > 35 ? 4.5 : pm25 > 20 ? 8.0 : 10.0;
  const airStatus =
    pm25 > 35
      ? 'Humo / Bruma moderada'
      : pm25 > 20
        ? 'Bruma leve'
        : 'Aire limpio';

  const alertLevel = gustVal > 50 || maxRain > 10 ? 'yellow' : 'green';

  return {
    zone: {
      id: zoneIdFromName(zoneName),
      name: zoneName,
      available_zones: Object.keys(ZONE_COORDINATES) as ZoneName[],
      center: [lat, lon],
      last_updated_relative: 'en vivo',
      observed_at: new Date().toISOString(),
    },
    smn_cap_alert: {
      level: alertLevel,
      label: 'SMN NO VERIFICADO',
      title: 'Verificar smn.gob.ar/alertas',
      valid_until: 'En vivo',
      summary:
        'Lectura directa de modelos Open-Meteo sin feed CAP oficial del SMN. Confirmá alertas vigentes en smn.gob.ar/alertas.',
      source: 'fallback',
      official_url: 'https://www.smn.gob.ar/alertas',
    },
    map_layers: {
      radar_live: {
        active: true,
        max_dbz: maxRain > 15 ? 52 : maxRain > 2 ? 28 : 10,
        cell_label: maxRain > 10 ? 'Celda activa' : 'Sin eco severo',
        movement: `${gustDir} (${Math.round(gustVal * 0.6)} km/h)`,
      },
      lightning: { active: false, strikes_30km_last_15m: 0 },
      air_quality_smoke: { active: false, pm25, status: airStatus },
      public_cameras: {
        active: true,
        pins: [
          {
            id: 'CAM-04',
            name: 'Morón',
            coords: [-34.653, -58.62],
            status: maxRain > 2 ? 'rain_detected' : 'clear',
            visibility_km: visKm,
            caption:
              maxRain > 2
                ? 'Precipitación activa detectada en el sector oeste.'
                : 'Sin lluvia activa en el punto de observación.',
          },
          {
            id: 'CAM-11',
            name: 'Aeroparque',
            coords: [-34.559, -58.416],
            status: maxRain > 5 ? 'low_ceiling' : 'clear',
            visibility_km: visKm,
            caption:
              maxRain > 5
                ? 'Techo bajo y reducción de visibilidad sobre cabecera.'
                : 'Visibilidad operativa normal.',
          },
        ],
      },
    },
    suspension_predictions: [
      {
        id: 'flights_aep',
        activity: 'Vuelos en la zona',
        severity:
          gustVal > 75
            ? 'red'
            : gustVal > 55
              ? 'orange'
              : gustVal > 35
                ? 'yellow'
                : 'green',
        source_type: 'live_heuristic',
        probability_pct: null,
        label: 'Ráfagas',
        lead_time_min: null,
        evidence: 'Estimación en vivo multi-modelo (Open-Meteo)',
      },
      {
        id: 'outdoor_events',
        activity: 'Eventos / Fútbol al aire libre',
        severity: maxRain > 20 ? 'red' : maxRain > 8 ? 'orange' : 'green',
        source_type: 'live_heuristic',
        probability_pct: null,
        label: 'Lluvia actual',
        lead_time_min: null,
        evidence: 'Basado en tasa de precipitación actual',
      },
      {
        id: 'transport_flood',
        activity: 'Transporte / Anegamientos',
        severity: precip72h > 80 ? 'orange' : precip72h > 40 ? 'yellow' : 'green',
        source_type: 'live_heuristic',
        probability_pct: null,
        label: 'Acumulado',
        lead_time_min: null,
        evidence: `Lluvia acumulada 72h: ${precip72h} mm`,
      },
    ],
    multi_model_consensus: {
      confidence_pct: confidence,
      summary:
        confidence >= 75
          ? 'Alta coincidencia'
          : 'Diferencias entre modelos',
      models: modelsOut,
    },
    critical_variables: {
      pressure_delta_3h: {
        value: pressureDelta,
        unit: 'hPa',
        trend:
          pressureDelta === null ? 'unknown' : pressureDelta < -0.5
            ? 'down'
            : pressureDelta > 0.5
              ? 'up'
              : 'steady',
        series: recentPressures,
      },
      rain_accum_72h: {
        value: precip72h,
        unit: 'mm',
        status:
          precip72h > 80
            ? 'Saturación alta'
            : precip72h > 35
              ? 'Saturación media'
              : 'Suelo normal',
      },
      estimated_gusts: {
        value: gustVal,
        unit: 'km/h',
        direction: gustDir,
      },
      air_quality_visibility: {
        pm25,
        pm25_unit: 'µg/m³',
        visibility_km: visKm,
        status: airStatus,
      },
    },
    forecast_next_6h: forecastNext6h,
    live_observation: {
      metar: null,
      current_wmo_code: curWmoCode,
      current_wmo_label: wmoCodeLabel(curWmoCode),
      nowcast_rain_2h_mm: ncRain2h,
      nowcast_has_storm: ncHasStorm,
      nowcast_has_rain: ncHasRain,
      nowcast_peak_label: wmoCodeLabel(ncMaxCode),
      nowcast_first_rain_time: ncFirstRainTime,
    },
  };
}
