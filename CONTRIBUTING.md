# Cómo contribuir a VigIA

¡Gracias por sumarte! **VigIA** está bajo [licencia MIT](LICENSE): podés hacer fork para tu propio proyecto o enviar Pull Requests para mejorar la plataforma principal.

## Flujo de colaboración (Fork + Pull Request)

No se necesita acceso a las cuentas de Vercel ni de Neon de producción:

1. Hacé **fork** de [`Mad-Max8063/vigia`](https://github.com/Mad-Max8063/vigia) en tu cuenta de GitHub.
2. Creá una rama descriptiva (`git checkout -b feat/nueva-zona`).
3. Probá tus cambios en local (ver abajo).
4. Abrí un **Pull Request** explicando qué cambia y cómo lo verificaste.

## Entorno local

### 1. Base de datos local (PostgreSQL + `pgvector`)
```powershell
docker run -d --name vigia-pg -e POSTGRES_PASSWORD=vigia -e POSTGRES_DB=vigia -p 5432:5432 pgvector/pgvector:pg16
Get-Content backend/schema.sql -Raw | docker exec -i vigia-pg psql -U postgres -d vigia -v ON_ERROR_STOP=1
```

### 2. Backend FastAPI
```powershell
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
Copy-Item .env.example .env
.\.venv\Scripts\python.exe -m uvicorn backend.server:app --host 127.0.0.1 --port 8000
```

### 3. Frontend
```bash
cd vigia-dashboard
npm install
npm run dev
```

*(Para poblar históricos ERA5 en tu DB local, instalá `requirements-backfill.txt` y corré `backend/backfill_era5.py`.)*

## Reglas para mantener VigIA sostenible ($0/mes)

- **Nunca commitees secretos:** `.env`, `.env.local`, claves ni connection strings.
- **Dependencias livianas en runtime:** mantené `requirements.txt` mínimo (hoy incluye `h5py` solo para leer GOES-19 GLM; evitá `pandas`/ML pesados, que van en `requirements-backfill.txt`) para que Vercel Functions siga compilando y arrancando rápido.
- **Cuidar el almacenamiento de Neon Free (0,5 GB):** si proponés sumar nuevas zonas con backfill ERA5 masivo, documentá el peso estimado o limitá el rango (por ejemplo, 1–2 años o solo eventos relevantes).
- **Respetar los headers de caché CDN:** `/api/v1/dashboard` usa `Cache-Control: public, max-age=0, s-maxage=90, stale-while-revalidate=30, must-revalidate` para que Vercel absorba picos de tráfico sin saturar Open-Meteo ni Neon.
- **Transparencia ante alertas:** nunca mostrar un falso `"SIN ALERTAS"` cuando el feed oficial del SMN no responde.

## Verificar antes de abrir el PR

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
node tests/sound.mjs
cd vigia-dashboard; npm run lint; npm run build
```

## Ideas para primeros PRs

- Agregar nuevas ciudades/estaciones de Argentina.
- Conectar feeds públicos y verificados de rayos o cámaras (`backend/osint_feeds.py`).
- Mejorar la calibración del motor de análogos (`backend/analog_engine.py`) con eventos históricos reales.
- Pulir accesibilidad, vistas mobile o tests automatizados.
