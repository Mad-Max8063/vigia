import '../hydro.css';
import L from 'leaflet';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';

const REVALIDATE_MS = 15 * 60 * 1000;
const LEVEL_GAP_MS = 15 * 60 * 1000;
const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const INA_HOME_URL = 'https://alerta.ina.gob.ar/a5/';
const ART_TZ = 'America/Argentina/Buenos_Aires';

type HydroStatus = 'fresh' | 'stale' | 'unavailable';

interface HydroPoint {
  start: string;
  end: string;
  value: number;
}

interface HydroSource {
  name: string;
  url: string;
  credit: string;
  credit_full: string;
}

interface HydroStation {
  id: number;
  station_id: number;
  variable: 'level' | 'rain';
  variable_label: string;
  name: string;
  coords: [number, number];
  unit: string;
  status: HydroStatus;
  max_age_minutes: number;
  latest: HydroPoint | null;
  series: HydroPoint[];
  hourly_delta_cm?: number | null;
  source: HydroSource;
}

interface HydroPayload {
  generated_at: string;
  reference_notice?: string;
  stations: HydroStation[];
}

const REFERENCE_STATIONS: HydroStation[] = [
  {
    id: 85,
    station_id: 85,
    variable: 'level',
    variable_label: 'Altura hidrométrica',
    name: 'Buenos Aires · Río de la Plata',
    coords: [-34.56108, -58.399288],
    unit: 'm',
    status: 'unavailable',
    max_age_minutes: 60,
    latest: null,
    series: [],
    source: {
      name: 'INA Alerta A5',
      url: INA_HOME_URL,
      credit: 'PNA',
      credit_full: 'Prefectura Naval Argentina (vía INA)',
    },
  },
  {
    id: 33347,
    station_id: 6512,
    variable: 'rain',
    variable_label: 'Lluvia horaria',
    name: 'INA - Ezeiza',
    coords: [-34.797222, -58.520278],
    unit: 'mm',
    status: 'unavailable',
    max_age_minutes: 120,
    latest: null,
    series: [],
    source: {
      name: 'INA Alerta A5',
      url: INA_HOME_URL,
      credit: 'INA',
      credit_full: 'Instituto Nacional del Agua (RHN)',
    },
  },
  {
    id: 36837,
    station_id: 7237,
    variable: 'level',
    variable_label: 'Nivel del reservorio',
    name: 'Arroyo Medrano · Tecnópolis',
    coords: [-34.561111, -58.507778],
    unit: 'm',
    status: 'unavailable',
    max_age_minutes: 60,
    latest: null,
    series: [],
    source: {
      name: 'INA Alerta A5',
      url: INA_HOME_URL,
      credit: 'RHN - SAT',
      credit_full: 'RHN - SAT (vía INA)',
    },
  },
];

function resolveHydroEndpoint(): string {
  const envUrl = import.meta.env.VITE_API_BASE_URL as string | undefined;
  if (envUrl) {
    if (/\/dashboard\/?$/.test(envUrl)) {
      return envUrl.replace(/\/dashboard\/?$/, '/hydro');
    }
    return `${envUrl.replace(/\/$/, '')}/api/v1/hydro`;
  }
  const isLocal =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1');
  return isLocal ? 'http://127.0.0.1:8000/api/v1/hydro' : '/api/v1/hydro';
}

const HYDRO_ENDPOINT = resolveHydroEndpoint();

function formatArtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: ART_TZ,
  });
}

function formatArtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('es-AR', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: ART_TZ,
  });
}

function formatReading(value: number, unit: string, variable: 'level' | 'rain'): string {
  const formatted = value.toLocaleString('es-AR', {
    minimumFractionDigits: variable === 'level' ? 2 : 1,
    maximumFractionDigits: 3,
  });
  return `${formatted} ${unit}`;
}

function formatPointTimestamp(point: HydroPoint, variable: 'level' | 'rain'): string {
  const dateLabel = formatArtDate(point.end);
  if (variable === 'rain' && point.start !== point.end) {
    return `${dateLabel} · ${formatArtTime(point.start)}–${formatArtTime(point.end)} ART`;
  }
  return `${dateLabel} · ${formatArtTime(point.end)} ART`;
}

function statusLabel(status: HydroStatus): string {
  if (status === 'fresh') return 'Vigente';
  if (status === 'stale') return 'Desactualizado';
  return 'No disponible';
}

function markerColor(status: HydroStatus, loading: boolean): string {
  if (loading) return '#94A3B8';
  if (status === 'fresh') return '#58c4b6';
  if (status === 'stale') return '#F59E0B';
  return '#94A3B8';
}

function HydroSeriesChart({
  station,
  generatedAt,
}: {
  station: HydroStation;
  generatedAt: string | null;
}) {
  const series = station.series;
  const seriesKey = `${station.id}:${generatedAt ?? ''}:${series.length}`;
  const [selection, setSelection] = useState<{ key: string; index: number } | null>(null);

  if (!series.length) {
    return (
      <p className="hydro-empty">
        Sin observaciones válidas en las últimas 24 h.
      </p>
    );
  }

  const safeIdx =
    selection && selection.key === seriesKey
      ? Math.min(Math.max(0, selection.index), series.length - 1)
      : series.length - 1;
  const selectIndex = (nextIdx: number) => {
    setSelection({
      key: seriesKey,
      index: Math.min(Math.max(0, nextIdx), series.length - 1),
    });
  };
  const activePoint = series[safeIdx];

  const width = 280;
  const height = 74;
  const padX = 6;
  const padY = 8;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const parsedEndTimes = series.map((pt) => Date.parse(pt.end));
  const parsedStartTimes = series.map((pt) => Date.parse(pt.start));
  const genMs = generatedAt ? Date.parse(generatedAt) : Number.NaN;
  const tMax = Number.isFinite(genMs)
    ? Math.max(genMs, ...parsedEndTimes)
    : Math.max(...parsedEndTimes);
  const tMin = Math.min(tMax - LOOKBACK_MS, ...parsedStartTimes);
  const tSpan = Math.max(1, tMax - tMin);
  const toX = (ms: number) => padX + ((ms - tMin) / tSpan) * plotW;

  const values = series.map((pt) => pt.value);
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);

  const yMin =
    station.variable === 'rain' ? 0 : Math.min(minVal, maxVal === minVal ? minVal - 0.1 : minVal);
  const yMax =
    station.variable === 'rain'
      ? Math.max(1, maxVal)
      : Math.max(maxVal, maxVal === minVal ? maxVal + 0.1 : maxVal);
  const ySpan = Math.max(0.001, yMax - yMin);
  const toY = (v: number) => padY + plotH - ((v - yMin) / ySpan) * plotH;

  // Segmentos de línea para nivel sin unir huecos > 15 min
  const levelSegments: Array<Array<{ x: number; y: number }>> = [];
  if (station.variable === 'level') {
    let current: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < series.length; i++) {
      const currMs = parsedEndTimes[i];
      const prevMs = i > 0 ? parsedEndTimes[i - 1] : null;
      const coord = { x: toX(currMs), y: toY(series[i].value) };
      if (prevMs !== null && currMs - prevMs > LEVEL_GAP_MS) {
        if (current.length) levelSegments.push(current);
        current = [coord];
      } else {
        current.push(coord);
      }
    }
    if (current.length) levelSegments.push(current);
  }

  const zeroY = yMin <= 0 && yMax >= 0 ? toY(0) : null;

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      selectIndex(safeIdx - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      selectIndex(safeIdx + 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      selectIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      selectIndex(series.length - 1);
    }
  };

  const chartSummary = `${station.name}, ${station.variable_label}, ${series.length} puntos en 24 horas. Mínimo ${formatReading(minVal, station.unit, station.variable)}, máximo ${formatReading(maxVal, station.unit, station.variable)}.`;

  return (
    <div className="hydro-chart-wrap">
      <div
        className="hydro-chart-box"
        tabIndex={0}
        role="group"
        aria-label={`${chartSummary} Usá flechas izquierda y derecha para recorrer la serie.`}
        onKeyDown={handleKeyDown}
      >
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="hydro-svg"
          role="img"
          aria-label={chartSummary}
        >
          <line
            x1={padX}
            y1={padY + plotH}
            x2={padX + plotW}
            y2={padY + plotH}
            className="hydro-axis-line"
          />
          {zeroY !== null && station.variable === 'level' && (
            <line
              x1={padX}
              y1={zeroY}
              x2={padX + plotW}
              y2={zeroY}
              className="hydro-zero-line"
            />
          )}

          {station.variable === 'level' ? (
            <>
              {levelSegments.map((seg, segIdx) =>
                seg.length >= 2 ? (
                  <polyline
                    key={segIdx}
                    className="hydro-series-line"
                    points={seg
                      .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
                      .join(' ')}
                  />
                ) : null
              )}
              {series.map((pt, idx) => {
                const cx = toX(parsedEndTimes[idx]);
                const cy = toY(pt.value);
                const isCurrent = idx === safeIdx;
                return (
                  <circle
                    key={pt.end}
                    cx={cx}
                    cy={cy}
                    r={isCurrent ? 4.2 : 2.6}
                    data-active={isCurrent}
                    className="hydro-series-point"
                    onClick={() => selectIndex(idx)}
                  >
                    <title>
                      {formatPointTimestamp(pt, 'level')} ·{' '}
                      {formatReading(pt.value, station.unit, 'level')}
                    </title>
                  </circle>
                );
              })}
            </>
          ) : (
            series.map((pt, idx) => {
              const x1 = toX(parsedStartTimes[idx]);
              const x2 = toX(parsedEndTimes[idx]);
              const barW = Math.max(4, x2 - x1 - 1.5);
              const isZero = pt.value === 0;
              const barH = isZero ? 2.5 : Math.max(4, padY + plotH - toY(pt.value));
              const y = padY + plotH - barH;
              const isCurrent = idx === safeIdx;
              return (
                <rect
                  key={`${pt.start}-${pt.end}`}
                  x={x1}
                  y={y}
                  width={barW}
                  height={barH}
                  rx={1.5}
                  data-zero={isZero}
                  data-active={isCurrent}
                  className="hydro-bar"
                  onClick={() => selectIndex(idx)}
                >
                  <title>
                    {formatPointTimestamp(pt, 'rain')} ·{' '}
                    {formatReading(pt.value, station.unit, 'rain')}
                  </title>
                </rect>
              );
            })
          )}
        </svg>
      </div>

      <div className="hydro-chart-controls">
        <span className="hydro-point-readout" aria-live="polite">
          {formatPointTimestamp(activePoint, station.variable)} ·{' '}
          <strong>
            {formatReading(activePoint.value, station.unit, station.variable)}
          </strong>
        </span>
        <div className="hydro-stepper">
          <button
            type="button"
            className="hydro-step-btn"
            disabled={safeIdx <= 0}
            aria-label={`Punto anterior de ${station.name}`}
            onClick={() => selectIndex(safeIdx - 1)}
          >
            ‹
          </button>
          <button
            type="button"
            className="hydro-step-btn"
            disabled={safeIdx >= series.length - 1}
            aria-label={`Punto siguiente de ${station.name}`}
            onClick={() => selectIndex(safeIdx + 1)}
          >
            ›
          </button>
        </div>
      </div>
    </div>
  );
}

export function Hydro({ map, active }: { map: L.Map | null; active: boolean }) {
  const [now, setNow] = useState(Date.now);
  const [payload, setPayload] = useState<HydroPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<boolean>(false);
  const [selectedStationId, setSelectedStationId] = useState<number | null>(null);

  const layerGroupRef = useRef<L.LayerGroup | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastFetchedAtRef = useRef<number>(0);

  const loadHydro = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setFetchError(false);

    try {
      const resp = await fetch(HYDRO_ENDPOINT, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as HydroPayload;
      if (controller.signal.aborted) return;
      if (!data || !Array.isArray(data.stations)) {
        throw new Error('Respuesta hidro inválida');
      }
      setNow(Date.now());
      setPayload(data);
      lastFetchedAtRef.current = Date.now();
    } catch {
      if (controller.signal.aborted) return;
      setPayload(null);
      setFetchError(true);
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  // Solo pide al activar, revalida cada 15 min si está visible y cancela al apagar/simulación
  useEffect(() => {
    if (!active) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }

    const initial = window.setTimeout(loadHydro, 0);

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadHydro();
      }
    }, REVALIDATE_MS);

    const handleVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastFetchedAtRef.current >= REVALIDATE_MS) {
        void loadHydro();
      }
    };
    document.addEventListener('visibilitychange', handleVisible);

    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      window.clearTimeout(initial);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisible);
    };
  }, [active, loadHydro]);

  // El contenido de la CDN puede cruzar el límite de vigencia mientras se muestra.
  useEffect(() => {
    if (!active) return;
    const update = () => setNow(Date.now());
    const timer = window.setInterval(update, 30_000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [active]);
  const stations = (payload?.stations?.length ? payload.stations : REFERENCE_STATIONS)
    .map((s): HydroStation => s.latest && s.status === 'fresh' &&
      now - Date.parse(s.latest.end) > s.max_age_minutes * 60_000
      ? { ...s, status: 'stale' } : s);

  // Marcadores georreferenciados en Leaflet, ocultos cuando está apagado o en simulación
  useEffect(() => {
    if (!map) return;

    if (!active) {
      if (layerGroupRef.current) {
        layerGroupRef.current.clearLayers();
        map.removeLayer(layerGroupRef.current);
        layerGroupRef.current = null;
      }
      return;
    }

    if (!layerGroupRef.current) {
      layerGroupRef.current = L.layerGroup().addTo(map);
    }
    const group = layerGroupRef.current;
    group.clearLayers();

    for (const station of stations) {
      const isSelected = station.id === selectedStationId;
      const readingText =
        loading && !payload
          ? 'Consultando…'
          : station.latest !== null && station.status !== 'unavailable'
            ? formatReading(station.latest.value, station.unit, station.variable)
            : 'No disponible';

      L.circleMarker([station.coords[0], station.coords[1]], {
        className: 'hydro-marker',
        radius: isSelected ? 9 : 7,
        color: '#07171a',
        weight: 2,
        fillColor: markerColor(station.status, loading && !payload),
        fillOpacity: 1,
      })
        .bindTooltip(`${station.name} · ${readingText} (${station.source.credit})`, {
          permanent: false,
          direction: 'top',
          offset: [0, -10],
          className: 'vigia-hydro-label',
        })
        .on('click', () => setSelectedStationId(station.id))
        .addTo(group);
    }

    return () => {
      if (layerGroupRef.current) {
        layerGroupRef.current.clearLayers();
        map.removeLayer(layerGroupRef.current);
        layerGroupRef.current = null;
      }
    };
  }, [map, active, stations, selectedStationId, loading, payload]);

  if (!active) return null;

  return (
    <section
      className="hydro-panel"
      aria-label="Referencias regionales hidrometeorológicas INA A5"
    >
      <div className="hydro-header">
        <div>
          <div className="hydro-title-row">
            <h3 className="hydro-title">Hidro · Referencias regionales</h3>
            <span className="hydro-tag">{stations.length} estaciones · últimas 24 h</span>
          </div>
          <p className="hydro-disclaimer">
            Estas mediciones no indican si hay agua en tu calle ni reemplazan las alertas oficiales.
          </p>
        </div>

        <div className="hydro-actions">
          <a className="hydro-link" href="https://www.hidro.gov.ar/oceanografia/ServiciosAACB.asp?op=1"
            target="_blank" rel="noopener noreferrer">
            Avisos del Río de la Plata · SHN ↗
          </a>
          {fetchError && (
            <button
              type="button"
              className="hydro-btn"
              onClick={() => void loadHydro()}
            >
              Reintentar
            </button>
          )}
          <a
            href={INA_HOME_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hydro-link"
          >
            Fuente INA A5 ↗
          </a>
        </div>
      </div>

      {loading && !payload && (
        <p className="hydro-empty" role="status">
          Consultando estaciones de referencia INA A5…
        </p>
      )}

      {fetchError && (
        <p className="hydro-empty" role="alert">
          No se pudo consultar el servicio Hidro. Las lecturas no se completan con ceros.
        </p>
      )}

      <div className="hydro-grid">
        {stations.map((station) => {
          const hasReading =
            station.status !== 'unavailable' && station.latest !== null;
          const isSelected = station.id === selectedStationId;

          return (
            <article
              key={station.id}
              className="hydro-card"
              data-selected={isSelected}
            >
              <div className="hydro-card-head">
                <div>
                  <h4 className="hydro-station-name">{station.name}</h4>
                  <p className="hydro-station-var">
                    {station.variable_label} · Referencia regional
                  </p>
                </div>
                <span className="hydro-status" data-status={station.status}>
                  <span className="hydro-status-dot" aria-hidden="true" />
                  {statusLabel(station.status)}
                </span>
              </div>

              <div className="hydro-reading-row">
                {hasReading && station.latest ? (
                  <>
                    <span className="hydro-value">
                      {formatReading(
                        station.latest.value,
                        station.unit,
                        station.variable
                      )}
                    </span>
                    <span className="hydro-time">
                      {formatPointTimestamp(station.latest, station.variable)}
                    </span>
                  </>
                ) : (
                  <span className="hydro-value-unavailable">
                    Sin datos
                  </span>
                )}
              </div>

              {station.variable === 'level' && station.status === 'fresh' && (
                <p className="hydro-trend">
                  {station.hourly_delta_cm == null ? 'Sin serie completa para comparar 1 h' :
                    station.hourly_delta_cm === 0 ? 'Sin cambio neto en 1 h' :
                    <>{station.hourly_delta_cm > 0 ? '↗ Subió' : '↘ Bajó'}{' '}
                      {Math.abs(station.hourly_delta_cm).toLocaleString('es-AR', { maximumFractionDigits: 1 })} cm en 1 h</>}
                </p>
              )}
              <HydroSeriesChart
                station={station}
                generatedAt={payload?.generated_at ?? null}
              />

              <div className="hydro-meta">
                <span>
                  Crédito: <strong>{station.source.credit}</strong> ·{' '}
                  <a
                    href={station.source.url || INA_HOME_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hydro-inline-link"
                  >
                    INA A5 ↗
                  </a>{' '}
                  · Vigencia ≤ {station.max_age_minutes} min
                </span>
                <button
                  type="button"
                  className="hydro-btn"
                  onClick={() => {
                    setSelectedStationId(station.id);
                    map?.getContainer().scrollIntoView({ block: 'center' });
                    map?.flyTo(station.coords, 11, { duration: 0.6 });
                  }}
                >
                  Ubicar en mapa
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
