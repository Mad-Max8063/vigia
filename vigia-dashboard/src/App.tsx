import { Controls } from './components/Controls';
import { monitor, play, silence } from './sound';
import { Contacts, Feedback } from './components/Feedback';
import { useCallback, useEffect, useRef, useState } from 'react';
import { TacticalMap } from './components/TacticalMap';
import { fetchLiveOpenMeteo } from './data/liveFallback';
import type {
  AgreementLevel,
  AlertLevel,
  WeatherDashboardData,
  ZoneName,
} from './types/weather';

const ENV_API_URL = import.meta.env.VITE_API_BASE_URL as string | undefined;
const IS_LOCALHOST =
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1');
const API_BASE_URL =
  ENV_API_URL ??
  (IS_LOCALHOST
    ? 'http://127.0.0.1:8000/api/v1/dashboard'
    : '/api/v1/dashboard');

const ALERT_BADGE: Record<
  AlertLevel,
  { pill: string; dot: string; borderLeft: string; text: string }
> = {
  green: {
    pill: 'border-[#10B981]/40 bg-[#10B981]/10 text-[#10B981]',
    dot: 'bg-[#10B981]',
    borderLeft: 'border-l-[#10B981]',
    text: 'text-[#10B981]',
  },
  yellow: {
    pill: 'border-[#F59E0B]/40 bg-[#F59E0B]/10 text-[#F59E0B]',
    dot: 'bg-[#F59E0B]',
    borderLeft: 'border-l-[#F59E0B]',
    text: 'text-[#F59E0B]',
  },
  orange: {
    pill: 'border-[#F97316]/45 bg-[#F97316]/12 text-[#F97316]',
    dot: 'bg-[#F97316]',
    borderLeft: 'border-l-[#F97316]',
    text: 'text-[#F97316]',
  },
  red: {
    pill: 'border-[#EF4444]/45 bg-[#EF4444]/12 text-[#EF4444]',
    dot: 'bg-[#EF4444]',
    borderLeft: 'border-l-[#EF4444]',
    text: 'text-[#EF4444]',
  },
};

const AGREEMENT_LABEL: Record<AgreementLevel, { text: string; dot: string }> = {
  high: { text: 'Alta', dot: 'bg-[#10B981]' },
  medium: { text: 'Media', dot: 'bg-[#F59E0B]' },
  low: { text: 'Baja', dot: 'bg-[#EF4444]' },
};

type FetchStatus = 'loading' | 'live' | 'live-direct' | 'fallback';

const SMN_URL_PATTERN = /((?:https?:\/\/)?(?:www\.)?smn\.gob\.ar\/alertas)/gi;

function renderWithSmnLinks(text: string) {
  const parts = text.split(SMN_URL_PATTERN);
  return parts.map((part, idx) =>
    /^(?:https?:\/\/)?(?:www\.)?smn\.gob\.ar\/alertas$/i.test(part) ? (
      <a
        key={`${idx}-${part}`}
        href="https://www.smn.gob.ar/alertas"
        target="_blank"
        rel="noopener noreferrer"
        className="underline decoration-current/60 underline-offset-2 transition hover:text-[#F8FAFC]"
      >
        {part}
      </a>
    ) : (
      part
    )
  );
}

function formatObservedTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('es-AR', {
    hour: '2-digit',
    minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Argentina/Buenos_Aires',
  });
}

function getElapsedMinutes(iso: string, nowMs: number): number | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return Math.max(0, Math.floor((nowMs - date.getTime()) / 60000));
}

function formatRelativeAge(elapsedMin: number | null): string {
  if (elapsedMin === null) return 'en vivo';
  if (elapsedMin < 1) return 'recién';
  if (elapsedMin < 60) return `hace ${elapsedMin} min`;
  const hours = Math.floor(elapsedMin / 60);
  const mins = elapsedMin % 60;
  return mins > 0 ? `hace ${hours}h ${mins}m` : `hace ${hours}h`;
}

function PressureSparkline({
  series,
  trend,
}: {
  series: number[];
  trend: 'up' | 'down' | 'stable' | 'steady' | 'unknown';
}) {
  if (series.length < 2) return null;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const range = max - min || 1;
  const points = series
    .map((val, idx) => {
      const x = (idx / (series.length - 1)) * 96;
      const y = 26 - ((val - min) / range) * 20;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const stroke =
    trend === 'down' ? '#F97316' : trend === 'up' ? '#38BDF8' : '#10B981';

  return (
    <svg viewBox="0 0 96 30" className="h-7 w-24 shrink-0" aria-hidden="true">
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
      />
    </svg>
  );
}

function ConfidenceRing({ pct }: { pct: number }) {
  const radius = 24;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - Math.max(0, Math.min(100, pct)) / 100);

  return (
    <div className="relative flex h-16 w-16 shrink-0 items-center justify-center">
      <svg viewBox="0 0 60 60" className="h-16 w-16 -rotate-90">
        <circle
          cx="30"
          cy="30"
          r={radius}
          fill="none"
          stroke="#1E293B"
          strokeWidth="5"
        />
        <circle
          cx="30"
          cy="30"
          r={radius}
          fill="none"
          stroke="#38BDF8"
          strokeWidth="5"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
        />
      </svg>
      <span className="font-mono-tabular absolute text-sm font-bold text-[#F8FAFC]">
        {pct}%
      </span>
    </div>
  );
}

const AUTO_REFRESH_MS = 2 * 60 * 1000; // 2 minutos
const FOCUS_REFRESH_THRESHOLD_MS = 60 * 1000; // refresca al volver a la pestaña si pasó > 1 min

export function App() {
  const [selectedZone, setSelectedZone] = useState<ZoneName>(
    'AMBA Oeste'
  );
  const [dashboard, setDashboard] =
    useState<WeatherDashboardData | null>(null);
  const [status, setStatus] = useState<FetchStatus>('loading');
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [forecastOffsetHours, setForecastOffsetHours] = useState<number>(0);
  const [refreshNonce, setRefreshNonce] = useState<number>(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [simulation, setSimulation] = useState(0);
  const [history, setHistory] = useState(false);
  const [checkSound] = useState(monitor);
  useEffect(() => {
    const reset = () => { silence(); checkSound(null, Date.now()); };
    document.addEventListener('visibilitychange', reset);
    return () => document.removeEventListener('visibilitychange', reset);
  }, [checkSound]);
  useEffect(() => {
    const live = status === 'live' && !simulation && !history && !document.hidden &&
      dashboard?.zone.name === selectedZone;
    const cue = checkSound(live ? dashboard : null, Date.now());
    if (cue) void play(cue);
  }, [dashboard, status, simulation, history, selectedZone, checkSound]);

  const lastFetchedMsRef = useRef<number>(0);
  const activeControllerRef = useRef<AbortController | null>(null);

  const loadDashboard = useCallback(
    async (options?: { silent?: boolean }) => {

      const silent = options?.silent ?? false;

      activeControllerRef.current?.abort();
      const controller = new AbortController();
      activeControllerRef.current = controller;

      if (!silent) {
        setStatus((prev) => (prev === 'fallback' ? 'loading' : prev));
      }
      setIsRefreshing(true);

      if (API_BASE_URL) {
        try {
          const qs = new URLSearchParams({ zone: selectedZone });
          const url = `${API_BASE_URL}?${qs.toString()}`;
          const response = await fetch(url, {
            signal: controller.signal,
            cache: 'no-store',
          });
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          const payload = (await response.json()) as WeatherDashboardData;
          if (controller.signal.aborted) return;
          if (!payload.suspension_predictions?.every((item) => item.source_type)) {
            throw new Error('Respuesta sin procedencia de impactos');
          }
          setDashboard(payload);
          setStatus('live');
          lastFetchedMsRef.current = Date.now();
          setNowMs(Date.now());
          setIsRefreshing(false);
          return;
        } catch (error) {
          if (controller.signal.aborted) return;
          console.warn(
            'Backend VigIA no disponible, usando Open-Meteo en vivo:',
            error
          );
        }
      }

      try {
        const livePayload = await fetchLiveOpenMeteo(
          selectedZone,
          controller.signal
        );
        if (controller.signal.aborted) return;
        setDashboard(livePayload);
        setStatus('live-direct');
        lastFetchedMsRef.current = Date.now();
        setNowMs(Date.now());
      } catch (error) {
        if (controller.signal.aborted) return;
        console.warn('Sin datos meteorológicos disponibles', error);
        setDashboard(null);
        setStatus('fallback');
      } finally {
        if (!controller.signal.aborted) {
          setIsRefreshing(false);
        }
      }
    },
    [selectedZone]
  );

  // Carga inicial + auto-refresh cada 2 minutos + refresco inmediato al volver a la pestaña
  useEffect(() => {
    const initialTimer = window.setTimeout(() => void loadDashboard(), 0);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadDashboard({ silent: true });
      }
    }, AUTO_REFRESH_MS);

    const handleResume = () => {
      if (document.visibilityState !== 'visible') return;
      const elapsed = Date.now() - lastFetchedMsRef.current;
      if (elapsed >= FOCUS_REFRESH_THRESHOLD_MS) {
        loadDashboard({ silent: true });
        setRefreshNonce((n) => n + 1);
      }
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('focus', handleResume);

    return () => {
      window.clearTimeout(initialTimer);
      activeControllerRef.current?.abort();
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('focus', handleResume);
    };
  }, [loadDashboard]);

  // Reloj vivo cada 15s para que "hace X min" nunca quede congelado
  useEffect(() => {
    const tickId = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(tickId);
  }, []);

  const handleManualRefresh = () => {
    loadDashboard({ silent: true });
    setRefreshNonce((n) => n + 1);
  };

  if (!dashboard || status === 'loading' || status === 'fallback') {
    return (
      <main className="grid min-h-screen place-content-center gap-4 bg-[#0B1120] p-6 text-center text-white" role="status">
        <h1 className="text-xl font-bold">VigIA beta · {selectedZone}</h1>
        {isRefreshing || status === 'loading' ? 'Consultando datos…' : (
          <>
            <p>Sin conexión a las fuentes. Alertas sin verificar.</p>
            <a className="text-sky-300 underline" href="https://www.smn.gob.ar/alertas">Consultar el SMN</a>
            <button className="rounded-lg bg-sky-800 p-3" onClick={handleManualRefresh}>Reintentar</button>
            <Contacts />
          </>
        )}
      </main>
    );
  }

  const {
    zone,
    smn_cap_alert: alert,
    map_layers: layers,
    suspension_predictions: predictions,
    multi_model_consensus: consensus,
    critical_variables: vars,
  } = dashboard;

  const isUnverifiedSmn = alert.source !== 'smn_cap' ||
    (alert.level !== 'green' && (!alert.expires_at || alert.expires_at * 1000 <= nowMs));
  const alertStyle = isUnverifiedSmn
    ? {
        pill: 'border-[#94A3B8]/45 bg-[#94A3B8]/10 text-[#CBD5E1] hover:bg-[#94A3B8]/18',
        dot: 'bg-[#94A3B8]',
        borderLeft: 'border-l-[#94A3B8]',
        text: 'text-[#CBD5E1]',
      }
    : ALERT_BADGE[alert.level];
  const smnAlertUrl = alert.official_url ?? 'https://www.smn.gob.ar/alertas';
  const delta = vars.pressure_delta_3h.value;
  const trendLabel = delta === null ? "Datos insuficientes" :
    vars.pressure_delta_3h.trend === 'down'
      ? 'En descenso'
      : vars.pressure_delta_3h.trend === 'up'
        ? 'En ascenso'
        : 'Estable';

  const elapsedMin = getElapsedMinutes(zone.observed_at, nowMs);
  const isStale = elapsedMin !== null && elapsedMin >= 10;
  const relativeUpdatedLabel = formatRelativeAge(elapsedMin);

  const liveObs = dashboard.live_observation;
  const metar = liveObs?.metar ?? null;

  const forecast6h = dashboard.forecast_next_6h ?? [];
  const peakRain6h = forecast6h.length
    ? Math.max(...forecast6h.map((f) => f.rain_mm))
    : 0;
  const peakGust6h = forecast6h.length
    ? Math.max(...forecast6h.map((f) => f.gusts_kmh))
    : vars.estimated_gusts.value;
  const avgCloud6h = forecast6h.length
    ? Math.round(
        forecast6h.reduce((acc, f) => acc + f.cloud_cover_pct, 0) /
          forecast6h.length
      )
    : 0;
  const hasForecastStorm6h = forecast6h.some(
    (f) => typeof f.weather_code === 'number' && f.weather_code >= 95
  );
  const hasForecastRain6h = forecast6h.some(
    (f) =>
      (typeof f.weather_code === 'number' && f.weather_code >= 51) ||
      f.rain_mm >= 0.2
  );

  // Diagnóstico táctico en vivo priorizando verdad de terreno (METAR) + nowcast 15 min + modelos 6h
  const aiSummaryParts: string[] = [];
  if (metar?.has_thunderstorm) {
    aiSummaryParts.push(
      `Estación ${metar.station_name} reporta ${metar.wx_label.toLowerCase()} ahora.`
    );
  } else if (metar?.is_raining) {
    aiSummaryParts.push(
      `Estación ${metar.station_name} confirma ${metar.wx_label.toLowerCase()} en superficie.`
    );
  } else if (liveObs?.nowcast_has_storm) {
    aiSummaryParts.push(
      `Nowcast 15 min detecta ${liveObs.nowcast_peak_label.toLowerCase()} en las próximas 2h${
        liveObs.nowcast_first_rain_time
          ? ` (desde ~${liveObs.nowcast_first_rain_time} hs)`
          : ''
      }.`
    );
  } else if (
    liveObs?.current_wmo_code != null &&
    liveObs.current_wmo_code >= 51
  ) {
    aiSummaryParts.push(
      `Condición actual en nowcast: ${liveObs.current_wmo_label} activa.`
    );
  }

  if (delta !== null && delta <= -2) {
    aiSummaryParts.push(
      `Baja marcada de presión (${vars.pressure_delta_3h.value} hPa en 3h): inestabilidad en aumento.`
    );
  } else if (delta !== null && delta >= 1) {
    aiSummaryParts.push(
      `Presión en recuperación (+${vars.pressure_delta_3h.value} hPa en 3h): atmósfera estabilizándose.`
    );
  } else if (!metar?.is_raining && !liveObs?.nowcast_has_storm) {
    aiSummaryParts.push('Presión barométrica sin caída brusca reciente.');
  }

  if (
    peakRain6h >= 8 ||
    peakGust6h >= 55 ||
    liveObs?.nowcast_has_storm ||
    hasForecastStorm6h
  ) {
    aiSummaryParts.push(
      `Próximas 6h: pico estimado de ${peakRain6h} mm/h y ráfagas de ${peakGust6h} km/h (${vars.estimated_gusts.direction}).`
    );
  } else if (peakRain6h >= 0.2 || liveObs?.nowcast_has_rain || hasForecastRain6h) {
    aiSummaryParts.push(
      `Precipitaciones posibles en las próximas 6h (pico horario ${peakRain6h} mm/h, nowcast 2h ${liveObs?.nowcast_rain_2h_mm ?? 0} mm).`
    );
  } else {
    aiSummaryParts.push(
      `Sin precipitaciones detectadas por modelos en próximas 6h (ráfagas máx. ${peakGust6h} km/h).`
    );
  }

  if (forecast6h.length) {
    aiSummaryParts.push(`Nubosidad media proyectada: ${avgCloud6h}%.`);
  }

  const aiRecommendation =
    metar?.has_thunderstorm ||
    liveObs?.nowcast_has_storm ||
    hasForecastStorm6h ||
    peakRain6h >= 10 ||
    peakGust6h >= 60
      ? 'Recomendación: actividad convectiva/tormenta en curso o inminente; seguir radar en vivo y alertas del SMN.'
      : metar?.is_raining || liveObs?.nowcast_has_rain || peakRain6h >= 0.5
        ? 'Recomendación: precipitaciones activas o probables en el corto plazo; vigilar evolución en radar.'
        : vars.rain_accum_72h.value >= 60
          ? 'Recomendación: suelo con saturación media-alta, vigilar anegamientos ante chaparrones.'
          : 'Recomendación: sin señal de tormenta inmediata en estaciones ni modelos.';

  const aiAnalysis = dashboard.ai_analysis ?? null;
  const activeSummary = aiAnalysis?.summary || aiSummaryParts.join(' ');
  const activeRecommendation = aiAnalysis?.recommendation || aiRecommendation;
  const aiBadgeLabel = aiAnalysis
    ? aiAnalysis.provider === 'gemini'
      ? `IA · ${aiAnalysis.model.replace('gemini-', 'Gemini ').replace('-flash-lite', ' Lite')}`
      : aiAnalysis.provider === 'groq'
        ? 'IA · Groq'
        : `IA · ${aiAnalysis.provider}`
    : 'Motor táctico';

  return (
    <div className="monitor">
      <div className="mx-auto max-w-[1440px] space-y-4">
        <header className="mast">
          <div className="identity">
            <div className="brand"><img src="/favicon.svg" width="40" height="40" alt="" />VigIA</div>
            <span className="eyebrow">Observatorio del AMBA</span>
          </div>
          <Controls />
        </header>
        <div className="notice"><b>VigIA está en fase beta.</b> Información orientativa. La falta de datos no descarta riesgos. <a href="https://www.smn.gob.ar/alertas" target="_blank" rel="noopener noreferrer">Alertas oficiales del SMN ↗</a></div>
        <nav className="readings" aria-label="Zona y estado">
          <div>
            <label className="sr-only" htmlFor="zone-select">
              Zona monitoreada
            </label>
            <select
              id="zone-select"
              value={selectedZone}
              onChange={(event) => {
                setSimulation(0); setHistory(false); setForecastOffsetHours(0);
                setStatus('loading');
                setSelectedZone(event.target.value as ZoneName);
                void play('zone');
              }}
              className="rounded-xl border border-[#1E293B] bg-[#0B1120] px-3 py-1.5 text-sm font-medium text-[#F8FAFC] outline-none transition hover:border-[#334155] focus:border-[#38BDF8]"
            >
              {zone.available_zones.map((zoneOption) => (
                <option key={zoneOption} value={zoneOption}>
                  {zoneOption}
                </option>
              ))}
            </select>
          </div>

          {/* Centro: Badge de Alerta SMN CAP (clickeable directo al SMN oficial) */}
          <a
            data-unverified={isUnverifiedSmn} href={smnAlertUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`inline-flex items-center gap-2 self-start rounded-full border px-3.5 py-1.5 text-xs font-semibold transition lg:self-center ${alertStyle.pill}`}
            title={isUnverifiedSmn ? 'Consultar alertas oficiales' : alert.summary}
          >
            <span className="relative flex h-2 w-2">
              <span
                className={`absolute inline-flex h-full w-full ${isUnverifiedSmn ? 'hidden' : 'animate-ping'} rounded-full opacity-75 ${alertStyle.dot}`}
              />
              <span
                className={`relative inline-flex h-2 w-2 rounded-full ${alertStyle.dot}`}
              />
            </span>
            <span className="tracking-wide">{isUnverifiedSmn ? 'SMN NO VERIFICADO' : alert.label}</span>
            <span className="opacity-50">·</span>
            <span className="text-[#F8FAFC]/90">{isUnverifiedSmn ? 'Consultar SMN' : alert.title}</span>
            {!isUnverifiedSmn && alert.valid_until && (
              <>
                <span className="hidden opacity-50 sm:inline">·</span>
                <span className="hidden font-mono-tabular font-normal text-[#F8FAFC]/75 sm:inline">
                  Hasta {alert.valid_until}
                </span>
              </>
            )}
            <span className="opacity-70" aria-hidden="true">↗</span>
          </a>

          {/* Derecha: Timestamp vivo + botón Actualizar + estado de conexión */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs lg:justify-end">
            <span
              className={`font-mono-tabular whitespace-nowrap ${
                isStale ? 'text-[#F59E0B]' : 'text-[#94A3B8]'
              }`}
              title={`Última lectura: ${zone.observed_at}`}
            >
              {formatObservedTime(zone.observed_at)} ART · {relativeUpdatedLabel}
            </span>
            <button
              type="button"
              onClick={handleManualRefresh}
              disabled={isRefreshing}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[#334155] bg-[#0B1120] px-2.5 py-0.5 text-[11px] font-semibold text-[#F8FAFC] transition hover:border-[#38BDF8]/60 hover:text-[#38BDF8] disabled:opacity-60"
              title="Consultar la última lectura disponible"
            >
              <span
                className={isRefreshing ? 'inline-block animate-spin' : ''}
                aria-hidden="true"
              >
                ↻
              </span>
              {isRefreshing ? 'Actualizando' : 'Actualizar'}
            </button>
            <span
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                isStale
                  ? 'border-[#F59E0B]/50 bg-[#F59E0B]/12 text-[#F59E0B]'
                  : status === 'live'
                    ? 'border-[#10B981]/40 bg-[#10B981]/10 text-[#10B981]'
                      : 'border-[#F59E0B]/40 bg-[#F59E0B]/10 text-[#F59E0B]'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isStale
                    ? 'bg-[#F59E0B]'
                    : status === 'live'
                      ? 'bg-[#10B981]'
                        : 'bg-[#F59E0B]'
                }`}
              />
              {isStale
                ? 'Desactualizado'
                : status === 'live'
                  ? 'En vivo'
                  : status === 'live-direct'
                    ? 'Datos parciales · Solo Open-Meteo'
                      : 'Fallback'}
            </span>
          </div>
        </nav>

        {/* 2 & 3. Main Area (~65% Mapa Táctico | ~35% Sidebar Derecho) */}
        <main className="grid gap-4 lg:grid-cols-[minmax(0,1.85fr)_minmax(340px,1fr)]">
          <TacticalMap
            zoneName={zone.name}
            center={zone.center}
            layers={layers}
            windDirection={vars.estimated_gusts.direction}
            windSpeedKmh={vars.estimated_gusts.value}
            forecastOffsetHours={simulation}
            onHistory={setHistory}
            nowMs={nowMs}
            onForecastOffsetChange={setSimulation}
            forecastNext6h={forecast6h}
            refreshNonce={refreshNonce}
          />

          <aside className="flex flex-col gap-4">
            <section className="station">
              <div className="eyebrow">01 / {metar ? 'Observación METAR' : 'Modelo meteorológico'}</div>
              <h1>{zone.name}</h1>
              <div className="measure">
                {metar?.temp_c != null && <b>{metar.temp_c.toLocaleString('es-AR')}°C</b>}
                <span>{metar?.wx_label || liveObs?.current_wmo_label || 'Sin observación local'}</span>
              </div>
              <p>{liveObs?.nowcast_peak_label && <>Próximas 2 h · {liveObs.nowcast_peak_label}</>}</p>
          {(metar || liveObs) && (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-[#1E293B] bg-[#0B1120]/80 px-3 py-2 text-[11px]">
              {metar && (
                <span
                  className="inline-flex flex-wrap items-center gap-1.5 text-[#CBD5E1]"
                  title={metar.raw_metar}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      metar.has_thunderstorm
                        ? 'bg-[#EF4444]'
                        : metar.is_raining
                          ? 'bg-[#F97316]'
                          : 'bg-[#10B981]'
                    }`}
                  />
                  <strong className="text-[#F8FAFC]">
                    METAR {metar.station_name}:
                  </strong>
                  <span>{metar.wx_label}</span>
                  {metar.temp_c !== null && (
                    <span className="font-mono-tabular text-[#94A3B8]">
                      · {metar.temp_c}°C
                    </span>
                  )}
                  {metar.pressure_hpa !== null && (
                    <span className="font-mono-tabular text-[#94A3B8]">
                      · {metar.pressure_hpa} hPa
                    </span>
                  )}
                  {metar.report_time && (
                    <span className="font-mono-tabular text-[#64748B]">
                      ({formatObservedTime(metar.report_time)} hs)
                    </span>
                  )}
                </span>
              )}
              {liveObs && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-medium ${
                    liveObs.nowcast_has_storm
                      ? 'border-[#EF4444]/45 bg-[#EF4444]/10 text-[#FCA5A5]'
                      : liveObs.nowcast_has_rain
                        ? 'border-[#F59E0B]/45 bg-[#F59E0B]/10 text-[#FCD34D]'
                        : 'border-[#1E293B] bg-[#111827] text-[#94A3B8]'
                  }`}
                >
                  Nowcast 15m: {liveObs.nowcast_peak_label}
                  {liveObs.nowcast_rain_2h_mm > 0
                    ? ` (${liveObs.nowcast_rain_2h_mm} mm / 2h)`
                    : ''}
                </span>
              )}
            </div>
          )}
            </section>
            {/* Módulo B: Acuerdo actual · lluvia y ráfagas */}
            <section className="flex-1 rounded-2xl border border-[#1E293B] bg-[#111827] p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-[#F8FAFC]">
                    Acuerdo actual · lluvia y ráfagas
                  </h2>
                  <p className="mt-0.5 text-[11px] text-[#94A3B8]">
                    {consensus.summary}
                  </p>
                </div>
                <ConfidenceRing pct={consensus.confidence_pct} />
              </div>

              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#1E293B] text-[11px] text-[#64748B]">
                      <th className="py-2 pr-2 font-medium">Modelo</th>
                      <th className="py-2 pr-2 font-medium">Lluvia</th>
                      <th className="py-2 pr-2 font-medium">Ráfagas</th>
                      <th className="py-2 text-right font-medium">Acuerdo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E293B]/60">
                    {consensus.models.map((model) => {
                      const ag = AGREEMENT_LABEL[model.agreement];
                      return (
                        <tr key={model.name}>
                          <td className="py-2.5 pr-2 font-semibold text-[#F8FAFC]">
                            {model.name}
                          </td>
                          <td className="font-mono-tabular py-2.5 pr-2 text-[#94A3B8]">
                            {model.rain_mmh} mm/h
                          </td>
                          <td className="font-mono-tabular py-2.5 pr-2 text-[#94A3B8]">
                            {model.gusts_kmh} km/h
                          </td>
                          <td className="py-2.5 text-right">
                            <span className="inline-flex items-center gap-1.5 text-[#F8FAFC]">
                              <span
                                className={`h-2 w-2 rounded-full ${ag.dot}`}
                              />
                              {ag.text}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </aside>
        </main>

        {/* 4. Análisis IA · Proyección de Nubes e Impacto (6h) */}
        <section className="rounded-2xl border border-[#1E293B] bg-[#111827] p-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold text-[#F8FAFC]">
                  Pronóstico por hora
                </h2>
                <span
                  className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono-tabular text-[10px] font-semibold ${
                    aiAnalysis
                      ? 'border-[#38BDF8]/40 bg-[#38BDF8]/10 text-[#38BDF8]'
                      : 'border-[#334155] bg-[#0B1120] text-[#94A3B8]'
                  }`}
                  title={
                    aiAnalysis
                      ? `Generado con ${aiAnalysis.model} (${formatObservedTime(aiAnalysis.generated_at)} hs)`
                      : 'Resumen generado con reglas locales (sin LLM externo)'
                  }
                >
                  {aiBadgeLabel}
                </span>
              </div>
              <p className="mt-1 text-xs text-[#94A3B8]">
                {renderWithSmnLinks(activeSummary)}
              </p>
              <p className="mt-1 text-xs font-medium text-[#38BDF8]">
                {renderWithSmnLinks(activeRecommendation)}
              </p>
            </div>

            {forecastOffsetHours > 0 && (
              <button
                type="button"
                onClick={() => setForecastOffsetHours(0)}
                className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-lg border border-[#10B981]/45 bg-[#10B981]/10 px-3 py-1.5 text-xs font-semibold text-[#10B981] transition hover:bg-[#10B981]/20 sm:self-center"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-[#10B981]" />
                Ver hora actual
              </button>
            )}
          </div>

          {forecast6h[forecastOffsetHours] && (
            <p className="forecast-detail" aria-live="polite">
              {forecast6h[forecastOffsetHours].label} · {forecast6h[forecastOffsetHours].weather_label} · Lluvia {forecast6h[forecastOffsetHours].rain_mm} mm · Ráfagas {forecast6h[forecastOffsetHours].gusts_kmh} km/h
            </p>
          )}
          {forecast6h.length > 0 && (
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
              {forecast6h.map((pt, idx) => {
                const isSelected = forecastOffsetHours === idx;
                const isStormPt =
                  typeof pt.weather_code === 'number' && pt.weather_code >= 95;
                const isRainPt =
                  (typeof pt.weather_code === 'number' && pt.weather_code >= 51) ||
                  pt.rain_mm >= 0.2;
                return (
                  <button
                    key={pt.time}
                    aria-pressed={isSelected}
                    type="button"
                    onClick={() =>
                      setForecastOffsetHours(idx)
                    }
                    className={`rounded-xl border p-2.5 text-left transition ${
                      isSelected
                        ? 'border-[#38BDF8]/60 bg-[#38BDF8]/10'
                        : isStormPt
                          ? 'border-[#EF4444]/40 bg-[#0B1120]/70 hover:border-[#EF4444]/70'
                          : 'border-[#1E293B] bg-[#0B1120]/70 hover:border-[#334155]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <p className="font-mono-tabular text-[11px] font-semibold text-[#F8FAFC]">
                        {pt.label}
                      </p>
                      {pt.weather_label && (
                        <span
                          className={`truncate text-[10px] font-medium ${
                            isStormPt
                              ? 'text-[#FCA5A5]'
                              : isRainPt
                                ? 'text-[#38BDF8]'
                                : 'text-[#64748B]'
                          }`}
                        >
                          {pt.weather_label}
                        </span>
                      )}
                    </div>
                    <div className="mt-1.5 space-y-1 text-[10px]">
                      <div className="flex items-center justify-between text-[#94A3B8]">
                        <span>Nubes</span>
                        <span className="font-mono-tabular text-[#F8FAFC]">
                          {pt.cloud_cover_pct}%
                        </span>
                      </div>
                      <div className="h-1 overflow-hidden rounded-full bg-[#1E293B]">
                        <div
                          className="h-full rounded-full bg-[#94A3B8]"
                          style={{ width: `${pt.cloud_cover_pct}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[#94A3B8]">
                        <span>Lluvia</span>
                        <span className="font-mono-tabular text-[#38BDF8]">
                          {pt.rain_mm} mm
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-[#94A3B8]">
                        <span>Ráfagas</span>
                        <span className="font-mono-tabular text-[#F59E0B]">
                          {pt.gusts_kmh}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* 5. Bottom Strip — Variables Críticas */}
        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <article className="flex items-center justify-between gap-3 rounded-2xl border border-[#1E293B] bg-[#111827] p-4">
            <div>
              <p className="text-xs font-medium text-[#94A3B8]">
                Cambio de presión (3 h)
              </p>
              <p className="font-mono-tabular mt-1.5 text-2xl font-bold text-[#F8FAFC]">
                {delta !== null && delta > 0 ? '+' : ''}
                {delta ?? '—'}{' '}
                <span className="text-sm font-medium text-[#94A3B8]">
                  {vars.pressure_delta_3h.unit}
                </span>
              </p>
              <p className="mt-1 text-[11px] text-[#64748B]">{trendLabel}</p>
            </div>
            <PressureSparkline
              series={vars.pressure_delta_3h.series}
              trend={vars.pressure_delta_3h.trend}
            />
          </article>

          <article className="rounded-2xl border border-[#1E293B] bg-[#111827] p-4">
            <p className="text-xs font-medium text-[#94A3B8]">
              Lluvia acumulada (72h)
            </p>
            <p className="font-mono-tabular mt-1.5 text-2xl font-bold text-[#F8FAFC]">
              {vars.rain_accum_72h.value}{' '}
              <span className="text-sm font-medium text-[#94A3B8]">
                {vars.rain_accum_72h.unit}
              </span>
            </p>
            <p className="mt-1 text-[11px] text-[#64748B]">
              {vars.rain_accum_72h.status}
            </p>
          </article>

          <article className="rounded-2xl border border-[#1E293B] bg-[#111827] p-4">
            <p className="text-xs font-medium text-[#94A3B8]">
              Ráfagas estimadas
            </p>
            <p className="font-mono-tabular mt-1.5 text-2xl font-bold text-[#F8FAFC]">
              {vars.estimated_gusts.value}{' '}
              <span className="text-sm font-medium text-[#94A3B8]">
                {vars.estimated_gusts.unit}
              </span>
            </p>
            <p className="mt-1 text-[11px] text-[#64748B]">
              Sector{' '}
              <span className="font-mono-tabular text-[#F8FAFC]">
                {vars.estimated_gusts.direction}
              </span>
            </p>
          </article>

          <article className="rounded-2xl border border-[#1E293B] bg-[#111827] p-4">
            <p className="text-xs font-medium text-[#94A3B8]">
              Calidad del aire / Visibilidad
            </p>
            <p className="font-mono-tabular mt-1.5 text-2xl font-bold text-[#F8FAFC]">
              {vars.air_quality_visibility.visibility_km == null ? 'Sin dato' : vars.air_quality_visibility.visibility_km + ' km'}
            </p>
            <p className="mt-1 text-[11px] text-[#64748B]">
              PM2.5{' '}
              <span className="font-mono-tabular text-[#F8FAFC]">
                {vars.air_quality_visibility.pm25}{' '}
                {vars.air_quality_visibility.pm25_unit}
              </span>{' '}
              · {vars.air_quality_visibility.status}
            </p>
          </article>
        </section>

            {/* Módulo A: Impacto por actividad · Experimental */}
            <section className="rounded-2xl border border-[#1E293B] bg-[#111827] p-4">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-[#F8FAFC]">
                    Impacto por actividad · Experimental
                  </h2>
                  <p className="text-[11px] text-[#94A3B8]">
                    Indicadores experimentales · Sin probabilidades calibradas
                  </p>
                </div>
                <span className="font-mono-tabular rounded-md border border-[#1E293B] bg-[#0B1120] px-2 py-0.5 text-[10px] font-medium text-[#38BDF8]">
                  {predictions.some((p) => p.source_type === 'live_heuristic') ? 'Reglas' : 'Análogos'}
                </span>
              </div>

              <div className="grid gap-3 lg:grid-cols-3">
                {predictions.map((item) => {
                  const st = item.severity ? ALERT_BADGE[item.severity] : {
                    text: 'text-slate-300', borderLeft: 'border-l-slate-500',
                  };
                  const source = {
                    live_heuristic: 'Regla meteorológica actual',
                    observed_analogs: 'Reportes observados',
                    bootstrap_rules: 'Umbrales históricos simulados',
                    insufficient_data: 'Sin reportes verificables',
                  }[item.source_type];
                  return (
                    <article
                      key={item.id}
                      className={`rounded-xl border border-[#1E293B] border-l-[3px] bg-[#0B1120]/70 p-3 ${st.borderLeft}`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h3 className="text-sm font-semibold leading-snug text-[#F8FAFC]">
                            {item.activity}
                          </h3>
                          <p className="mt-0.5 text-[11px] text-[#94A3B8]">
                            {source}
                          </p>
                          <p className="mt-1 text-[11px] text-[#64748B]">
                            {item.evidence}
                          </p>
                        </div>
                        <div className="max-w-24 text-right">
                          <p
                            className={`text-xs font-bold leading-snug ${st.text}`}
                          >
                            {item.severity
                              ? {green: 'Bajo', yellow: 'Medio', orange: 'Alto', red: 'Muy alto'}[item.severity]
                              : item.label}
                          </p>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>

        <div className="archive-link"><a href="/archivo-aep.html">Archivo de Aeroparque · 41 destellos del 21 dic 2026 ↗</a></div>
        <footer className="flex flex-col items-center justify-between gap-2 border-t border-[#1E293B] pt-4 pb-2 text-xs text-[#64748B] sm:flex-row">
          <p>
            Desarrollado por{' '}
            <a
              href="https://maxdevssolutions.com/"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-[#38BDF8] transition hover:underline"
            >
              Max Devs Solutions
            </a>
          </p>
          <a
            href="https://github.com/Mad-Max8063/vigia"
            target="_blank"
            rel="noopener noreferrer"
            className="transition hover:text-[#94A3B8]"
          >
            Código abierto · MIT
          </a>
        </footer>
        <div className="pb-20"><Contacts /></div>
        <Feedback dashboard={dashboard} direct={status === 'live-direct'} endpoint={API_BASE_URL.replace(/dashboard$/, 'feedback')}/>
      </div>
    </div>
  );
}

export default App;
