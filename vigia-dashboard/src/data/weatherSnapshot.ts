import type { WeatherDashboardData, ZoneName } from '../types/weather';

export const WEATHER_SNAPSHOT: WeatherDashboardData = {
  zone: {
    id: 'AMBA_OESTE',
    name: 'AMBA Oeste',
    available_zones: [
      'AMBA Oeste',
      'Aeroparque (AEP)',
      'Ezeiza (EZE)',
      'CABA Norte',
    ],
    center: [-34.6534, -58.6197],
    last_updated_relative: 'hace 2 min',
    observed_at: '2026-12-20T14:46:00-03:00',
  },
  smn_cap_alert: {
    level: 'orange',
    label: 'ALERTA NARANJA',
    title: 'Tormentas severas',
    valid_until: '19:00 hs',
    summary:
      'Se prevén tormentas localmente fuertes o severas con actividad eléctrica intensa, ráfagas y ocasional caída de granizo.',
  },
  map_layers: {
    radar_live: {
      active: true,
      max_dbz: 58,
      cell_label: '58 dBZ · Celda Convectiva',
      movement: 'O-SO -> E-NE (42 km/h)',
    },
    lightning: { active: false, strikes_30km_last_15m: 47 },
    air_quality_smoke: {
      active: false,
      pm25: 38,
      status: 'Humo leve / Bruma',
    },
    public_cameras: {
      active: true,
      pins: [
        {
          id: 'CAM-04',
          name: 'Morón',
          coords: [-34.653, -58.62],
          status: 'rain_detected',
          visibility_km: 2.8,
          caption: 'Cortina de lluvia intensa aproximándose desde el oeste',
        },
        {
          id: 'CAM-11',
          name: 'Aeroparque',
          coords: [-34.559, -58.416],
          status: 'low_ceiling',
          visibility_km: 4.5,
          caption: 'Techo bajo y aumento de ráfagas del SO',
        },
      ],
    },
  },
  suspension_predictions: [
    {
      id: 'flights_aep',
      activity: 'Vuelos / Aeroparque',
      severity: 'orange',
      probability_pct: 68,
      label: 'prob. de demoras',
      lead_time_min: 45,
      evidence: 'Basado en 14 eventos similares (ERA5)',
    },
    {
      id: 'outdoor_events',
      activity: 'Eventos / Fútbol al aire libre',
      severity: 'red',
      probability_pct: 82,
      label: 'riesgo de suspensión',
      lead_time_min: 30,
      evidence: 'Actividad eléctrica en radio < 10 km',
    },
    {
      id: 'transport_flood',
      activity: 'Transporte / Anegamientos',
      severity: 'yellow',
      probability_pct: 45,
      label: 'riesgo de cortes',
      lead_time_min: 60,
      evidence: 'Suelo saturado (72h)',
    },
  ],
  multi_model_consensus: {
    confidence_pct: 84,
    summary: 'Alta coincidencia en precipitación y ráfagas',
    models: [
      { name: 'ECMWF', rain_mmh: 28, gusts_kmh: 70, agreement: 'high' },
      { name: 'GFS', rain_mmh: 24, gusts_kmh: 65, agreement: 'high' },
      { name: 'ICON', rain_mmh: 31, gusts_kmh: 69, agreement: 'medium' },
    ],
  },
  critical_variables: {
    pressure_delta_3h: {
      value: -4.2,
      unit: 'hPa',
      trend: 'down',
      series: [1012.4, 1011.8, 1010.9, 1009.5, 1008.2],
    },
    rain_accum_72h: {
      value: 64,
      unit: 'mm',
      status: 'Saturación media-alta',
    },
    estimated_gusts: {
      value: 68,
      unit: 'km/h',
      direction: 'SO',
    },
    air_quality_visibility: {
      pm25: 38,
      pm25_unit: 'µg/m³',
      visibility_km: 4.5,
      status: 'Humo leve / Bruma',
    },
  },
};

export const ZONE_COORDINATES: Record<ZoneName, [number, number]> = {
  'AMBA Oeste': [-34.6534, -58.6197],
  'Aeroparque (AEP)': [-34.559, -58.416],
  'Ezeiza (EZE)': [-34.8222, -58.5358],
  'CABA Norte': [-34.545, -58.46],
};
