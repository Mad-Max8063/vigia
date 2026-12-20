import L from 'leaflet';
import { useEffect, useRef, useState } from 'react';
import type { MapLayers, PublicCameraPin, ZoneName } from '../types/weather';

export interface LayerToggleState {
  radar_live: boolean;
  clouds: boolean;
  lightning: boolean;
  air_quality_smoke: boolean;
  public_cameras: boolean;
}

interface RainViewerFrame {
  time: number;
  path: string;
}

interface RainViewerResponse {
  host: string;
  radar?: {
    past?: RainViewerFrame[];
    nowcast?: RainViewerFrame[];
  };
}

const RAINVIEWER_API = 'https://api.rainviewer.com/public/weather-maps.json';

const GODS_EYE_BASE_URL =
  import.meta.env.VITE_GODS_EYE_URL ?? 'https://godseyeview.ai';

function buildGodsEyeUrl(
  lat: number,
  lon: number,
  layers: LayerToggleState
): string {
  // God's Eye View lee la vista y capas desde el hash (#v=2&...), no query string (?...)
  const params = new URLSearchParams({
    v: '2',
    lat: lat.toFixed(4),
    lon: lon.toFixed(4),
    alt: '35000', // ~35 km de altura para ver todo el corredor AMBA
  });
  if (layers.radar_live) params.set('radar', '1');
  if (layers.lightning) params.set('lightning', '1');
  if (layers.public_cameras) params.set('cams', '1');
  return `${GODS_EYE_BASE_URL}/#${params.toString()}`;
}

interface TacticalMapProps {
  zoneName: ZoneName;
  center: [number, number];
  layers: MapLayers;
}

const LAYER_META: {
  key: keyof LayerToggleState;
  label: string;
  activeClass: string;
}[] = [
  {
    key: 'radar_live',
    label: 'Radar en vivo',
    activeClass:
      'border-[#38BDF8]/60 bg-[#38BDF8]/15 text-[#38BDF8] shadow-[0_0_16px_rgba(56,189,248,0.22)]',
  },
  {
    key: 'clouds',
    label: 'Nubes',
    activeClass: 'border-[#CBD5E1]/60 bg-[#CBD5E1]/15 text-[#F8FAFC]',
  },
  {
    key: 'lightning',
    label: 'Rayos',
    activeClass: 'border-[#F59E0B]/60 bg-[#F59E0B]/15 text-[#F59E0B]',
  },
  {
    key: 'air_quality_smoke',
    label: 'Humo / PM2.5',
    activeClass: 'border-[#10B981]/60 bg-[#10B981]/15 text-[#10B981]',
  },
  {
    key: 'public_cameras',
    label: 'Cámaras',
    activeClass: 'border-[#F8FAFC]/40 bg-[#F8FAFC]/10 text-[#F8FAFC]',
  },
];

function formatFrameLabel(
  frames: RainViewerFrame[],
  frameIndex: number
): string {
  if (!frames.length) return 'SIN RADAR';
  const clamped = Math.max(0, Math.min(frames.length - 1, frameIndex));
  if (clamped === frames.length - 1) return 'AHORA';
  const date = new Date(frames[clamped].time * 1000);
  return (
    date.toLocaleTimeString('es-AR', {
      hour: '2-digit',
      minute: '2-digit',
    }) + ' hs'
  );
}

export function TacticalMap({ zoneName, center, layers }: TacticalMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const cloudsLayerRef = useRef<L.TileLayer | null>(null);
  const radarLayerRef = useRef<L.TileLayer | null>(null);
  const overlayGroupRef = useRef<L.LayerGroup | null>(null);

  const [activeLayers, setActiveLayers] = useState<LayerToggleState>({
    radar_live: layers.radar_live.active,
    clouds: true,
    lightning: layers.lightning.active,
    air_quality_smoke: layers.air_quality_smoke.active,
    public_cameras: layers.public_cameras.active,
  });
  const [selectedCam, setSelectedCam] = useState<PublicCameraPin | null>(null);
  const [radarHost, setRadarHost] = useState<string>(
    'https://tilecache.rainviewer.com'
  );
  const [radarFrames, setRadarFrames] = useState<RainViewerFrame[]>([]);
  const [radarStatus, setRadarStatus] = useState<'loading' | 'live' | 'error'>(
    'loading'
  );
  const [frameIndex, setFrameIndex] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);

  const [lat, lon] = center;
  const godsEyeUrl = buildGodsEyeUrl(lat, lon, activeLayers);
  const dbz = layers.radar_live.max_dbz;

  // Inicializar mapa Leaflet una sola vez
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [lat, lon],
      zoom: 10,
      minZoom: 6,
      maxZoom: 15,
      zoomControl: false,
      attributionControl: true,
    });

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap · RainViewer',
      maxZoom: 19,
      className: 'vigia-dark-tiles',
    }).addTo(map);

    overlayGroupRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
      cloudsLayerRef.current = null;
      radarLayerRef.current = null;
      overlayGroupRef.current = null;
    };
  }, []);

  // Centrar suavemente al cambiar de zona
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.flyTo([lat, lon], 10, { duration: 0.7 });
  }, [lat, lon]);

  // Cargar frames reales de RainViewer (últimas 2 horas)
  useEffect(() => {
    const controller = new AbortController();

    async function fetchRadarFrames() {
      setRadarStatus('loading');
      try {
        const resp = await fetch(RAINVIEWER_API, { signal: controller.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = (await resp.json()) as RainViewerResponse;
        const past = data.radar?.past ?? [];
        if (!past.length) {
          throw new Error('Sin frames de radar');
        }
        setRadarHost(data.host || 'https://tilecache.rainviewer.com');
        setRadarFrames(past);
        setFrameIndex(Math.max(0, past.length - 1));
        setRadarStatus('live');
      } catch (err) {
        if (controller.signal.aborted) return;
        console.warn('No se pudo cargar RainViewer:', err);
        setRadarStatus('error');
      }
    }

    fetchRadarFrames();
    const refreshTimer = window.setInterval(fetchRadarFrames, 5 * 60 * 1000);
    return () => {
      controller.abort();
      window.clearInterval(refreshTimer);
    };
  }, []);

  // Reproducción automática del timeline de radar
  useEffect(() => {
    if (!isPlaying || radarFrames.length < 2) return;
    const timer = window.setInterval(() => {
      setFrameIndex((prev) => (prev >= radarFrames.length - 1 ? 0 : prev + 1));
    }, 650);
    return () => window.clearInterval(timer);
  }, [isPlaying, radarFrames.length]);

  // Actualizar capa de nubes satelitales reales GOES-East IR (NASA GIBS, gratis sin API key)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (cloudsLayerRef.current) {
      map.removeLayer(cloudsLayerRef.current);
      cloudsLayerRef.current = null;
    }

    if (!activeLayers.clouds) return;

    const cloudTileUrl =
      'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/default/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png';
    cloudsLayerRef.current = L.tileLayer(cloudTileUrl, {
      opacity: 0.52,
      zIndex: 350,
      maxNativeZoom: 6,
      maxZoom: 15,
      className: 'vigia-clouds-layer',
      attribution: 'NASA GIBS GOES-East IR',
    }).addTo(map);
  }, [activeLayers.clouds]);

  // Actualizar tile layer de RainViewer según toggle y frame actual
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (radarLayerRef.current) {
      map.removeLayer(radarLayerRef.current);
      radarLayerRef.current = null;
    }

    if (!activeLayers.radar_live || !radarFrames.length) return;
    const safeIdx = Math.max(0, Math.min(radarFrames.length - 1, frameIndex));
    const frame = radarFrames[safeIdx];
    const tileUrl = `${radarHost}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`;

    radarLayerRef.current = L.tileLayer(tileUrl, {
      opacity: 0.68,
      zIndex: 400,
      maxNativeZoom: 7,
      maxZoom: 15,
    }).addTo(map);
  }, [activeLayers.radar_live, radarFrames, frameIndex, radarHost]);

  // Dibujar zona, anillos de alcance, humo, rayos y cámaras públicas
  useEffect(() => {
    const group = overlayGroupRef.current;
    if (!group) return;
    group.clearLayers();

    // Anillos de alcance (15 km y 30 km)
    L.circle([lat, lon], {
      radius: 15000,
      color: '#38BDF8',
      weight: 1,
      opacity: 0.3,
      dashArray: '4 6',
      fill: false,
      interactive: false,
    }).addTo(group);

    L.circle([lat, lon], {
      radius: 30000,
      color: activeLayers.lightning ? '#F59E0B' : '#38BDF8',
      weight: activeLayers.lightning ? 1.5 : 1,
      opacity: activeLayers.lightning ? 0.55 : 0.2,
      dashArray: '4 7',
      fill: activeLayers.lightning && layers.lightning.strikes_30km_last_15m > 0,
      fillColor: '#F59E0B',
      fillOpacity: 0.06,
      interactive: false,
    }).addTo(group);

    // Capa Humo / PM2.5
    if (activeLayers.air_quality_smoke) {
      const pm = layers.air_quality_smoke.pm25;
      const smokeColor =
        pm > 35 ? '#F97316' : pm > 20 ? '#F59E0B' : '#10B981';
      L.circle([lat, lon], {
        radius: 26000,
        color: smokeColor,
        weight: 1,
        opacity: 0.35,
        fillColor: smokeColor,
        fillOpacity: pm > 35 ? 0.18 : 0.09,
        interactive: false,
      }).addTo(group);
    }

    // Marcador central de la zona monitoreada
    L.circleMarker([lat, lon], {
      radius: 6,
      color: '#0B1120',
      weight: 2,
      fillColor: '#38BDF8',
      fillOpacity: 1,
    })
      .bindTooltip(zoneName, {
        permanent: false,
        direction: 'top',
        offset: [0, -10],
        className: 'vigia-zone-label',
      })
      .addTo(group);

    // Pins de cámaras públicas
    if (activeLayers.public_cameras) {
      for (const cam of layers.public_cameras.pins) {
        const dotColor =
          cam.status === 'rain_detected'
            ? '#F97316'
            : cam.status === 'low_ceiling'
              ? '#F59E0B'
              : '#10B981';

        L.circleMarker([cam.coords[0], cam.coords[1]], {
          radius: 7,
          color: '#0B1120',
          weight: 2,
          fillColor: dotColor,
          fillOpacity: 1,
        })
          .bindTooltip(`${cam.id} · ${cam.name}`, {
            permanent: false,
            direction: 'bottom',
            offset: [0, 8],
            className: 'vigia-cam-label',
          })
          .on('click', () => setSelectedCam(cam))
          .addTo(group);
      }
    }
  }, [
    lat,
    lon,
    zoneName,
    activeLayers.lightning,
    activeLayers.air_quality_smoke,
    activeLayers.public_cameras,
    layers.lightning.strikes_30km_last_15m,
    layers.air_quality_smoke.pm25,
    layers.public_cameras.pins,
  ]);

  function toggleLayer(key: keyof LayerToggleState) {
    setActiveLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  return (
    <section className="relative flex min-h-[430px] flex-col overflow-hidden rounded-2xl border border-[#1E293B] bg-[#111827] lg:min-h-[520px]">
      {/* Viewport del Mapa Leaflet Real + Radar RainViewer */}
      <div className="relative flex-1 bg-[#090E1A]">
        <div
          ref={containerRef}
          className="h-full min-h-[380px] w-full lg:min-h-[468px]"
        />

        {/* Toolbar flotante de capas + Vista 3D */}
        <div className="pointer-events-none absolute top-3 right-3 left-3 z-[500] flex flex-wrap items-center justify-between gap-2">
          <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-xl border border-[#1E293B] bg-[#0B1120]/85 p-1.5 backdrop-blur-md">
            {LAYER_META.map(({ key, label, activeClass }) => {
              const isOn = activeLayers[key];
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => toggleLayer(key)}
                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                    isOn
                      ? activeClass
                      : 'border-transparent text-[#94A3B8] hover:bg-[#1E293B]/60 hover:text-[#F8FAFC]'
                  }`}
                >
                  {label}
                </button>
              );
            })}

            <a
              href={godsEyeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#38BDF8]/50 bg-[#38BDF8]/10 px-2.5 py-1 text-[11px] font-bold text-[#38BDF8] transition hover:bg-[#38BDF8]/20"
              title="Inspeccionar esta zona en el globo 3D de God's Eye View"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                className="h-3.5 w-3.5"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M3.6 9h16.8M3.6 15h16.8" strokeOpacity="0.7" />
                <path
                  d="M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"
                  strokeOpacity="0.7"
                />
              </svg>
              <span>Vista 3D</span>
            </a>
          </div>

          {/* Telemetría rápida del radar */}
          <div className="pointer-events-auto hidden rounded-xl border border-[#1E293B] bg-[#0B1120]/85 px-3 py-1.5 text-[11px] backdrop-blur-md sm:block">
            <span className="font-mono-tabular font-semibold text-[#38BDF8]">
              {dbz} dBZ
            </span>
            <span className="mx-1.5 text-[#475569]">·</span>
            <span className="text-[#94A3B8]">
              {radarStatus === 'live'
                ? `RainViewer (${radarFrames.length} frames)`
                : radarStatus === 'loading'
                  ? 'Cargando radar…'
                  : 'Radar no disponible'}
            </span>
          </div>
        </div>

        {/* Badge de preview de cámara seleccionada */}
        {selectedCam && activeLayers.public_cameras && (
          <div className="absolute bottom-3 left-3 z-[500] w-72 max-w-[calc(100%-64px)] rounded-xl border border-[#1E293B] bg-[#0B1120]/92 p-3 backdrop-blur-md">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono-tabular text-xs font-semibold text-[#F8FAFC]">
                {selectedCam.id} · {selectedCam.name}
              </span>
              <button
                type="button"
                onClick={() => setSelectedCam(null)}
                className="text-xs text-[#94A3B8] hover:text-[#F8FAFC]"
                aria-label="Cerrar vista de cámara"
              >
                ✕
              </button>
            </div>
            <p className="mt-1 text-xs text-[#94A3B8]">{selectedCam.caption}</p>
            <div className="mt-2 flex items-center justify-between text-[11px]">
              <span className="font-mono-tabular text-[#38BDF8]">
                Vis: {selectedCam.visibility_km} km
              </span>
              <span className="text-[#64748B]">
                {selectedCam.coords[0].toFixed(3)},{' '}
                {selectedCam.coords[1].toFixed(3)}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Barra inferior de reproducción 4D de RainViewer */}
      <div className="flex flex-wrap items-center gap-3 border-t border-[#1E293B] bg-[#0F172A]/90 px-4 py-2.5">
        <button
          type="button"
          onClick={() => {
            if (!radarFrames.length) return;
            if (frameIndex >= radarFrames.length - 1) setFrameIndex(0);
            setIsPlaying((prev) => !prev);
          }}
          disabled={!radarFrames.length}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[#38BDF8]/40 bg-[#38BDF8]/10 text-[#38BDF8] transition hover:bg-[#38BDF8]/20 disabled:opacity-40"
          aria-label={
            isPlaying ? 'Pausar radar' : 'Reproducir últimas 2 horas de radar'
          }
        >
          {isPlaying ? (
            <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5">
              <rect x="6" y="5" width="4" height="14" rx="1" />
              <rect x="14" y="5" width="4" height="14" rx="1" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" fill="currentColor" className="h-3.5 w-3.5">
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
        </button>

        <span className="font-mono-tabular text-[11px] text-[#64748B]">
          -2h
        </span>
        <input
          type="range"
          min={0}
          max={Math.max(0, radarFrames.length - 1)}
          step={1}
          value={Math.min(frameIndex, Math.max(0, radarFrames.length - 1))}
          disabled={!radarFrames.length}
          onChange={(e) => {
            setIsPlaying(false);
            setFrameIndex(Number(e.target.value));
          }}
          className="vigia-scrubber min-w-[120px] flex-1 disabled:opacity-40"
          aria-label="Línea de tiempo de radar RainViewer"
        />
        <span className="font-mono-tabular min-w-[66px] text-right text-[11px] font-semibold text-[#38BDF8]">
          {formatFrameLabel(radarFrames, frameIndex)}
        </span>

        <div className="hidden items-center gap-3 border-l border-[#1E293B] pl-3 text-[11px] text-[#94A3B8] sm:flex">
          <span>
            Rayos:{' '}
            <strong className="font-mono-tabular text-[#F8FAFC]">
              {layers.lightning.strikes_30km_last_15m}
            </strong>
          </span>
          <span>
            PM2.5:{' '}
            <strong className="font-mono-tabular text-[#F8FAFC]">
              {layers.air_quality_smoke.pm25}
            </strong>
          </span>
          <span>
            Cáms:{' '}
            <strong className="font-mono-tabular text-[#F8FAFC]">
              {layers.public_cameras.pins.length}
            </strong>
          </span>
        </div>
      </div>
    </section>
  );
}
