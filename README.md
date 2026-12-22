# VigIA · Monitor del clima AMBA

Dashboard **open-source y transparente** de clima en vivo para el **AMBA** (`AMBA Oeste`, `Aeroparque (AEP)`, `Ezeiza (EZE)` y `CABA Norte`): consenso multimodelo, radar/satélite en tiempo real y búsqueda experimental de análogos históricos ERA5.

- **App en vivo:** https://vigia-dashboard-two.vercel.app
- **Health check:** https://vigia-dashboard-two.vercel.app/health
- **Repositorio público:** https://github.com/Mad-Max8063/vigia
- **Autor:** Max Devs Solutions (`https://maxdevssolutions.com/`)
- **¿Querés colaborar?** Mirá [en qué podés ayudar](#sumate-a-colaborar), [CONTRIBUTING.md](CONTRIBUTING.md) y los [issues abiertos](https://github.com/Mad-Max8063/vigia/issues).

> **Aviso de seguridad y transparencia:** VigIA complementa con modelos numéricos, satélite, radar y memoria histórica, pero **no reemplaza** al Servicio Meteorológico Nacional (https://www.smn.gob.ar/alertas) ni a Defensa Civil (**103** / **911**). Cuando el feed CAP del SMN no responde, VigIA **nunca muestra un falso "SIN ALERTAS"**: informa `SMN NO VERIFICADO` con acceso directo al sitio oficial.

---

## Qué hace VigIA

1. **Consenso multimodelo en vivo:** consulta simultáneamente **ECMWF**, **GFS** e **ICON** vía Open-Meteo (+ calidad del aire **PM2.5** y pronóstico horario real de las próximas **6 horas**, cruzando medianoche sin recortes). El índice mide el acuerdo actual en lluvia y ráfagas. No estima la probabilidad de acierto.
2. **Antecedentes de impacto (experimental).** Busca hasta 20 horas comparables con pgvector. Mantiene 16 dimensiones y anula las tres constantes en ERA5 (visibilidad, PM2.5 y CAPE). Usa horas regulares cada tres horas de ERA5 y registros LIVE_V2 anteriores al corte de siete días. Excluye el antiguo LIVE por su escala y ventana de presión incompatibles. El informe separa impactos observados, umbrales sintéticos y horas desconocidas. Si faltan análogos válidos, identifica las reglas meteorológicas actuales.
3. **Memoria viva automática (Vercel Cron):** todos los días a las **09:00 hs ART** (`0 12 * * *`), `/api/v1/cron/snapshot` guarda el estado real de las 4 zonas (`AMBA_OESTE`, `AEP`, `EZE`, `CABA_NORTE`) en Neon sin crear reportes de impacto.
4. **Mapa táctico real + Radar + Satélite:**
   - Mapa base oscuro **OpenStreetMap** (sin API keys ni marcas de agua).
   - **Radar en vivo (RainViewer):** frames reales de las últimas 2 horas.
   - **Nubes satelitales infrarrojas (NASA GIBS `GOES-East Band 13`):** cobertura nubosa real sobre Sudamérica y Argentina.
   - **Capa `Simulación` (exclusiva):** visualización sintética estilo **SINARAME ZH MAX [dBZ]** georreferenciada (acompaña pan y zoom), guiada por viento real, `cloud_cover` y `rain_mm`. Solo anima al apretar **Play** e incluye el aviso explícito *"Estimación visual · no oficial SMN"*.
   - **Botón `Vista 3D`:** globo 3D nativo con **MapLibre GL** (satélite Esri World Imagery, nubes GOES-East, radar RainViewer y anillos/cámaras del AMBA) sin salir de VigIA.
5. **Alertas SMN CAP y capas OSINT:** parser CAP 1.2 / RSS con ray-casting de polígonos (`backend/smn_cap.py`) y observaciones GLM y cámaras públicas (`backend/osint_feeds.py`).
6. **Hidro · Referencias regionales (INA Alerta A5):** nivel hidrométrico y lluvia horaria on-demand (`backend/hydro.py` + `Hydro.tsx`) para 3 estaciones del AMBA (`Río de la Plata · PNA`, `INA - Ezeiza`, `Arroyo Medrano · Tecnópolis`), con validación estricta de identidad/vigencia y tendencia en 1 h.
7. **Audio híbrido opt-in:** alertas sonoras desactivadas por defecto (`vigia-dashboard/src/sound.ts` + `tests/sound.mjs`) que solo suenan ante alertas CAP verificadas o actividad eléctrica confirmada.
8. **Feedback privado de beta y archivo histórico:** formulario en vivo (`POST /api/v1/feedback`) que guarda opinión + contexto de pronóstico en Neon con rate-limit por IP hasheada, más vista estática de archivo histórico (`/archivo-aep.html`).

---

## Arquitectura (100% Vercel + Neon · `$0/mes`)

```text
Navegador (React 19 + TypeScript + Vite 8 + Tailwind CSS v4 + Leaflet)
   │
   ├── GET /api/v1/dashboard?zone=...   ──► Vercel Python Function (FastAPI: api/index.py -> backend/server.py)
   ├── GET /api/v1/hydro                       ├── Open-Meteo (ECMWF, GFS, ICON + PM2.5 + 6h)
   ├── POST /api/v1/feedback                   ├── Neon Postgres + pgvector (96.842+ ERA5/LIVE snapshots)
   ├── GET /health                             ├── SMN CAP/RSS + fallback honesto
   ├── GET /api/v1/cron/snapshot (diario)      ├── INA Alerta A5 (hidrología) + Gemini Flash-Lite
   └── POST /api/v1/report-outcome (admin)     └── Cámaras del AMBA + NOAA GOES-19 GLM
   │
   ├── Tiles mapa oscuro: OpenStreetMap
   ├── Radar precipitación: RainViewer API
   └── Nubes infrarrojas: NASA GIBS (GOES-East Band 13)
```

*(Si el backend no está disponible, el frontend usa `vigia-dashboard/src/data/liveFallback.ts` para seguir mostrando datos reales en vivo directo desde Open-Meteo.)*

---

## Estructura del repositorio

```text
VigIA/
├── api/
│   └── index.py                  # Entrypoint FastAPI para Vercel Functions
├── backend/
│   ├── server.py                 # API FastAPI, caché TTL 90s, /health, /cron/snapshot, /report-outcome
│   ├── hydro.py                  # Piloto INA Alerta A5 (3 estaciones AMBA con validación estricta)
│   ├── lightning.py              # Lectura GOES-19 GLM (S3 NOAA + h5py, ventana 15 min)
│   ├── feedback.py               # Feedback privado beta con rate-limit HMAC y schema idempotente
│   ├── ai_analyst.py             # Análisis táctico con Gemini Flash-Lite + fallback a reglas locales
│   ├── metar_live.py             # Observación en superficie NOAA METAR (SADM/SADP/SABE/SAEZ)
│   ├── analog_engine.py          # Vectorización 16D + KNN exacto sobre Neon pgvector
│   ├── smn_cap.py                # Parser CAP 1.2 / RSS con ray-casting y fallback honesto
│   ├── osint_feeds.py            # Estado de cámaras y consulta a lightning.py
│   ├── backfill_era5.py          # Script histórico para poblar ERA5 (2021–2026)
│   ├── schema.sql                # Extensión vector, tablas weather_snapshots / event_outcomes, índice HNSW
│   └── vector_scaler.json        # Medias, desvíos y pesos por zona para Z-score
├── tests/                        # Unit tests Python (unittest) + tests/sound.mjs
├── vigia-dashboard/
│   ├── public/favicon.svg        # Favicon VigIA
│   ├── public/archivo-aep.html   # Archivo histórico estático de Aeroparque
│   └── src/
│       ├── App.tsx               # Header, sidebar IA/consenso, panel pronóstico 6h y variables críticas
│       ├── sound.ts              # Audio híbrido opt-in con compuertas de verificación
│       ├── components/TacticalMap.tsx  # Leaflet + RainViewer + NASA GIBS + Simulación + botón Vista 3D
│       ├── components/Globe3DView.tsx  # Globo 3D nativo MapLibre GL (lazy-loaded)
│       ├── components/Hydro.tsx        # Panel y marcadores INA Alerta A5
│       ├── components/Feedback.tsx     # Modal de feedback beta y contactos
│       ├── components/Controls.tsx     # Controles de audio y preferencias
│       ├── data/liveFallback.ts  # Fallback directo a Open-Meteo
│       ├── data/weatherSnapshot.ts     # Snapshot de respaldo local
│       └── types/weather.ts      # Tipos TypeScript
├── vercel.json                   # Build Vite + rewrites FastAPI + Cron diario
├── requirements.txt              # Dependencias ligeras de runtime (Vercel Python)
├── requirements-backfill.txt     # numpy / pandas para backfill ERA5
├── neon.ts                       # Configuración declarativa del proyecto Neon
├── .env.example                  # Plantilla de variables de entorno
├── Dockerfile / render.yaml      # Alternativa opcional de deploy Docker/Render
```

---

## Endpoints de la API

| Método | Ruta | Descripción |
| :--- | :--- | :--- |
| `GET` | `/health` | Estado de conexión a Neon, total de snapshots y zonas en caché. |
| `GET` | `/api/v1/dashboard?zone=AMBA%20Oeste` | Payload completo (caché TTL 90s; `s-maxage=90, stale-while-revalidate=30`). |
| `GET` | `/api/v1/hydro` | Referencias regionales INA Alerta A5 (nivel/lluvia 24 h) con frescura acotada. |
| `POST` | `/api/v1/feedback` | Guarda opinión de beta privada con contexto de pronóstico (bloqueado en previews). |
| `GET` | `/api/v1/cron/snapshot` | Guarda snapshot real de las 4 zonas en Neon (protegido si existe `CRON_SECRET`). |
| `POST` | `/api/v1/report-outcome` | Registra un impacto real en `event_outcomes` (exige header `X-Admin-Key` validado contra `REPORT_ADMIN_KEY`). |

El reporte requiere observed_at con zona horaria (por ejemplo, 2026-12-21T09:15:00-03:00). El servidor asigna la procedencia observed y busca una medición LIVE_V2 de la zona en los 30 minutos previos. Devuelve 404 si falta y 422 para hora futura, hora sin zona o zona desconocida. Con el cron diario, la cobertura queda limitada a esa ventana. Para cada actividad y medición prevalece el último reporte observado, incluso si registra ausencia de impacto. Las etiquetas antiguas sin procedencia verificable se tratan como desconocidas.

En suspension_predictions, source_type identifica observed_analogs, bootstrap_rules, insufficient_data o live_heuristic. probability_pct y lead_time_min son nulos hasta validar la calibración. severity sólo aplica a reglas en vivo. El cambio requiere actualizar frontend y backend juntos.

Para ejecutar las pruebas locales desde la raíz:

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
node tests/sound.mjs
cd vigia-dashboard; npm run lint; npm run build
```


---

## Rayos y cámaras del AMBA

- [NOAA GOES-19](https://registry.opendata.aws/noaa-goes/) ofrece archivos GLM-L2-LCFA de 20 segundos. VigIA toma 45 intervalos consecutivos y cuenta centroides de destellos ópticos con calidad 0 a 30 km del punto seleccionado. Incluye actividad dentro de las nubes. No identifica impactos en tierra. Se muestran hasta 250 puntos en el mapa 2D. Con huecos se identifican datos parciales y el total queda nulo. El backend descarta ventanas con más de cinco minutos de demora. Un cero indica que no hubo detecciones filtradas en una ventana completa.
- [Escuela Ombú](https://escuelaombu.com.ar/camara/) informa la transmisión de Acassuso. Para el [Obelisco](https://www.youtube.com/@ArgentinaNewsTV/live) se comprueba el reproductor público de Argentina News mediante oEmbed. Puede terminar o cambiar el video. El reproductor de YouTube sólo se carga al seleccionar la cámara. Las posiciones son aproximadas.
- No se requieren claves para estas capas. La descarga inicial de 45 archivos consume red y cómputo. Se reutilizan los puntos por intervalo en memoria mientras el proceso queda activo. Sin backend se indica falta de datos.

## Variables de entorno

- `DATABASE_URL` — Connection string de PostgreSQL con `pgvector` (ej. Neon Free).
- `GEMINI_API_KEY` — Opcional: habilita el diagnóstico táctico redactado por **Gemini Flash-Lite** (caché 15 min por zona; fallback automático a reglas locales).
- `GROQ_API_KEY` — Opcional: respaldo LLM vía Groq si Gemini no responde o llega a límite.
- `SMN_CAP_FEED_URL` — URL del feed CAP/RSS oficial de alertas SMN (opcional).
- `REPORT_ADMIN_KEY` — Habilita y protege `POST /api/v1/report-outcome`.
- `CRON_SECRET` — Protege `GET /api/v1/cron/snapshot` (Vercel Cron lo envía como `Bearer`).
- `CORS_ORIGINS` — Lista separada por comas de orígenes CORS permitidos.
- `VITE_API_BASE_URL` / `VITE_GODS_EYE_URL` — Overrides opcionales en el frontend.

---

## Correr en local

```powershell
# 1. Backend
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
Copy-Item .env.example .env   # completar DATABASE_URL
.\.venv\Scripts\python.exe -m uvicorn backend.server:app --host 127.0.0.1 --port 8000

# 2. Frontend
cd vigia-dashboard
npm install
npm run dev
```

*(Para cargar ERA5 desde cero en una base nueva: instalar `requirements-backfill.txt`, aplicar `backend/schema.sql` y ejecutar `backend/backfill_era5.py`.)*

---

## Sumate a colaborar

VigIA es **open-source (MIT)** y se sostiene en infraestructura gratuita (**Vercel Hobby + Neon Free · $0/mes**). No necesitás acceso a las cuentas de producción para contribuir: hacé un fork, probá en local y mandá tu Pull Request.

**En qué podés ayudar hoy:**
- **Alertas oficiales SMN CAP:** conectar un feed CAP 1.2 estable y verificable en `backend/smn_cap.py` (sin inventar `"SIN ALERTAS"` cuando falla).
- **Hidrología INA Alerta A5:** sumar nuevas estaciones/cuencas del AMBA en `backend/hydro.py` respetando la validación de metadatos y vigencia.
- **Nuevas ciudades de Argentina:** agregar zonas y aeropuertos METAR cuidando el límite de 0,5 GB de Neon Free.
- **Calibración, tests y accesibilidad:** sumar pruebas automatizadas, mejoras de teclado/mobile o análisis de eventos reales (`event_outcomes`).

- **Guía paso a paso:** [CONTRIBUTING.md](CONTRIBUTING.md)
- **Tareas abiertas:** [github.com/Mad-Max8063/vigia/issues](https://github.com/Mad-Max8063/vigia/issues)
- **Licencia:** distribuido bajo [licencia MIT](LICENSE). Podés usarlo, adaptarlo a tu ciudad o proyecto propio, y enviar mejoras.
- **Desarrollado por:** [Max Devs Solutions](https://maxdevssolutions.com/)
