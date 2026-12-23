import { play } from '../sound';
import L from 'leaflet';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Hydro } from './Hydro';
import type {
  HourlyForecastPoint,
  MapLayers,
  ZoneName,
} from '../types/weather';

const Globe3DView = lazy(() => import('./Globe3DView'));

export interface LayerToggleState {
  radar_live: boolean;
  clouds: boolean;
  simulation: boolean;
  lightning: boolean;
  air_quality_smoke: boolean;
  public_cameras: boolean;
  hydro: boolean;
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

interface TacticalMapProps {
  zoneName: ZoneName;
  center: [number, number];
  layers: MapLayers;
  windDirection: string;
  windSpeedKmh: number;
  onHistory: (value: boolean) => void;
  nowMs: number;
  forecastOffsetHours: number;
  onForecastOffsetChange: (hours: number) => void;
  forecastNext6h?: HourlyForecastPoint[];
  refreshNonce?: number;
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
    key: 'simulation',
    label: 'Simulación',
    activeClass:
      'border-[#A855F7]/65 bg-[#A855F7]/18 text-[#E9D5FF] shadow-[0_0_16px_rgba(168,85,247,0.28)]',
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
  {
    key: 'hydro',
    label: 'Hidro',
    activeClass: 'border-[#58c4b6]/60 bg-[#58c4b6]/15 text-[#72d8c7]',
  },
];

function formatFrameLabel(
  frames: RainViewerFrame[],
  frameIndex: number
): string {
  if (!frames.length) return 'SIN RADAR';
  const clamped = Math.max(0, Math.min(frames.length - 1, frameIndex));

  const date = new Date(frames[clamped].time * 1000);
  return (
    date.toLocaleTimeString('es-AR', {
      hour: '2-digit',
      minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Argentina/Buenos_Aires',
    }) + ' ART'
  );
}

const CARDINAL_TO_BEARING_DEG: Record<string, number> = {
  N: 180,
  NE: 225,
  E: 270,
  SE: 315,
  S: 0,
  SO: 45,
  O: 90,
  NO: 135,
};

function offsetLatLon(
  lat: number,
  lon: number,
  distanceKm: number,
  bearingDeg: number
): [number, number] {
  const rad = (bearingDeg * Math.PI) / 180;
  const dLat = (distanceKm * Math.cos(rad)) / 111.32;
  const dLon =
    (distanceKm * Math.sin(rad)) /
    (111.32 * Math.cos((lat * Math.PI) / 180));
  return [lat + dLat, lon + dLon];
}

export function TacticalMap({
  zoneName,
  center,
  layers,
  windDirection,
  windSpeedKmh,
  forecastOffsetHours,
  onForecastOffsetChange,
  forecastNext6h = [],
  refreshNonce = 0, onHistory, nowMs,
}: TacticalMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const simCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const simPhaseRef = useRef<number>(0);
  const simIntensityRef = useRef<number>(0.12);
  const simTargetRef = useRef<{ intensityBoost: number; gustKmh: number }>({
    intensityBoost: 0.12,
    gustKmh: windSpeedKmh,
  });
  const redrawSimRef = useRef<(() => void) | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const [mapInstance, setMapInstance] = useState<L.Map | null>(null);
  const cloudsLayerRef = useRef<L.TileLayer | null>(null);
  const radarLayerRef = useRef<L.TileLayer | null>(null);
  const overlayGroupRef = useRef<L.LayerGroup | null>(null);

  const [activeLayers, setActiveLayers] = useState<LayerToggleState>({
    radar_live: layers.radar_live.active,
    clouds: false,
    simulation: false,
    lightning: true,
    air_quality_smoke: false,
    public_cameras: false,
    hydro: false,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedCam = layers.public_cameras.pins.find((pin) => pin.id === selectedId);
  const glm = layers.lightning;
  const statusLabels = {
    live_reported: 'En vivo según la fuente', player: 'Reproductor disponible',
    offline: 'Fuera de horario o sin señal', unverified: 'Señal sin verificar',
  };
  const localTime = (stamp: string) => new Date(stamp).toLocaleTimeString('es-AR', {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Argentina/Buenos_Aires',
  });
  const fresh = glm.end && nowMs >= Date.parse(glm.end) && nowMs - Date.parse(glm.end) < 7 * 60_000;

  const [radarHost, setRadarHost] = useState<string>(
    'https://tilecache.rainviewer.com'
  );
  const [radarFrames, setRadarFrames] = useState<RainViewerFrame[]>([]);
  const [radarStatus, setRadarStatus] = useState<'loading' | 'live' | 'error'>(
    'loading'
  );
  const [frameIndex, setFrameIndex] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const history = isPlaying || (activeLayers.radar_live && frameIndex < radarFrames.length - 1);
  useEffect(() => { onHistory(history); }, [history, onHistory]);
  const showFlashes = Boolean(activeLayers.lightning && fresh && !activeLayers.simulation && !history);
  const [is3DOpen, setIs3DOpen] = useState<boolean>(false);
  const [cloudRefreshEpoch, setCloudRefreshEpoch] = useState<number>(() =>
    Math.floor(Date.now() / (10 * 60 * 1000))
  );

  const [lat, lon] = center;

  const activeRadarTileUrl = radarFrames.length
    ? `${radarHost}${radarFrames[Math.max(0, Math.min(radarFrames.length - 1, frameIndex))].path}/256/{z}/{x}/{y}/2/1_1.png`
    : null;
  const activeCloudTileUrl = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_Band13_Clean_Infrared/default/default/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png?_t=${cloudRefreshEpoch}-${refreshNonce}`;

  const initialCenterRef = useRef<[number, number]>([lat, lon]);

  // Inicializar mapa Leaflet una sola vez
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: initialCenterRef.current,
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
    setMapInstance(map);

    return () => {
      map.remove();
      mapRef.current = null;
      setMapInstance(null);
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

  // Cargar frames reales de RainViewer (últimas 2 horas) con refresco automático, al volver a la pestaña y manual
  useEffect(() => {
    const controller = new AbortController();

    async function fetchRadarFrames() {
      setRadarStatus('loading');
      try {
        const resp = await fetch(`${RAINVIEWER_API}?_t=${Date.now()}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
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
    const refreshTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchRadarFrames();
      }
    }, 3 * 60 * 1000);

    const handleVisible = () => {
      if (document.visibilityState === 'visible') {
        fetchRadarFrames();
        setCloudRefreshEpoch(Math.floor(Date.now() / (10 * 60 * 1000)));
      }
    };
    document.addEventListener('visibilitychange', handleVisible);

    return () => {
      controller.abort();
      window.clearInterval(refreshTimer);
      document.removeEventListener('visibilitychange', handleVisible);
    };
  }, [refreshNonce]);

  // Refresco periódico de nubes GOES-East cada 10 min
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        setCloudRefreshEpoch(Math.floor(Date.now() / (10 * 60 * 1000)));
      }
    }, 10 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Sincronizar capa Simulación con el switch LIVE / +1h..+6h (y frenar Play al volver a 0)
  const [prevForecastOffset, setPrevForecastOffset] = useState(forecastOffsetHours);
  if (prevForecastOffset !== forecastOffsetHours) {
    setPrevForecastOffset(forecastOffsetHours);
    if (forecastOffsetHours === 0) {
      setIsPlaying(false);
      setActiveLayers((prev) =>
        prev.simulation ? { ...prev, simulation: false } : prev
      );
    } else {
      setActiveLayers((prev) =>
        prev.simulation ? prev : { ...prev, simulation: true }
      );
    }
  }

  // Actualizar objetivos del simulador sin reiniciar ni hacer saltar el canvas cuando Play avanza +1h..+6h
  useEffect(() => {
    const ptIdx = Math.min(
      Math.max(0, forecastOffsetHours),
      Math.max(0, forecastNext6h.length - 1)
    );
    const activePoint = forecastNext6h[ptIdx];
    const cloudPct = activePoint?.cloud_cover_pct ?? 55;
    const rainMm = activePoint?.rain_mm ?? 0;
    const gustKmh = activePoint?.gusts_kmh ?? windSpeedKmh;

    const intensityBoost =
      rainMm >= 10
        ? 0.34
        : rainMm >= 3
          ? 0.22
          : rainMm > 0.2
            ? 0.12
            : 0.02 + (cloudPct / 100) * 0.08;

    simTargetRef.current = { intensityBoost, gustKmh };

    // En pausa, al elegir una hora manualmente, posicionar y redibujar el cuadro estático
    if (!isPlaying && activeLayers.simulation) {
      simPhaseRef.current = forecastOffsetHours * 2.2;
      simIntensityRef.current = intensityBoost;
      redrawSimRef.current?.();
    }
  }, [
    forecastOffsetHours,
    forecastNext6h,
    windSpeedKmh,
    isPlaying,
    activeLayers.simulation,
  ]);

  // Simulador visual georreferenciado estilo SINARAME ZH MAX [dBZ] (continuo y sin saltos entre horas)
  useEffect(() => {
    const canvas = simCanvasRef.current;
    const map = mapRef.current;
    if (!canvas || !map) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (!activeLayers.simulation) {
      redrawSimRef.current = null;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    const bearingDeg = CARDINAL_TO_BEARING_DEG[windDirection] ?? 45;
    const rad = ((bearingDeg - 90) * Math.PI) / 180;

    // Radio real del radar SINARAME sobre el terreno (80 km alrededor del centro de zona)
    const radarRadiusKm = 80;
    const dLat = radarRadiusKm / 111.32;
    const dLon = radarRadiusKm / (111.32 * Math.cos((lat * Math.PI) / 180));
    const nwLatLng = L.latLng(lat + dLat, lon - dLon);
    const seLatLng = L.latLng(lat - dLat, lon + dLon);

    // Buffer cuadrado offscreen para el disco de radar georreferenciado
    const size = 148;
    const offscreen = document.createElement('canvas');
    offscreen.width = size;
    offscreen.height = size;
    const octx = offscreen.getContext('2d');
    if (!octx) return;
    const img = octx.createImageData(size, size);
    const data = img.data;

    const hash = (x: number, y: number): number => {
      const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
      return n - Math.floor(n);
    };
    const vnoise = (x: number, y: number): number => {
      const ix = Math.floor(x);
      const iy = Math.floor(y);
      const fx = x - ix;
      const fy = y - iy;
      const ux = fx * fx * (3 - 2 * fx);
      const uy = fy * fy * (3 - 2 * fy);
      const a = hash(ix, iy);
      const b = hash(ix + 1, iy);
      const c = hash(ix, iy + 1);
      const d = hash(ix + 1, iy + 1);
      return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
    };
    const fbm = (x: number, y: number): number =>
      0.55 * vnoise(x, y) +
      0.3 * vnoise(x * 2.1 + 3.7, y * 2.1 + 1.3) +
      0.15 * vnoise(x * 4.2 + 9.1, y * 4.2 + 5.2);

    const dbzColor = (val: number): [number, number, number, number] => {
      if (val < 0.36) return [0, 0, 0, 0];
      if (val < 0.49) return [30, 110, 184, 128]; // 10-20 dBZ azul
      if (val < 0.60) return [34, 148, 72, 160]; // 20-30 dBZ verde
      if (val < 0.70) return [196, 190, 45, 188]; // 30-40 dBZ amarillo
      if (val < 0.79) return [214, 58, 42, 208]; // 40-50 dBZ rojo
      if (val < 0.88) return [178, 36, 148, 224]; // 50-58 dBZ magenta
      return [224, 242, 254, 238]; // 58+ dBZ extremo
    };

    let rafId = 0;
    let lastNow = performance.now();

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      if (canvas.width !== rect.width || canvas.height !== rect.height) {
        canvas.width = Math.max(1, Math.floor(rect.width));
        canvas.height = Math.max(1, Math.floor(rect.height));
      }
    };

    const drawFrame = (dtSec: number) => {
      resize();
      const w = canvas.width;
      const h = canvas.height;
      const target = simTargetRef.current;

      if (dtSec > 0) {
        // Avance suave basado en tiempo real y transición gradual de intensidad entre horas
        simPhaseRef.current += dtSec * 4.5;
        simIntensityRef.current +=
          (target.intensityBoost - simIntensityRef.current) * 0.06;
      }

      const speed = Math.max(0.03, (target.gustKmh / 28) * 0.045);
      const ox = simPhaseRef.current * Math.cos(rad) * speed;
      const oy = simPhaseRef.current * Math.sin(rad) * speed;
      const intensityBoost = simIntensityRef.current;

      for (let py = 0; py < size; py++) {
        const ny = (py / size - 0.5) * 2;
        for (let px = 0; px < size; px++) {
          const nx = (px / size - 0.5) * 2;
          const dist = Math.sqrt(nx * nx + ny * ny);
          const idx = (py * size + px) * 4;

          if (dist > 0.98) {
            data[idx + 3] = 0;
            continue;
          }

          const field = fbm(px * 0.055 - ox, py * 0.055 - oy);
          const edgeFade = Math.max(0, 1 - Math.pow(dist / 0.98, 4));
          const val = (field + intensityBoost - 0.12) * edgeFade + (1 - dist) * 0.07;
          const [r, g, b, a] = dbzColor(val);
          data[idx] = r;
          data[idx + 1] = g;
          data[idx + 2] = b;
          data[idx + 3] = a;
        }
      }
      octx.putImageData(img, 0, 0);

      // Proyectar el disco de radar en las coordenadas exactas actuales de Leaflet
      const nwPt = map.latLngToContainerPoint(nwLatLng);
      const sePt = map.latLngToContainerPoint(seLatLng);
      const drawX = nwPt.x;
      const drawY = nwPt.y;
      const drawW = sePt.x - nwPt.x;
      const drawH = sePt.y - nwPt.y;
      const cx = drawX + drawW / 2;
      const cy = drawY + drawH / 2;

      ctx.clearRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(offscreen, drawX, drawY, drawW, drawH);

      // Anillos georreferenciados (80 km y 40 km)
      ctx.save();
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.5)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.ellipse(cx, cy, drawW / 2, drawH / 2, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(226, 232, 240, 0.2)';
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.ellipse(cx, cy, drawW / 4, drawH / 4, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    };

    const handleMapMove = () => drawFrame(0);
    redrawSimRef.current = () => drawFrame(0);
    map.on('move zoom resize', handleMapMove);

    // Primer render estático sin saltar la fase si ya estaba en reproducción
    drawFrame(0);

    if (isPlaying) {
      const tick = (now: number) => {
        const dt = Math.min(0.05, Math.max(0, (now - lastNow) / 1000));
        lastNow = now;
        drawFrame(dt);
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      redrawSimRef.current = null;
      map.off('move zoom resize', handleMapMove);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [lat, lon, isPlaying, activeLayers.simulation, windDirection]);

  useEffect(() => {
    if (!isPlaying || activeLayers.simulation || !activeLayers.radar_live || radarFrames.length < 2) return;
    const timer = window.setInterval(() => {
      setFrameIndex(i => (i + 1) % radarFrames.length);
    }, 900);
    return () => window.clearInterval(timer);
  }, [isPlaying, activeLayers.simulation, activeLayers.radar_live, radarFrames.length]);

  const forecastOffsetRef = useRef(forecastOffsetHours);
  useEffect(() => {
    forecastOffsetRef.current = forecastOffsetHours;
  }, [forecastOffsetHours]);

  useEffect(() => {
    if (!isPlaying || !activeLayers.simulation) return;
    const maxHour = Math.max(1, Math.min(5, forecastNext6h.length ? forecastNext6h.length - 1 : 5));
    const timer = window.setInterval(() => {
      const current = forecastOffsetRef.current;
      const next = current >= 1 && current < maxHour ? current + 1 : 1;
      onForecastOffsetChange(next);
    }, 2200);
    return () => window.clearInterval(timer);
  }, [isPlaying, activeLayers.simulation, forecastNext6h.length, onForecastOffsetChange]);

  // Actualizar capa de nubes satelitales reales GOES-East IR (NASA GIBS, gratis sin API key)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (cloudsLayerRef.current) {
      map.removeLayer(cloudsLayerRef.current);
      cloudsLayerRef.current = null;
    }

    if (!activeLayers.clouds || activeLayers.simulation) return;

    cloudsLayerRef.current = L.tileLayer(activeCloudTileUrl, {
      opacity: 0.52,
      zIndex: 350,
      maxNativeZoom: 6,
      maxZoom: 15,
      className: 'vigia-clouds-layer',
      attribution: 'NASA GIBS GOES-East IR',
    }).addTo(map);
  }, [activeLayers.clouds, activeLayers.simulation, activeCloudTileUrl]);

  // Actualizar tile layer de RainViewer según toggle y frame actual
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (radarLayerRef.current) {
      map.removeLayer(radarLayerRef.current);
      radarLayerRef.current = null;
    }

    if (!activeLayers.radar_live || activeLayers.simulation || !radarFrames.length) return;
    const safeIdx = Math.max(0, Math.min(radarFrames.length - 1, frameIndex));
    const frame = radarFrames[safeIdx];
    const tileUrl = `${radarHost}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`;

    radarLayerRef.current = L.tileLayer(tileUrl, {
      opacity: 0.68,
      zIndex: 400,
      maxNativeZoom: 7,
      maxZoom: 15,
    }).addTo(map);
  }, [activeLayers.radar_live, activeLayers.simulation, radarFrames, frameIndex, radarHost]);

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
      fill: showFlashes && glm.points.length > 0,
      fillColor: '#F59E0B',
      fillOpacity: 0.06,
      interactive: false,
    }).addTo(group);

    if (showFlashes) {
      for (const point of glm.points) {
        L.circleMarker(point, {
          radius: 4, color: '#FDE68A', weight: 1, fillColor: '#F59E0B', fillOpacity: 0.9,
        }).bindTooltip('Destello óptico · GOES-19 GLM').addTo(group);
      }
    }

    // Capa Humo / PM2.5
    if (activeLayers.air_quality_smoke && !activeLayers.simulation) {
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

    // Capa de proyección de advección de nubes/viento cuando se adelanta (+1h..+6h)
    if (forecastOffsetHours > 0) {
      const bearing = CARDINAL_TO_BEARING_DEG[windDirection] ?? 45;
      const moveKm = Math.max(8, windSpeedKmh * 0.55) * forecastOffsetHours;
      const [projLat, projLon] = offsetLatLon(lat, lon, moveKm, bearing);

      L.polyline(
        [
          [lat, lon],
          [projLat, projLon],
        ],
        {
          color: '#38BDF8',
          weight: 2,
          dashArray: '5 6',
          opacity: 0.85,
          interactive: false,
        }
      ).addTo(group);

      L.circle([projLat, projLon], {
        radius: 14000 + forecastOffsetHours * 2200,
        color: '#38BDF8',
        weight: 1.5,
        dashArray: '4 4',
        fillColor: '#38BDF8',
        fillOpacity: 0.14,
        interactive: false,
      })
        .bindTooltip(`Proyección +${forecastOffsetHours}h`, {
          permanent: true,
          direction: 'top',
          offset: [0, -8],
          className: 'vigia-zone-label',
        })
        .addTo(group);
    }

    // Pins de cámaras públicas
    if (activeLayers.public_cameras && !activeLayers.simulation) {
      for (const cam of layers.public_cameras.pins) {
        const dotColor = cam.status === 'live_reported' ? '#10B981'
          : cam.status === 'player' ? '#38BDF8' : '#94A3B8';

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
          .on('click', () => setSelectedId(cam.id))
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
    activeLayers.simulation,
    showFlashes,
    glm.points,
    layers.air_quality_smoke.pm25,
    layers.public_cameras.pins,
    forecastOffsetHours,
    windDirection,
    windSpeedKmh,
  ]);

  function exitSimulation() {
    setIsPlaying(false);
    setActiveLayers((prev) =>
      prev.simulation ? { ...prev, simulation: false } : prev
    );
    if (forecastOffsetHours > 0) {
      onForecastOffsetChange(0);
    }
  }

  function toggleLayer(key: keyof LayerToggleState) {
    if (key !== 'hydro') void play('layer');
    if (key === 'radar_live') {
      setIsPlaying(false);
      setFrameIndex(Math.max(0, radarFrames.length - 1));
    }
    if (key === 'simulation') {
      if (activeLayers.simulation) {
        exitSimulation();
      } else {
        setIsPlaying(false);
        setActiveLayers((prev) => ({ ...prev, simulation: true }));
        if (forecastOffsetHours === 0) {
          onForecastOffsetChange(1);
        }
      }
      return;
    }

    if (
      activeLayers.simulation &&
      (key === 'radar_live' || key === 'clouds')
    ) {
      setIsPlaying(false);
      setActiveLayers((prev) => ({
        ...prev,
        [key]: true,
        simulation: false,
      }));
      if (forecastOffsetHours > 0) {
        onForecastOffsetChange(0);
      }
      return;
    }

    setActiveLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  return (
    <section className="cartography relative flex min-h-[430px] flex-col overflow-hidden rounded-2xl border border-[#1E293B] bg-[#111827] lg:min-h-[520px]">
      <div className="map-mode">
        <button aria-pressed={!activeLayers.simulation && !history} onClick={()=>{exitSimulation(); setFrameIndex(Math.max(0,radarFrames.length-1))}}>{history && !activeLayers.simulation ? 'Volver al vivo' : 'En vivo'}</button>
        <button aria-pressed={activeLayers.simulation} onClick={()=>{if(!activeLayers.simulation) toggleLayer('simulation')}}>Simulación ilustrativa</button>
      </div>
      {/* Viewport del Mapa Leaflet Real + Radar RainViewer */}
      <div className="relative flex-1 bg-[#090E1A]">
        <div
          ref={containerRef}
          className="h-full min-h-[380px] w-full lg:min-h-[468px]"
        />

        {/* Canvas de simulación visual estilo SINARAME ZH MAX [dBZ] */}
        <canvas
          ref={simCanvasRef}
          className={`pointer-events-none absolute inset-0 z-[450] h-full w-full transition-opacity duration-300 ${
            activeLayers.simulation ? 'opacity-90' : 'opacity-0'
          }`}
          aria-hidden="true"
        />

        {activeLayers.simulation && (
          <>
            <div className="pointer-events-auto absolute bottom-3 left-3 z-[500] flex items-center gap-2 rounded-lg border border-[#A855F7]/35 bg-[#0B1120]/88 px-2.5 py-1 text-[10px] font-medium text-[#E9D5FF]/90 backdrop-blur-md">
              <span>Simulación ilustrativa · Sin datos de radar</span>
              <button
                type="button"
                onClick={exitSimulation}
                className="rounded border border-[#A855F7]/50 bg-[#A855F7]/20 px-1.5 py-0.5 text-[10px] font-bold text-[#F8FAFC] transition hover:bg-[#A855F7]/35"
              >
                ✕ Salir
              </button>
            </div>
          </>
        )}

        {/* Toolbar flotante de capas + Vista 3D */}
        <div className="pointer-events-none absolute top-3 right-3 left-3 z-[500] flex flex-wrap items-center justify-between gap-2">
          <div className="layer-row pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-xl border border-[#1E293B] bg-[#0B1120]/85 p-1.5 backdrop-blur-md">
            {LAYER_META.filter(l => l.key !== 'simulation').map(({ key, label, activeClass }) => {
              const isOn =
                (key === 'radar_live' || key === 'clouds') &&
                activeLayers.simulation
                  ? false
                  : activeLayers[key];
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={isOn && !activeLayers.simulation}
                  disabled={activeLayers.simulation}
                  onClick={() => toggleLayer(key)}
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition sm:py-1 ${
                    isOn
                      ? activeClass
                      : 'border-transparent text-[#94A3B8] hover:bg-[#1E293B]/60 hover:text-[#F8FAFC]'
                  }`}
                >
                  {label}
                </button>
              );
            })}

            <button
              type="button"
              disabled={activeLayers.simulation} onClick={() => setIs3DOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#38BDF8]/50 bg-[#38BDF8]/10 px-2.5 py-1.5 text-[11px] font-bold text-[#38BDF8] transition hover:bg-[#38BDF8]/20 sm:py-1"
              title="Abrir globo 3D nativo con satélite, nubes GOES-East y radar en vivo"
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
            </button>
          </div>

          {/* Telemetría rápida del radar */}
          <div className="pointer-events-auto hidden rounded-xl border border-[#1E293B] bg-[#0B1120]/85 px-3 py-1.5 text-[11px] backdrop-blur-md sm:block">
            <span className="font-mono-tabular font-semibold text-[#38BDF8]">
              {activeLayers.simulation ? 'Ilustración' : formatFrameLabel(radarFrames, frameIndex)}
            </span>
            <span className="mx-1.5 text-[#475569]">·</span>
            <span className="text-[#94A3B8]">
              {activeLayers.simulation
                ? `Simulación +${Math.max(1, forecastOffsetHours)}h · viento ${windDirection} ${windSpeedKmh} km/h`
                : radarStatus === 'live'
                  ? `RainViewer (${radarFrames.length} frames)`
                  : radarStatus === 'loading'
                    ? 'Cargando radar…'
                    : 'Radar no disponible'}
            </span>
          </div>
        </div>

      </div>

      <div className="grid gap-3 border-t border-slate-800 bg-[#0B1120] p-3 text-xs text-slate-300">
        {activeLayers.lightning && (
          <div aria-live="polite">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-amber-300">Rayos · 30 km · 15 min</strong>
              <span className="font-mono text-slate-100">
                {!fresh || glm.status === 'unavailable' ? 'Fuente no disponible'
                  : glm.status === 'partial' ? 'Datos parciales · ' + glm.valid_files + '/' + glm.expected_files
                  : glm.flashes + (glm.flashes === 1 ? ' destello detectado' : ' destellos detectados')}
              </span>
            </div>
            <p className="mt-1 text-slate-400">
              NOAA GOES-19 GLM {glm.start && glm.end && '· ' + localTime(glm.start) + '–' + localTime(glm.end) + ' ART'}
              {' · '}Detecciones ópticas, incluso dentro de las nubes.
              {(activeLayers.simulation || history) && ' Detecciones actuales ocultas en esta vista.'}
              {fresh && glm.flashes != null && glm.flashes > glm.points.length && ' Mapa limitado a 250 puntos.'}
            </p>
          </div>
        )}
        {activeLayers.hydro && history && !activeLayers.simulation && (
          <p className="text-xs">Volvé al vivo para consultar Hidro.</p>
        )}
        <Hydro
          map={mapInstance}
          active={activeLayers.hydro && !activeLayers.simulation && !history}
        />
        {activeLayers.public_cameras && !activeLayers.simulation && (
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <strong>Cámaras del AMBA</strong>
              {!layers.public_cameras.pins.length && <span>Fuente no disponible</span>}
              {layers.public_cameras.pins.map((cam) => (
                <button key={cam.id} type="button" aria-pressed={cam.id === selectedId}
                  onClick={() => setSelectedId(cam.id === selectedId ? null : cam.id)}
                  className="rounded-lg border border-slate-700 px-3 py-2 text-sky-300 hover:bg-slate-800 aria-pressed:bg-sky-950">
                  {cam.name}
                </button>
              ))}
            </div>
            {selectedCam && (
              <div className="mt-3 rounded-lg border border-slate-700 p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <strong>{selectedCam.name} · {selectedCam.provider}</strong>
                  <button type="button" className="text-sky-300" onClick={() => setSelectedId(null)}>Cerrar cámara</button>
                </div>
                {selectedCam.video_id && (
                  <iframe className="aspect-video min-h-[210px] w-full rounded-md"
                    title={'Cámara de ' + selectedCam.name}
                    src={'https://www.youtube-nocookie.com/embed/' + selectedCam.video_id + '?playsinline=1&rel=0'}
                    referrerPolicy="strict-origin-when-cross-origin" allowFullScreen />
                )}
                <p className="my-2 text-slate-400">
                  {statusLabels[selectedCam.status]} · Ubicación aproximada
                  {layers.public_cameras.checked_at && ' · Consulta ' + localTime(layers.public_cameras.checked_at) + ' ART'}
                </p>
                <a href={selectedCam.url} target="_blank" rel="noopener noreferrer" className="text-sky-300 underline">Ver en la fuente ↗ · Señal sin verificar</a>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Barra inferior de reproducción 4D + Switch Tiempo Real / Adelantar */}
      <div className="flex flex-wrap items-center gap-2.5 border-t border-[#1E293B] bg-[#0F172A]/90 px-4 py-2.5">
        <button
          type="button"
          onClick={() => {
            if (activeLayers.simulation && !isPlaying && forecastOffsetHours === 0) {
              onForecastOffsetChange(1);
            }
            setIsPlaying(!isPlaying);
          }}
          disabled={!activeLayers.simulation && (!activeLayers.radar_live || radarFrames.length < 2)}
          className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition sm:h-7 sm:w-7 ${
            isPlaying
              ? 'border-[#A855F7]/70 bg-[#A855F7]/20 text-[#E9D5FF]'
              : 'border-[#38BDF8]/40 bg-[#38BDF8]/10 text-[#38BDF8] hover:bg-[#38BDF8]/20'
          }`}
          aria-label={
            activeLayers.simulation
              ? isPlaying
                ? 'Pausar simulación'
                : 'Reproducir simulación'
              : isPlaying
                ? 'Pausar radar'
                : 'Reproducir historial de radar'
          }
          title={
            activeLayers.simulation
              ? isPlaying
                ? 'Pausar simulación'
                : 'Reproducir simulación'
              : isPlaying
                ? 'Pausar radar'
                : 'Reproducir historial de radar'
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
          disabled={!radarFrames.length || activeLayers.simulation || !activeLayers.radar_live}
          onChange={(e) => {
            setIsPlaying(false);
            onForecastOffsetChange(0);
            setFrameIndex(Number(e.target.value));
          }}
          className="vigia-scrubber min-w-[90px] flex-1 disabled:opacity-40"
          aria-label="Línea de tiempo de radar RainViewer"
        />
        <span className="font-mono-tabular min-w-[60px] text-right text-[11px] font-semibold text-[#38BDF8]">
          {forecastOffsetHours > 0
            ? `+${forecastOffsetHours}h EST`
            : formatFrameLabel(radarFrames, frameIndex)}
        </span>

        {!activeLayers.simulation && <span className="text-xs">{history ? 'Historial · ART' : 'Radar · ART'}</span>}
        {/* Switch Tiempo Real / Adelantar proyección */}
        <div className="flex flex-wrap items-center gap-1">
          {activeLayers.simulation && [0, 1, 2, 3, 4, 5].map((h) => {
            const active = forecastOffsetHours === h;
            return (
              <button
                key={h}
                aria-pressed={active}
                type="button"
                onClick={() => {
                  setIsPlaying(false);
                  onForecastOffsetChange(h);
                  if (h === 0 && radarFrames.length) {
                    setFrameIndex(radarFrames.length - 1);
                  }
                }}
                className={`font-mono-tabular rounded-md border px-2.5 py-1.5 text-[11px] font-semibold transition sm:px-2 sm:py-0.5 sm:text-[10px] ${
                  active
                    ? h === 0
                      ? 'border-[#10B981]/50 bg-[#10B981]/15 text-[#10B981]'
                      : 'border-[#38BDF8]/60 bg-[#38BDF8]/15 text-[#38BDF8]'
                    : 'border-transparent text-[#64748B] hover:border-[#1E293B] hover:text-[#F8FAFC]'
                }`}
                title={
                  h === 0
                    ? 'Volver al tiempo real'
                    : `Adelantar proyección estimada +${h} hora${h > 1 ? 's' : ''}`
                }
              >
                {h === 0 ? 'Salir' : `+${h}h`}
              </button>
            );
          })}
        </div>
      </div>
      {is3DOpen && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-[#020617]/95 text-sm font-semibold text-[#38BDF8]">
              Cargando globo 3D…
            </div>
          }
        >
          <Globe3DView
            zoneName={zoneName}
            center={center}
            radarTileUrl={activeRadarTileUrl}
            cloudTileUrl={activeCloudTileUrl}
            windDirection={windDirection}
            windSpeedKmh={windSpeedKmh}
            cameras={activeLayers.public_cameras ? layers.public_cameras.pins : []}
            initialShowRadar={activeLayers.radar_live}
            initialShowClouds={activeLayers.clouds}
            onClose={() => setIs3DOpen(false)}
          />
        </Suspense>
      )}
    </section>
  );
}
