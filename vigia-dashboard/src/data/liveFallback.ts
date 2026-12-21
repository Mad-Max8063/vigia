import type {
  HourlyForecastPoint,
  WeatherDashboardData,
  ZoneName,
} from '../types/weather';
import { WEATHER_SNAPSHOT, ZONE_COORDINATES } from './weatherSnapshot';

interface OpenMeteoForecast {
  current?: {
    precipitation?: number;
    wind_gusts_10m?: number;
    wind_direction_10m?: number;
    surface_pressure?: number;
  };
  hourly?: {
    time?: string[];
    precipitation?: (number | null)[];
    surface_pressure?: (number | null)[];
    cloud_cover?: (number | null)[];
    wind_gusts_10m?: (number | null)[];
  };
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
    current: 'precipitation,wind_gusts_10m,wind_direction_10m,surface_pressure',
    hourly: 'precipitation,surface_pressure,cloud_cover,wind_gusts_10m',
    past_days: '3',
    forecast_days: '2',
    models: model,
    timezone: 'America/Argentina/Buenos_Aires',
  });
  const resp = await fetch(
    `https://api.open-meteo.com/v1/forecast?${params.toString()}`,
    { signal }
  );
  if (!resp.ok) throw new Error(`Open-Meteo HTTP ${resp.status}`);
  return (await resp.json()) as OpenMeteoForecast;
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
    { signal }
  );
  if (!resp.ok) throw new Error(`AirQuality HTTP ${resp.status}`);
  return (await resp.json()) as OpenMeteoAirQuality;
}

export async function fetchLiveOpenMeteo(
  zoneName: ZoneName,
  signal?: AbortSignal
): Promise<WeatherDashboardData> {
  const [lat, lon] =
    ZONE_COORDINATES[zoneName] ?? WEATHER_SNAPSHOT.zone.center;

  const [ecmwf, gfs, icon, air] = await Promise.all([
    fetchModel(lat, lon, 'ecmwf_ifs025', signal),
    fetchModel(lat, lon, 'gfs_seamless', signal),
    fetchModel(lat, lon, 'icon_seamless', signal),
    fetchAirQuality(lat, lon, signal),
  ]);

  const rawModels: [string, OpenMeteoForecast][] = [
    ['ECMWF', ecmwf],
    ['GFS', gfs],
    ['ICON', icon],
  ];

  const rains: number[] = [];
  const gusts: number[] = [];
  const modelsOut = rawModels.map(([name, payload]) => {
    const rain = Math.round((payload.current?.precipitation ?? 0) * 10) / 10;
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
  const confidence = Math.max(
    40,
    Math.min(98, Math.floor(100 - (rainSpread * 3 + gustSpread * 0.8)))
  );

  for (const model of modelsOut) {
    const diff = Math.abs(model.rain_mmh - avgRain);
    model.agreement = diff < 3 ? 'high' : diff < 8 ? 'medium' : 'low';
  }

  const times = ecmwf.hourly?.time ?? [];
  const cloudsArr = ecmwf.hourly?.cloud_cover ?? [];
  const rainArr = ecmwf.hourly?.precipitation ?? [];
  const gustArr = ecmwf.hourly?.wind_gusts_10m ?? [];
  const pressArr = ecmwf.hourly?.surface_pressure ?? [];
  const nowMs = Date.now();
  let startIdx = times.findIndex((t) => new Date(t).getTime() >= nowMs);
  if (startIdx < 0) startIdx = Math.max(0, times.length - 6);
  const pastEnd = Math.max(1, startIdx + 1);

  const recentPressuresRaw = pressArr
    .slice(Math.max(0, pastEnd - 5), pastEnd)
    .filter((v): v is number => typeof v === 'number');
  const recentPressures =
    recentPressuresRaw.length >= 2
      ? recentPressuresRaw.map((p) => Math.round(p * 10) / 10)
      : [1012, 1011.5, 1011, 1010.5, 1010];
  const pressureDelta =
    Math.round(
      (recentPressures[recentPressures.length - 1] - recentPressures[0]) * 10
    ) / 10;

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
    forecastNext6h.push({
      time: rawTime,
      label,
      cloud_cover_pct: Math.round(cloudsArr[idx] ?? 0),
      rain_mm: Math.round((rainArr[idx] ?? 0) * 10) / 10,
      gusts_kmh: Math.round(gustArr[idx] ?? 0),
      pressure_hpa: Math.round((pressArr[idx] ?? 1012) * 10) / 10,
    });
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
      available_zones: WEATHER_SNAPSHOT.zone.available_zones,
      center: [lat, lon],
      last_updated_relative: 'en vivo',
      observed_at: new Date().toISOString(),
    },
    smn_cap_alert: {
      level: alertLevel,
      label: alertLevel === 'yellow' ? 'ALERTA AMARILLA' : 'SIN ALERTAS',
      title:
        alertLevel === 'yellow'
          ? 'Vigilancia meteorológica'
          : 'Condiciones normales',
      valid_until: '23:59 hs',
      summary:
        alertLevel === 'yellow'
          ? 'Vigilancia preliminar por ráfagas o lluvia estimada en modelos en vivo.'
          : 'Sin condiciones severas detectadas en los modelos en vivo (Open-Meteo).',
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
        activity: 'Vuelos / Aeroparque',
        severity:
          gustVal > 75
            ? 'red'
            : gustVal > 55
              ? 'orange'
              : gustVal > 35
                ? 'yellow'
                : 'green',
        probability_pct: Math.min(95, Math.max(5, Math.round(gustVal * 0.9))),
        label: 'prob. de demoras',
        lead_time_min: 45,
        evidence: 'Estimación en vivo multi-modelo (Open-Meteo)',
      },
      {
        id: 'outdoor_events',
        activity: 'Eventos / Fútbol al aire libre',
        severity: maxRain > 20 ? 'red' : maxRain > 8 ? 'orange' : 'green',
        probability_pct: Math.min(95, Math.max(5, Math.round(maxRain * 3.5))),
        label: 'riesgo de suspensión',
        lead_time_min: 30,
        evidence: 'Basado en tasa de precipitación actual',
      },
      {
        id: 'transport_flood',
        activity: 'Transporte / Anegamientos',
        severity: precip72h > 80 ? 'orange' : precip72h > 40 ? 'yellow' : 'green',
        probability_pct: Math.min(90, Math.max(5, Math.round(precip72h * 0.7))),
        label: 'riesgo de cortes',
        lead_time_min: 60,
        evidence: `Lluvia acumulada 72h: ${precip72h} mm`,
      },
    ],
    multi_model_consensus: {
      confidence_pct: confidence,
      summary:
        confidence >= 75
          ? 'Alta coincidencia'
          : 'Dispersión moderada entre modelos',
      models: modelsOut,
    },
    critical_variables: {
      pressure_delta_3h: {
        value: pressureDelta,
        unit: 'hPa',
        trend:
          pressureDelta < -0.5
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
  };
}
