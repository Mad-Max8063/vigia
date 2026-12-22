export type ZoneName =
  | 'AMBA Oeste'
  | 'Aeroparque (AEP)'
  | 'Ezeiza (EZE)'
  | 'CABA Norte';

export type AlertLevel = 'green' | 'yellow' | 'orange' | 'red';

export type AgreementLevel = 'high' | 'medium' | 'low';

export interface ZoneInfo {
  id: string;
  name: ZoneName;
  available_zones: ZoneName[];
  center: [number, number];
  last_updated_relative: string;
  observed_at: string;
}

export interface SmnCapAlert {
  identifier?: string;
  issued_at?: number;
  expires_at?: number;
  level: AlertLevel;
  label: string;
  title: string;
  valid_until: string;
  summary: string;
  source?: string;
  official_url?: string;
}

export interface PublicCameraPin {
  id: string;
  name: string;
  coords: [number, number];
  status: 'live_reported' | 'player' | 'offline' | 'unverified';
  provider: string;
  url: string;
  video_id: string | null;
}

export interface MapLayers {
  radar_live: {
    active: boolean;
  };
  lightning: {
    active: boolean;
    status: 'complete' | 'partial' | 'unavailable';
    flashes: number | null;
    points: [number, number][];
    start: string | null;
    end: string | null;
    valid_files: number;
    expected_files: number;
  };
  air_quality_smoke: {
    active: boolean;
    pm25: number;
    status: string;
  };
  public_cameras: {
    active: boolean;
    pins: PublicCameraPin[];
    checked_at: string | null;
  };
}

export interface SuspensionPrediction {
  id: string;
  activity: string;
  source_type: 'observed_analogs' | 'bootstrap_rules' | 'insufficient_data' | 'live_heuristic';
  severity: AlertLevel | null;
  probability_pct: null;
  label: string;
  lead_time_min: null;
  evidence: string;
}

export interface ForecastModelEntry {
  name: string;
  rain_mmh: number;
  gusts_kmh: number;
  agreement: AgreementLevel;
}

export interface MultiModelConsensus {
  confidence_pct: number;
  summary: string;
  models: ForecastModelEntry[];
}

export interface CriticalVariables {
  pressure_delta_3h: {
    value: number | null;
    unit: string;
    trend: 'up' | 'down' | 'stable' | 'steady' | 'unknown';
    series: number[];
  };
  rain_accum_72h: {
    value: number;
    unit: string;
    status: string;
  };
  estimated_gusts: {
    value: number;
    unit: string;
    direction: string;
  };
  air_quality_visibility: {
    pm25: number;
    pm25_unit: string;
    visibility_km: number | null;
    status: string;
  };
}

export interface HourlyForecastPoint {
  time: string;
  label: string;
  cloud_cover_pct: number;
  rain_mm: number;
  gusts_kmh: number;
  pressure_hpa: number;
  weather_code?: number | null;
  weather_label?: string;
}

export interface MetarObservation {
  station_id: string;
  station_name: string;
  report_time: string;
  temp_c: number | null;
  pressure_hpa: number | null;
  wind_kmh: number | null;
  gusts_kmh: number | null;
  visibility_km: number | null;
  wx_code: string | null;
  wx_label: string;
  is_raining: boolean;
  has_thunderstorm: boolean;
  flight_category: string | null;
  raw_metar: string;
}

export interface LiveObservation {
  metar: MetarObservation | null;
  current_wmo_code: number | null;
  current_wmo_label: string;
  nowcast_rain_2h_mm: number;
  nowcast_has_storm: boolean;
  nowcast_has_rain: boolean;
  nowcast_peak_label: string;
  nowcast_first_rain_time: string | null;
}

export interface AiAnalysis {
  summary: string;
  recommendation: string;
  provider: string;
  model: string;
  generated_at: string;
}

export interface WeatherDashboardData {
  zone: ZoneInfo;
  smn_cap_alert: SmnCapAlert;
  map_layers: MapLayers;
  suspension_predictions: SuspensionPrediction[];
  multi_model_consensus: MultiModelConsensus;
  critical_variables: CriticalVariables;
  forecast_next_6h?: HourlyForecastPoint[];
  ai_analysis?: AiAnalysis | null;
  live_observation?: LiveObservation;
}
