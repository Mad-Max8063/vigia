import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import type { PublicCameraPin, ZoneName } from '../types/weather';

// Necesario en Vite + MapLibre v6 para que el Web Worker resuelva en producción
maplibregl.setWorkerUrl(workerUrl);

interface Globe3DViewProps {
  zoneName: ZoneName;
  center: [number, number]; // [lat, lon]
  radarTileUrl: string | null;
  cloudTileUrl: string;
  windDirection: string;
  windSpeedKmh: number;
  cameras: PublicCameraPin[];
  initialShowRadar: boolean;
  initialShowClouds: boolean;
  onClose: () => void;
}

type BasemapMode = 'satellite' | 'osm';

function createCircleRingGeoJson(
  lat: number,
  lon: number,
  radiusKm: number,
  steps = 72
): GeoJSON.Feature<GeoJSON.LineString> {
  const coords: [number, number][] = [];
  const dLat = radiusKm / 111.32;
  const dLon = radiusKm / (111.32 * Math.cos((lat * Math.PI) / 180));
  for (let i = 0; i <= steps; i++) {
    const theta = (i / steps) * 2 * Math.PI;
    coords.push([lon + dLon * Math.cos(theta), lat + dLat * Math.sin(theta)]);
  }
  return {
    type: 'Feature',
    properties: { radiusKm },
    geometry: {
      type: 'LineString',
      coordinates: coords,
    },
  };
}

export function Globe3DView({
  zoneName,
  center,
  radarTileUrl,
  cloudTileUrl,
  windDirection,
  windSpeedKmh,
  cameras,
  initialShowRadar,
  initialShowClouds,
  onClose,
}: Globe3DViewProps) {
  const [lat, lon] = center;
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const orbitRafRef = useRef<number>(0);

  const [basemap, setBasemap] = useState<BasemapMode>('satellite');
  const [showRadar, setShowRadar] = useState<boolean>(initialShowRadar);
  const [showClouds, setShowClouds] = useState<boolean>(initialShowClouds);
  const [showOverlays, setShowOverlays] = useState<boolean>(true);
  const [isOrbiting, setIsOrbiting] = useState<boolean>(false);
  const [webglError, setWebglError] = useState<string | null>(null);

  // Cerrar con Escape y bloquear scroll de fondo mientras está abierto
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const initialConfigRef = useRef({
    lat,
    lon,
    zoneName,
    radarTileUrl,
    cloudTileUrl,
    cameras,
    initialShowClouds,
    initialShowRadar,
  });

  // Inicializar globo 3D de MapLibre GL una sola vez al abrir el modal
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container) return;
    let cancelled = false;
    const {
      lat,
      lon,
      zoneName,
      radarTileUrl,
      cloudTileUrl,
      cameras,
      initialShowClouds,
      initialShowRadar,
    } = initialConfigRef.current;

    const sources: Record<string, maplibregl.SourceSpecification> = {
      'esri-sat': {
        type: 'raster',
        tiles: [
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        ],
        tileSize: 256,
        maxzoom: 17,
        attribution: 'Esri World Imagery',
      },
      'osm-base': {
        type: 'raster',
        tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 18,
        attribution: '&copy; OpenStreetMap',
      },
      'nasa-clouds': {
        type: 'raster',
        tiles: [cloudTileUrl],
        tileSize: 256,
        maxzoom: 6,
        attribution: 'NASA GIBS GOES-East IR',
      },
      'amba-rings': {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            createCircleRingGeoJson(lat, lon, 15),
            createCircleRingGeoJson(lat, lon, 30),
          ],
        },
      },
      'amba-points': {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { kind: 'zone', label: zoneName },
              geometry: { type: 'Point', coordinates: [lon, lat] },
            },
            ...cameras.map(
              (cam): GeoJSON.Feature<GeoJSON.Point> => ({
                type: 'Feature',
                properties: {
                  kind: 'camera',
                  label: `${cam.id} · ${cam.name}`,
                  status: cam.status,
                },
                geometry: {
                  type: 'Point',
                  coordinates: [cam.coords[1], cam.coords[0]],
                },
              })
            ),
          ],
        },
      },
    };

    const layers: maplibregl.LayerSpecification[] = [
      {
        id: 'bg-space',
        type: 'background',
        paint: { 'background-color': '#020617' },
      },
      {
        id: 'layer-esri-sat',
        type: 'raster',
        source: 'esri-sat',
        layout: { visibility: 'visible' },
        paint: {
          'raster-brightness-max': 0.72,
          'raster-saturation': -0.25,
          'raster-contrast': 0.14,
        },
      },
      {
        id: 'layer-osm-base',
        type: 'raster',
        source: 'osm-base',
        layout: { visibility: 'none' },
        paint: {
          'raster-brightness-max': 0.42,
          'raster-saturation': -0.75,
          'raster-contrast': 0.28,
        },
      },
      {
        id: 'layer-nasa-clouds',
        type: 'raster',
        source: 'nasa-clouds',
        layout: { visibility: initialShowClouds ? 'visible' : 'none' },
        paint: {
          'raster-opacity': 0.56,
          'raster-contrast': 0.35,
          'raster-brightness-min': 0.05,
        },
      },
    ];

    if (radarTileUrl) {
      sources['rainviewer-radar'] = {
        type: 'raster',
        tiles: [radarTileUrl],
        tileSize: 256,
        maxzoom: 7,
        attribution: 'RainViewer',
      };
      layers.push({
        id: 'layer-rainviewer-radar',
        type: 'raster',
        source: 'rainviewer-radar',
        layout: { visibility: initialShowRadar ? 'visible' : 'none' },
        paint: {
          'raster-opacity': 0.72,
        },
      });
    }

    layers.push(
      {
        id: 'layer-amba-rings',
        type: 'line',
        source: 'amba-rings',
        layout: { visibility: 'visible' },
        paint: {
          'line-color': '#38BDF8',
          'line-width': 2,
          'line-opacity': 0.7,
          'line-dasharray': [3, 3],
        },
      },
      {
        id: 'layer-zone-halo',
        type: 'circle',
        source: 'amba-points',
        filter: ['==', ['get', 'kind'], 'zone'],
        layout: { visibility: 'visible' },
        paint: {
          'circle-radius': 14,
          'circle-color': '#38BDF8',
          'circle-opacity': 0.22,
          'circle-stroke-width': 1.5,
          'circle-stroke-color': '#38BDF8',
        },
      },
      {
        id: 'layer-zone-core',
        type: 'circle',
        source: 'amba-points',
        filter: ['==', ['get', 'kind'], 'zone'],
        layout: { visibility: 'visible' },
        paint: {
          'circle-radius': 6,
          'circle-color': '#38BDF8',
          'circle-stroke-width': 2,
          'circle-stroke-color': '#020617',
        },
      },
      {
        id: 'layer-cam-dots',
        type: 'circle',
        source: 'amba-points',
        filter: ['==', ['get', 'kind'], 'camera'],
        layout: { visibility: 'visible' },
        paint: {
          'circle-radius': 5.5,
          'circle-color': [
            'match',
            ['get', 'status'],
            'live_reported',
            '#10B981',
            'player',
            '#38BDF8',
            '#94A3B8',
          ],
          'circle-stroke-width': 1.8,
          'circle-stroke-color': '#020617',
        },
      }
    );

    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container,
        style: {
          version: 8,
          projection: { type: 'globe' },
          sky: {
            'sky-color': '#020617',
            'horizon-color': '#0369a1',
            'sky-horizon-blend': 0.45,
            'atmosphere-blend': [
              'interpolate',
              ['linear'],
              ['zoom'],
              0,
              0.9,
              5,
              0.7,
              8,
              0.2,
            ],
          },
          sources,
          layers,
        },
        center: [lon, lat],
        zoom: 2.7,
        pitch: 18,
        bearing: 0,
        maxPitch: 75,
        attributionControl: { compact: true },
      });
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Tu navegador no tiene WebGL habilitado para la vista 3D.';
      queueMicrotask(() => {
        if (!cancelled) setWebglError(message);
      });
      return () => {
        cancelled = true;
      };
    }

    map.addControl(
      new maplibregl.NavigationControl({ visualizePitch: true }),
      'bottom-right'
    );

    let flyTimeout = 0;
    let userInteracted = false;
    map.on('load', () => {
      if (userInteracted || cancelled) return;
      flyTimeout = window.setTimeout(() => {
        if (userInteracted || cancelled) return;
        map.flyTo({
          center: [lon, lat],
          zoom: 8.6,
          pitch: 56,
          bearing: -18,
          duration: 2800,
          essential: true,
        });
      }, 750);
    });

    const stopOrbitOnInteract = () => {
      userInteracted = true;
      window.clearTimeout(flyTimeout);
      setIsOrbiting(false);
    };
    map.on('mousedown', stopOrbitOnInteract);
    map.on('touchstart', stopOrbitOnInteract);
    map.on('wheel', stopOrbitOnInteract);

    mapRef.current = map;

    return () => {
      cancelled = true;
      window.clearTimeout(flyTimeout);
      window.cancelAnimationFrame(orbitRafRef.current);
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Sincronizar toggles de capas sin reconstruir el globo
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.isStyleLoaded()) return;

    const setVis = (id: string, visible: boolean) => {
      if (map.getLayer(id)) {
        map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      }
    };

    setVis('layer-esri-sat', basemap === 'satellite');
    setVis('layer-osm-base', basemap === 'osm');
    setVis('layer-nasa-clouds', showClouds);
    setVis('layer-rainviewer-radar', showRadar);
    setVis('layer-amba-rings', showOverlays);
    setVis('layer-zone-halo', showOverlays);
    setVis('layer-zone-core', showOverlays);
    setVis('layer-cam-dots', showOverlays);
  }, [basemap, showClouds, showRadar, showOverlays]);

  // Auto-órbita suave alrededor de la zona
  useEffect(() => {
    if (!isOrbiting) {
      window.cancelAnimationFrame(orbitRafRef.current);
      return;
    }
    const tick = () => {
      const map = mapRef.current;
      if (!map) return;
      map.setBearing((map.getBearing() + 0.14) % 360);
      orbitRafRef.current = window.requestAnimationFrame(tick);
    };
    orbitRafRef.current = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(orbitRafRef.current);
  }, [isOrbiting]);

  const moveCamera = (zoom: number, pitch: number, bearing: number) => {
    setIsOrbiting(false);
    mapRef.current?.flyTo({
      center: [lon, lat],
      zoom,
      pitch,
      bearing,
      duration: 1800,
      essential: true,
    });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Vista 3D de ${zoneName}`}
      className="fixed inset-0 z-[1000] flex flex-col bg-[#020617] text-[#F8FAFC]"
    >
      {/* Header flotante táctico */}
      <div className="pointer-events-none absolute top-3 right-3 left-3 z-20 flex flex-wrap items-center justify-between gap-2">
        <div className="pointer-events-auto flex flex-wrap items-center gap-2 rounded-xl border border-[#1E293B] bg-[#0B1120]/88 px-3 py-2 backdrop-blur-md">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border border-[#38BDF8]/45 bg-[#38BDF8]/12 px-2.5 py-1 text-xs font-bold text-[#38BDF8] transition hover:bg-[#38BDF8]/22"
          >
            <span aria-hidden="true">←</span>
            <span>Volver a 2D</span>
          </button>

          <span className="hidden h-4 w-px bg-[#1E293B] sm:inline-block" />

          <div className="flex items-center gap-2 text-xs">
            <span className="h-2 w-2 rounded-full bg-[#38BDF8]" />
            <strong className="font-bold text-[#F8FAFC]">{zoneName}</strong>
            <span className="font-mono-tabular hidden text-[#94A3B8] sm:inline">
              · {windDirection} {windSpeedKmh} km/h
            </span>
          </div>
        </div>

        {/* Presets de cámara 3D */}
        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-xl border border-[#1E293B] bg-[#0B1120]/88 p-1.5 backdrop-blur-md">
          <button
            type="button"
            onClick={() => moveCamera(2.6, 18, 0)}
            className="min-h-[30px] rounded-lg px-2.5 py-1 text-[11px] font-semibold text-[#CBD5E1] transition hover:bg-[#1E293B] hover:text-[#F8FAFC]"
          >
            Órbita
          </button>
          <button
            type="button"
            onClick={() => moveCamera(8.8, 58, -18)}
            className="min-h-[30px] rounded-lg px-2.5 py-1 text-[11px] font-semibold text-[#CBD5E1] transition hover:bg-[#1E293B] hover:text-[#F8FAFC]"
          >
            AMBA 3D
          </button>
          <button
            type="button"
            onClick={() => moveCamera(10.2, 0, 0)}
            className="min-h-[30px] rounded-lg px-2.5 py-1 text-[11px] font-semibold text-[#CBD5E1] transition hover:bg-[#1E293B] hover:text-[#F8FAFC]"
          >
            Cenital
          </button>
          <button
            type="button"
            onClick={() => setIsOrbiting((prev) => !prev)}
            className={`min-h-[30px] rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
              isOrbiting
                ? 'border-[#38BDF8]/60 bg-[#38BDF8]/18 text-[#38BDF8]'
                : 'border-transparent text-[#CBD5E1] hover:bg-[#1E293B] hover:text-[#F8FAFC]'
            }`}
          >
            {isOrbiting ? 'Pausar giro' : 'Rotar'}
          </button>
        </div>
      </div>

      {/* Viewport WebGL 3D */}
      <div className="relative flex-1">
        {webglError ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
            <p className="max-w-md text-sm text-[#94A3B8]">
              No se pudo iniciar el globo 3D ({webglError}).
            </p>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[#38BDF8]/50 bg-[#38BDF8]/15 px-4 py-2 text-sm font-semibold text-[#38BDF8]"
            >
              Volver al mapa 2D
            </button>
          </div>
        ) : (
          <div ref={mapContainerRef} className="h-full w-full touch-none" />
        )}
      </div>

      {/* Barra inferior de capas y telemetría */}
      <div className="pointer-events-none absolute right-14 bottom-10 left-3 z-20 flex flex-wrap items-end justify-between gap-2">
        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-xl border border-[#1E293B] bg-[#0B1120]/88 p-1.5 backdrop-blur-md">
          <button
            type="button"
            onClick={() =>
              setBasemap((prev) => (prev === 'satellite' ? 'osm' : 'satellite'))
            }
            className="min-h-[30px] rounded-lg border border-[#334155] bg-[#111827] px-2.5 py-1 text-[11px] font-semibold text-[#F8FAFC] transition hover:border-[#38BDF8]/50"
          >
            Base: {basemap === 'satellite' ? 'Satélite' : 'Mapa'}
          </button>
          {radarTileUrl && (
            <button
              type="button"
              onClick={() => setShowRadar((prev) => !prev)}
              className={`min-h-[30px] rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                showRadar
                  ? 'border-[#38BDF8]/60 bg-[#38BDF8]/15 text-[#38BDF8]'
                  : 'border-transparent text-[#94A3B8] hover:bg-[#1E293B]'
              }`}
            >
              Radar
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowClouds((prev) => !prev)}
            className={`min-h-[30px] rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
              showClouds
                ? 'border-[#CBD5E1]/60 bg-[#CBD5E1]/15 text-[#F8FAFC]'
                : 'border-transparent text-[#94A3B8] hover:bg-[#1E293B]'
            }`}
          >
            Nubes GOES-East
          </button>
          <button
            type="button"
            onClick={() => setShowOverlays((prev) => !prev)}
            className={`min-h-[30px] rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
              showOverlays
                ? 'border-[#10B981]/60 bg-[#10B981]/15 text-[#10B981]'
                : 'border-transparent text-[#94A3B8] hover:bg-[#1E293B]'
            }`}
          >
            Anillos · Cámaras
          </button>
        </div>

        <div className="pointer-events-none hidden rounded-xl border border-[#1E293B] bg-[#0B1120]/82 px-3 py-1.5 font-mono-tabular text-[11px] text-[#94A3B8] backdrop-blur-md md:block">
          {lat.toFixed(4)}, {lon.toFixed(4)} · Arrastrá para girar · Click derecho o Ctrl para inclinar
        </div>
      </div>
    </div>
  );
}

export default Globe3DView;
