# VigIA · Inteligencia Meteorológica

Plataforma abierta de monitoreo meteorológico hiperlocal y predicción de impacto/suspensiones para Argentina (AMBA).

- **Demo web:** https://vigia-dashboard-two.vercel.app
- **Autor:** Max Devs Solutions (`https://maxdevssolutions.com/`)

## Stack y fuentes de datos

- **Frontend (`vigia-dashboard/`):** React 19, TypeScript, Vite 8, Tailwind CSS v4, Leaflet + OpenStreetMap (filtro táctico oscuro) y radar en vivo de **RainViewer** con línea de tiempo de las últimas 2 horas.
- **Backend (`backend/`):** FastAPI + `httpx` + `psycopg` + `pgvector`.
  - **Modelos numéricos en vivo:** Open-Meteo (`ECMWF`, `GFS`, `ICON`) + calidad del aire (`PM2.5`).
  - **Motor de análogos históricos (`backend/analog_engine.py`):** búsqueda KNN (`k=20`, HNSW + ponderación RBF) sobre snapshots históricos de **ERA5** almacenados en PostgreSQL con `pgvector`.
  - **Alertas oficiales (`backend/smn_cap.py`):** parser CAP 1.2 / RSS con validación de polígonos por ray-casting, caché de 5 min y fallback limpio.
  - **Capas OSINT (`backend/osint_feeds.py`):** rayos y cámaras públicas configurables vía entorno.

## Cómo levantarlo en local

### 1. Base de datos (PostgreSQL + `pgvector`)
```powershell
docker run -d --name vigia-pg -e POSTGRES_PASSWORD=vigia -e POSTGRES_DB=vigia -p 5432:5432 pgvector/pgvector:pg16
Get-Content backend/schema.sql -Raw | docker exec -i vigia-pg psql -U postgres -d vigia -v ON_ERROR_STOP=1
```

### 2. Backend FastAPI
```powershell
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
Copy-Item -Path .env.example -Destination .env # o definir DATABASE_URL
.\.venv\Scripts\python.exe backend/backfill_era5.py   # carga inicial ERA5 (~96k snapshots)
.\.venv\Scripts\python.exe -m uvicorn backend.server:app --host 127.0.0.1 --port 8000
```

Endpoints útiles:
- `GET /health` — estado de conexión a DB, cantidad de snapshots ERA5 y zonas cacheadas.
- `GET /api/v1/dashboard?zone=AMBA%20Oeste` — payload completo (caché TTL 2 min; soporta `?refresh=true`).

### 3. Frontend
```bash
cd vigia-dashboard
npm install
npm run dev
```

## Variables de entorno opcionales

- **Backend (`.env` en raíz):**
  - `DATABASE_URL` — connection string de PostgreSQL con `pgvector`.
  - `SMN_CAP_FEED_URL` — feed CAP/RSS oficial de alertas meteorológicas.
  - `OSINT_CAMERAS_URL` / `OSINT_LIGHTNING_URL` — endpoints externos opcionales.
- **Frontend (`vigia-dashboard`):**
  - `VITE_API_BASE_URL` — URL pública del backend FastAPI (`/api/v1/dashboard`).
  - `VITE_GODS_EYE_URL` — URL base para la vista 3D (por defecto `https://godseyeview.ai`).
