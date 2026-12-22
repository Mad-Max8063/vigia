import asyncio
import hmac
import os
import time
from datetime import datetime, timezone, timedelta
from typing import Dict, Any, List
import httpx
import psycopg
from fastapi import FastAPI, Header, HTTPException, Query, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import AwareDatetime, BaseModel, Field
from pgvector import Vector

from backend.feedback import router as feedback_router
from backend.hydro import router as hydro_router
from backend.ai_analyst import generate_tactical_analysis
from backend.analog_engine import DATABASE_URL, build_live_vector, predict_suspensions_from_analogs
from pgvector.psycopg import register_vector
from backend.metar_live import get_metar_for_zone
from backend.osint_feeds import get_osint_layers
from backend.smn_cap import get_alert_for_coord

DASHBOARD_CACHE_TTL = 90  # 90 segundos por zona para balancear frescura y cuota Open-Meteo
_DASHBOARD_CACHE: Dict[str, tuple[float, Dict[str, Any]]] = {}

app = FastAPI(title="VigIA API", version="0.1.0")
app.include_router(feedback_router)
app.include_router(hydro_router)

_DEFAULT_ORIGINS = [
    "https://vigia-dashboard-two.vercel.app",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
]
_ENV_ORIGINS = os.getenv("CORS_ORIGINS", "").strip()
ALLOWED_ORIGINS = (
    [o.strip() for o in _ENV_ORIGINS.split(",") if o.strip()]
    if _ENV_ORIGINS
    else _DEFAULT_ORIGINS
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)

ZONES: Dict[str, Dict[str, Any]] = {
    "AMBA_OESTE": {"name": "AMBA Oeste", "coords": [-34.6534, -58.6197]},
    "AEP": {"name": "Aeroparque (AEP)", "coords": [-34.559, -58.416]},
    "EZE": {"name": "Ezeiza (EZE)", "coords": [-34.8222, -58.5358]},
    "CABA_NORTE": {"name": "CABA Norte", "coords": [-34.545, -58.46]},
}

AVAILABLE_ZONE_NAMES = [z["name"] for z in ZONES.values()]

# Mapeo inverso para aceptar tanto ID como nombre desde el selector
def resolve_zone(zone_input: str) -> tuple[str, Dict[str, Any]]:
    for key, val in ZONES.items():
        if zone_input.upper() == key or zone_input.lower() == val["name"].lower():
            return key, val
    raise HTTPException(422, "Zona desconocida.")


async def fetch_open_meteo_model(
    client: httpx.AsyncClient, lat: float, lon: float, model: str
) -> Dict[str, Any]:
    url = "https://api.open-meteo.com/v1/forecast"
    params = {
        "latitude": lat,
        "longitude": lon,
        "current": "temperature_2m,relative_humidity_2m,wind_speed_10m,precipitation,wind_gusts_10m,wind_direction_10m,surface_pressure,weather_code",
        "hourly": "precipitation,surface_pressure,cloud_cover,wind_gusts_10m,weather_code",
        "past_days": 3,
        "forecast_days": 2,
        "models": model,
        "timezone": "America/Argentina/Buenos_Aires",
    }
    resp = await client.get(url, params=params, timeout=12.0)
    resp.raise_for_status()
    return resp.json()


async def fetch_open_meteo_nowcast(
    client: httpx.AsyncClient, lat: float, lon: float
) -> Dict[str, Any]:
    """Consulta resolución 15-min (best_match) para detectar lluvia/tormentas convectivas inminentes."""
    url = "https://api.open-meteo.com/v1/forecast"
    params = {
        "latitude": lat,
        "longitude": lon,
        "current": "precipitation,rain,showers,weather_code,cloud_cover,wind_gusts_10m",
        "minutely_15": "precipitation,rain,weather_code",
        "forecast_minutely_15": 8,
        "timezone": "America/Argentina/Buenos_Aires",
    }
    try:
        resp = await client.get(url, params=params, timeout=10.0)
        resp.raise_for_status()
        return resp.json()
    except httpx.HTTPError:
        return {}


def wmo_code_label(code: int | None) -> str:
    if code is None:
        return "Sin datos"
    if code == 0:
        return "Despejado"
    if code in (1, 2):
        return "Parcial nublado"
    if code == 3:
        return "Nublado"
    if code in (45, 48):
        return "Niebla"
    if code in (51, 53, 55, 56, 57):
        return "Llovizna"
    if code in (61, 63, 66):
        return "Lluvia"
    if code in (65, 67):
        return "Lluvia fuerte"
    if code in (80, 81):
        return "Chaparrones"
    if code == 82:
        return "Chaparrones fuertes"
    if code == 95:
        return "Tormenta eléctrica"
    if code in (96, 99):
        return "Tormenta c/ granizo"
    return "Variable"


async def fetch_air_quality(
    client: httpx.AsyncClient, lat: float, lon: float
) -> Dict[str, Any]:
    url = "https://air-quality-api.open-meteo.com/v1/air-quality"
    params = {
        "latitude": lat,
        "longitude": lon,
        "current": "pm2_5",
        "timezone": "America/Argentina/Buenos_Aires",
    }
    resp = await client.get(url, params=params, timeout=12.0)
    resp.raise_for_status()
    return resp.json()


def deg_to_cardinal(deg: float) -> str:
    dirs = ["N", "NE", "E", "SE", "S", "SO", "O", "NO"]
    return dirs[int((deg + 22.5) // 45) % 8]


def pressure_window(times, pressures, now):
    """Open-Meteo returns local timestamps. Only accept four consecutive samples."""
    hour = now.replace(tzinfo=None, minute=0, second=0, microsecond=0)
    expected = [(hour - timedelta(hours=h)).isoformat(timespec="minutes") for h in range(3, -1, -1)]
    if expected[-1] not in times:
        return 0, [], None
    end = times.index(expected[-1]) + 1
    values = pressures[max(0, end - 4):end]
    if times[max(0, end - 4):end] != expected or len(values) != 4 or None in values:
        return end, [], None
    return end, values, round(values[-1] - values[0], 1)


class ReportOutcomeRequest(BaseModel):
    zone: str
    activity_type: str = Field(..., pattern="^(flight|football|train)$")
    severity: str = Field(..., pattern="^(none|delay|partial_suspension|full_suspension)$")
    observed_at: AwareDatetime
    lead_time_min: int | None = Field(default=None, ge=0, le=360)
    notes: str = Field(default="", max_length=280)


@app.post("/api/v1/report-outcome")
async def report_outcome(
    payload: ReportOutcomeRequest,
    x_admin_key: str | None = Header(default=None),
) -> Dict[str, Any]:
    if os.getenv("VERCEL_ENV") == "preview" or os.getenv("VIGIA_READ_ONLY") == "1":
        raise HTTPException(403, "Preview de solo lectura.")
    expected_key = os.getenv("REPORT_ADMIN_KEY", "").strip()
    if not expected_key:
        raise HTTPException(
            status_code=503,
            detail="REPORT_ADMIN_KEY no está configurada en el servidor.",
        )
    if not x_admin_key or not hmac.compare_digest(x_admin_key, expected_key):
        raise HTTPException(status_code=401, detail="No autorizado.")

    zone_id, info = resolve_zone(payload.zone)
    if payload.zone.lower() not in (zone_id.lower(), info["name"].lower()):
        raise HTTPException(422, "Zona desconocida.")
    if payload.observed_at > datetime.now(timezone.utc):
        raise HTTPException(422, "La observación no puede ser futura.")
    try:
        with psycopg.connect(DATABASE_URL, connect_timeout=5) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT id FROM weather_snapshots
                    WHERE zone_id = %s AND source = 'LIVE_V2'
                      AND observed_at BETWEEN %s - INTERVAL '30 minutes' AND %s
                    ORDER BY observed_at DESC, id DESC
                    LIMIT 1 FOR UPDATE;
                    """,
                    (zone_id, payload.observed_at, payload.observed_at),
                )
                row = cur.fetchone()
                if not row:
                    raise HTTPException(
                        status_code=404,
                        detail=f"Sin medición compatible en los 30 minutos previos en {zone_id}. Beta con una captura diaria.",
                    )
                snap_id = int(row[0])
                cur.execute(
                    """
                    INSERT INTO event_outcomes (
                        snapshot_id, activity_type, severity, lead_time_min, notes, confirmed_by
                    ) VALUES (%s, %s, %s, %s, %s, %s)
                    RETURNING id;
                    """,
                    (
                        snap_id,
                        payload.activity_type,
                        payload.severity,
                        payload.lead_time_min,
                        payload.notes.strip() or None,
                        "observed",
                    ),
                )
                event_id = int(cur.fetchone()[0])
            conn.commit()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail="Base de datos no disponible para registrar reporte.",
        )

    # Los reportes se incorporan como antecedentes después de siete días.
    _DASHBOARD_CACHE.pop(zone_id, None)
    return {
        "status": "ok",
        "event_id": event_id,
        "snapshot_id": snap_id,
        "zone_id": zone_id,
        "activity_type": payload.activity_type,
        "severity": payload.severity,
    }


@app.get("/api/v1/cron/snapshot")
async def cron_save_live_snapshots(
    response: Response,
    authorization: str | None = Header(default=None),
) -> Dict[str, Any]:
    """Guarda un snapshot real en vivo de las 4 zonas en Neon (pgvector).

    Pensado para ejecutarse vía Vercel Cron (y protegido si CRON_SECRET está definido).
    """
    if os.getenv("VERCEL_ENV") == "preview" or os.getenv("VIGIA_READ_ONLY") == "1":
        raise HTTPException(403, "Preview de solo lectura.")
    cron_secret = os.getenv("CRON_SECRET", "").strip()
    if not cron_secret:
        raise HTTPException(503, "Cron sin configurar.")
    if cron_secret:
        expected = f"Bearer {cron_secret}"
        if not authorization or not hmac.compare_digest(authorization, expected):
            raise HTTPException(status_code=401, detail="No autorizado.")

    art_now = datetime.now(timezone(timedelta(hours=-3)))
    saved_zones: List[str] = []

    async def fetch_zone(client, zone_info):
        lat, lon = zone_info["coords"]
        return await asyncio.gather(
            fetch_open_meteo_model(client, lat, lon, "ecmwf_ifs025"),
            fetch_air_quality(client, lat, lon),
        )

    async with httpx.AsyncClient() as client:
        readings = await asyncio.gather(
            *(fetch_zone(client, zone) for zone in ZONES.values()), return_exceptions=True
        )

    def persist(zone_id, ecmwf, air):
        cur_ec = ecmwf.get("current", {})
        ec_hourly = ecmwf.get("hourly", {})
        hourly_times = ec_hourly.get("time", [])
        hourly_precip = ec_hourly.get("precipitation", [])
        pressures = ec_hourly.get("surface_pressure", [])

        past_end, _, pressure_delta = pressure_window(hourly_times, pressures, art_now)
        if pressure_delta is None:
            return False
        rain_24h = sum(p for p in hourly_precip[max(0, past_end - 24):past_end] if p is not None)
        rain_72h = sum(p for p in hourly_precip[max(0, past_end - 72):past_end] if p is not None)

        temp_c = float(cur_ec["temperature_2m"])
        humidity_pct = float(cur_ec["relative_humidity_2m"])
        pressure_hpa = float(cur_ec["surface_pressure"])
        wind_speed = float(cur_ec["wind_speed_10m"])
        wind_gust = float(cur_ec["wind_gusts_10m"])
        wind_dir = float(cur_ec["wind_direction_10m"])
        rain_1h = float(cur_ec["precipitation"])
        pm25 = round(float(air.get("current", {}).get("pm2_5", 12.0)), 1)
        vis_m = None

        vec = build_live_vector(
            zone_id=zone_id,
            temp_c=temp_c,
            humidity_pct=humidity_pct,
            pressure_hpa=pressure_hpa,
            pressure_delta_3h=pressure_delta,
            wind_speed_kmh=wind_speed,
            wind_gust_kmh=wind_gust,
            wind_dir_deg=wind_dir,
            rain_1h_mm=rain_1h,
            rain_24h_mm=float(rain_24h),
            rain_72h_mm=float(rain_72h),
            cape_jkg=0.0,
            pm25=pm25,
            visibility_m=vis_m,
            observed_at=art_now,
        )
        if vec is None:
            return False

        with psycopg.connect(DATABASE_URL, connect_timeout=5) as conn:
            register_vector(conn)
            with conn.cursor() as cur:
                # Serialize retries for the same zone without a schema migration.
                cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", ("vigia:" + zone_id,))
                hour = art_now.replace(minute=0, second=0, microsecond=0)
                cur.execute("""SELECT 1 FROM weather_snapshots WHERE zone_id = %s
                    AND source = 'LIVE_V2' AND observed_at >= %s AND observed_at < %s LIMIT 1""",
                    (zone_id, hour, hour + timedelta(hours=1)))
                if cur.fetchone():
                    return True
                cur.execute(
                    """
                    INSERT INTO weather_snapshots (
                        zone_id, observed_at, source, temp_c, humidity_pct,
                        pressure_hpa, pressure_delta_3h, wind_speed_kmh, wind_gust_kmh,
                        wind_dir_deg, rain_1h_mm, rain_24h_mm, rain_72h_mm,
                        lightning_count_30km, cape_jkg, pm25, pm10, visibility_m,
                        day_of_year, state_vector
                    ) VALUES (
                        %s, %s, 'LIVE_V2', %s, %s,
                        %s, %s, %s, %s,
                        %s, %s, %s, %s,
                        0, 0.0, %s, NULL, %s,
                        %s, %s
                    )
                    """,
                    (
                        zone_id,
                        art_now,
                        temp_c,
                        humidity_pct,
                        pressure_hpa,
                        pressure_delta,
                        wind_speed,
                        wind_gust,
                        int(round(wind_dir)),
                        rain_1h,
                        float(rain_24h),
                        float(rain_72h),
                        pm25,
                        vis_m,
                        art_now.timetuple().tm_yday,
                        Vector(vec),
                    ),
                )
        return True

    for zone_id, reading in zip(ZONES, readings):
        if isinstance(reading, BaseException):
            continue
        try:
            if await asyncio.to_thread(persist, zone_id, *reading):
                saved_zones.append(zone_id)
        except (KeyError, ValueError, TypeError, psycopg.Error):
            continue
    complete = len(saved_zones) == len(ZONES)
    if not complete:
        response.status_code = 503
    return {
        "status": "ok" if complete else "partial" if saved_zones else "error",
        "missing_zones": sorted(set(ZONES) - set(saved_zones)),
        "saved_zones": saved_zones,
        "auto_events": 0,
        "observed_at": art_now.isoformat(),
    }


@app.get("/health")
async def health_check(response: Response) -> Dict[str, Any]:
    response.headers["Cache-Control"] = "public, max-age=0, s-maxage=60, stale-while-revalidate=30, must-revalidate"
    db_ok = False
    snapshots_count = 0
    try:
        with psycopg.connect(DATABASE_URL, connect_timeout=5) as conn:
            conn.read_only = True
            with conn.cursor() as cur:
                cur.execute("SELECT COUNT(*) FROM weather_snapshots;")
                snapshots_count = int(cur.fetchone()[0])
                db_ok = True
    except Exception:
        db_ok = False

    return {
        "status": "ok" if db_ok else "degraded",
        "database": "connected" if db_ok else "unavailable",
        "era5_snapshots": snapshots_count,
        "cached_zones": list(_DASHBOARD_CACHE.keys()),
    }


@app.get("/api/v1/dashboard")
async def get_dashboard(
    response: Response,
    zone: str = Query("AMBA Oeste"),
    refresh: bool = Query(False),
) -> Dict[str, Any]:
    # En producción el botón también respeta la cuota compartida por zona.
    if os.getenv("VERCEL_ENV") == "production":
        refresh = False
    response.headers["Cache-Control"] = (
        "no-store, no-cache, must-revalidate"
        if refresh
        else "public, max-age=0, s-maxage=90, stale-while-revalidate=30, must-revalidate"
    )
    zone_id, zone_info = resolve_zone(zone)
    now_mono = time.monotonic()

    if not refresh and zone_id in _DASHBOARD_CACHE:
        cached_at, cached_payload = _DASHBOARD_CACHE[zone_id]
        if (now_mono - cached_at) < DASHBOARD_CACHE_TTL:
            return cached_payload

    lat, lon = zone_info["coords"]

    client = httpx.AsyncClient()
    async with client:
        try:
            ecmwf, gfs, icon, air, nowcast, metar, osint_layers = await asyncio.gather(
                fetch_open_meteo_model(client, lat, lon, "ecmwf_ifs025"),
                fetch_open_meteo_model(client, lat, lon, "gfs_seamless"),
                fetch_open_meteo_model(client, lat, lon, "icon_seamless"),
                fetch_air_quality(client, lat, lon),
                fetch_open_meteo_nowcast(client, lat, lon),
                get_metar_for_zone(client, zone_id, force_refresh=refresh),
                get_osint_layers(client, lat, lon),
            )
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail="Open-Meteo no disponible.")

        models_raw = [("ECMWF", ecmwf), ("GFS", gfs), ("ICON", icon)]
        models_out: List[Dict[str, Any]] = []
        rains, gusts = [], []

        for name, payload in models_raw:
            cur = payload.get("current", {})
            if cur.get("precipitation") is None or cur.get("wind_gusts_10m") is None:
                raise HTTPException(502, f"Faltan datos actuales de {name}.")
            rain = round(float(cur["precipitation"]), 1)
            gust = round(float(cur.get("wind_gusts_10m", 0.0)), 0)
            rains.append(rain)
            gusts.append(gust)
            models_out.append({
                "name": name,
                "rain_mmh": rain,
                "gusts_kmh": int(gust),
                "agreement": "high",  # Se recalcula abajo
            })

        # Consenso simple basado en dispersión de lluvia y ráfagas
        rain_spread = max(rains) - min(rains)
        gust_spread = max(gusts) - min(gusts)
        confidence = max(40, min(98, int(100 - (rain_spread * 3 + gust_spread * 0.8))))

        for m in models_out:
            rain_diff = abs(m["rain_mmh"] - sum(rains) / len(rains))
            gust_diff = abs(m["gusts_kmh"] - sum(gusts) / len(gusts))
            m["agreement"] = (
                "high" if rain_diff < 3 and gust_diff < 10
                else "medium" if rain_diff < 8 and gust_diff < 20 else "low"
            )

        # Variables críticas desde ECMWF (referencia principal)
        ec_hourly = ecmwf.get("hourly", {})
        pressures = ec_hourly.get("surface_pressure", [])
        hourly_precip = ec_hourly.get("precipitation", [])
        hourly_times = ec_hourly.get("time", [])
        hourly_clouds = ec_hourly.get("cloud_cover", [])
        hourly_gusts = ec_hourly.get("wind_gusts_10m", [])
        hourly_codes = ec_hourly.get("weather_code", [])

        art_now = datetime.now(timezone(timedelta(hours=-3)))
        past_end, recent_pressures, pressure_delta = pressure_window(hourly_times, pressures, art_now)
        if not past_end:
            raise HTTPException(502, "Falta la hora actual en el pronóstico.")
        now_idx = past_end - 1
        precip_24h = sum(p for p in hourly_precip[max(0, past_end - 24):past_end] if p is not None)
        precip_72h = sum(p for p in hourly_precip[max(0, past_end - 72):past_end] if p is not None)

        forecast_next_6h: List[Dict[str, Any]] = []
        if hourly_times:
            for step in range(6):
                idx = now_idx + step
                if idx >= len(hourly_times):
                    break
                raw_t = hourly_times[idx]
                label = "Ahora" if step == 0 else raw_t[-5:]
                w_code = int(hourly_codes[idx]) if idx < len(hourly_codes) and hourly_codes[idx] is not None else None
                forecast_next_6h.append({
                    "time": raw_t,
                    "label": label,
                    "cloud_cover_pct": int(round(float(hourly_clouds[idx] or 0))) if idx < len(hourly_clouds) else 0,
                    "rain_mm": round(float(hourly_precip[idx] or 0.0), 1) if idx < len(hourly_precip) else 0.0,
                    "gusts_kmh": int(round(float(hourly_gusts[idx] or 0))) if idx < len(hourly_gusts) else 0,
                    "pressure_hpa": round(float(pressures[idx] or 1012.0), 1) if idx < len(pressures) else 1012.0,
                    "weather_code": w_code,
                    "weather_label": wmo_code_label(w_code),
                })

        # Procesar nowcast 15-min (best_match) para detectar lloviznas y tormentas convectivas en las próximas 2h
        nc_cur = nowcast.get("current", {}) if isinstance(nowcast, dict) else {}
        nc_15 = nowcast.get("minutely_15", {}) if isinstance(nowcast, dict) else {}
        nc_times = nc_15.get("time", []) or []
        nc_precips = nc_15.get("precipitation", []) or []
        nc_codes = nc_15.get("weather_code", []) or []

        cur_wmo_raw = nc_cur.get("weather_code", ecmwf.get("current", {}).get("weather_code"))
        cur_wmo_code = int(cur_wmo_raw) if cur_wmo_raw is not None else None
        cur_wmo_label = wmo_code_label(cur_wmo_code)
        nc_rain_2h = round(sum(float(p) for p in nc_precips if p is not None), 1)
        nc_valid_codes = [int(c) for c in nc_codes if c is not None]
        nc_max_code = max(nc_valid_codes) if nc_valid_codes else cur_wmo_code
        nc_has_storm = any(c >= 95 for c in nc_valid_codes) or (cur_wmo_code is not None and cur_wmo_code >= 95)
        nc_has_rain = (
            any(c >= 51 for c in nc_valid_codes)
            or (cur_wmo_code is not None and cur_wmo_code >= 51)
            or nc_rain_2h >= 0.2
        )
        nc_first_rain_time = None
        for t_val, p_val, c_val in zip(nc_times, nc_precips, nc_codes):
            if (c_val is not None and int(c_val) >= 51) or (p_val is not None and float(p_val) >= 0.1):
                nc_first_rain_time = str(t_val)[-5:]
                break

        cur_ec = ecmwf.get("current", {})
        metar_gust = metar.get("gusts_kmh") if metar else None
        gust_val = int(round(max(gusts + ([metar_gust] if metar_gust else []))))
        gust_dir = deg_to_cardinal(float(cur_ec.get("wind_direction_10m", 225)))

        pm25 = round(float(air.get("current", {}).get("pm2_5", 12.0)), 1)
        vis_km = metar.get("visibility_km") if metar else None
        air_status = "PM2.5 elevado" if pm25 > 35 else "PM2.5 moderado" if pm25 > 20 else "PM2.5 bajo"

        metar_raining = bool(metar and metar.get("is_raining"))
        metar_storm = bool(metar and metar.get("has_thunderstorm"))
        live_precip_active = metar_raining or (cur_wmo_code is not None and cur_wmo_code >= 51) or max(rains) > 0.2
        live_storm_active = metar_storm or nc_has_storm

        # Predicción por análogos históricos ERA5 en pgvector (antes de Gemini para cruzarla en el análisis)
        suspension_predictions: List[Dict[str, Any]] = []
        live_vec = build_live_vector(
            zone_id=zone_id,
            temp_c=float(cur_ec.get("temperature_2m", 20.0)),
            humidity_pct=float(cur_ec.get("relative_humidity_2m", 60.0)),
            pressure_hpa=float(cur_ec.get("surface_pressure", recent_pressures[-1] if recent_pressures else 1012.0)),
            pressure_delta_3h=pressure_delta,
            wind_speed_kmh=float(cur_ec.get("wind_speed_10m", 10.0)),
            wind_gust_kmh=float(gust_val),
            wind_dir_deg=float(cur_ec.get("wind_direction_10m", 225.0)),
            rain_1h_mm=float(cur_ec.get("precipitation", 0.0)),
            rain_24h_mm=float(precip_24h),
            rain_72h_mm=float(precip_72h),
            cape_jkg=0.0,
            pm25=pm25,
            visibility_m=vis_km * 1000.0 if vis_km is not None else None,
            observed_at=art_now,
        )
        if live_vec is not None:
            try:
                suspension_predictions = await asyncio.to_thread(predict_suspensions_from_analogs, zone_id, live_vec)
            except Exception as exc:
                print(f"[analog_engine] Usando reglas meteorológicas ({type(exc).__name__})")

        if not suspension_predictions:
            suspension_predictions = [
                {
                    "id": "flights_aep",
                    "activity": "Vuelos en la zona",
                    "severity": "red" if gust_val > 75 else "orange" if gust_val > 55 else "yellow" if gust_val > 35 else "green",
                    "source_type": "live_heuristic",
                    "probability_pct": None,
                    "label": "Ráfagas",
                    "lead_time_min": None,
                    "evidence": f"Ráfagas de hasta {gust_val} km/h",
                },
                {
                    "id": "outdoor_events",
                    "activity": "Eventos / Fútbol al aire libre",
                    "severity": "red" if max(rains) > 20 else "orange" if max(rains) > 8 else "green",
                    "source_type": "live_heuristic",
                    "probability_pct": None,
                    "label": "Lluvia actual",
                    "lead_time_min": None,
                    "evidence": f"Lluvia máxima entre modelos de {max(rains)} mm/h",
                },
                {
                    "id": "transport_flood",
                    "activity": "Transporte / Anegamientos",
                    "severity": "orange" if precip_72h > 80 else "yellow" if precip_72h > 40 else "green",
                    "source_type": "live_heuristic",
                    "probability_pct": None,
                    "label": "Acumulado",
                    "lead_time_min": None,
                    "evidence": f"Lluvia acumulada 72h: {round(precip_72h, 1)} mm",
                },
            ]

        fallback_alert_level = (
            "yellow"
            if gust_val > 50 or max(rains) > 10 or live_storm_active
            else "green"
        )
        fallback_alert_summary = (
            "Actividad convectiva o ráfagas detectadas en estaciones/nowcast 15 min."
            if fallback_alert_level == "yellow"
            else "Sin alertas oficiales activas para la zona seleccionada."
        )
        ai_context = {
            "zone": zone_info["name"],
            "observed_at": art_now.strftime("%Y-%m-%d %H:%M ART"),
            "metar": (
                {
                    "station": metar.get("station_name"),
                    "wx": metar.get("wx_label"),
                    "temp_c": metar.get("temp_c"),
                    "pressure_hpa": metar.get("pressure_hpa"),
                    "wind_kmh": metar.get("wind_kmh"),
                    "gusts_kmh": metar.get("gusts_kmh"),
                    "visibility_km": metar.get("visibility_km"),
                }
                if metar
                else None
            ),
            "nowcast_15m": {
                "current": cur_wmo_label,
                "peak_2h": wmo_code_label(nc_max_code),
                "rain_2h_mm": nc_rain_2h,
                "first_rain_time": nc_first_rain_time,
                "has_storm": nc_has_storm,
            },
            "models": models_out,
            "consensus_pct": confidence,
            "pressure_delta_3h_hpa": pressure_delta,
            "rain_accum_72h_mm": round(precip_72h, 1),
            "gusts_kmh": gust_val,
            "wind_dir": gust_dir,
            "air_quality": {
                "pm25_ugm3": pm25,
                "visibility_km": vis_km,
                "status": air_status,
            },
            "impact_evidence": [
                {
                    "activity": p["activity"],
                    "source_type": p["source_type"],
                    "severity": p["severity"],
                    "evidence": p["evidence"],
                }
                for p in suspension_predictions
            ],
            "next_6h": [
                {
                    "label": p["label"],
                    "wx": p.get("weather_label"),
                    "rain_mm": p["rain_mm"],
                    "cloud_pct": p["cloud_cover_pct"],
                    "gusts_kmh": p["gusts_kmh"],
                }
                for p in forecast_next_6h
            ],
        }
        smn_cap_alert, ai_analysis = await asyncio.gather(
            get_alert_for_coord(
                client,
                lat,
                lon,
                fallback_level=fallback_alert_level,
                fallback_summary=fallback_alert_summary,
            ),
            generate_tactical_analysis(
                client,
                zone_id,
                ai_context,
                force_refresh=refresh,
            ),
        )

    payload: Dict[str, Any] = {
        "zone": {
            "id": zone_id,
            "name": zone_info["name"],
            "available_zones": AVAILABLE_ZONE_NAMES,
            "center": [lat, lon],
            "last_updated_relative": "en vivo",
            "observed_at": art_now.isoformat(),
        },
        "smn_cap_alert": smn_cap_alert,
        "map_layers": {
            "radar_live": {
                "active": True,
            },
            "lightning": osint_layers["lightning"],
            "air_quality_smoke": {"active": False, "pm25": pm25, "status": air_status},
            "public_cameras": {
                "active": True,
                "pins": osint_layers["cameras"],
                "checked_at": osint_layers["checked_at"],
            },
        },
        "suspension_predictions": suspension_predictions,
        "multi_model_consensus": {
            "confidence_pct": confidence,
            "summary": "Alta coincidencia" if confidence >= 75 else "Diferencias entre modelos",
            "models": models_out,
        },
        "critical_variables": {
            "pressure_delta_3h": {
                "value": pressure_delta,
                "unit": "hPa",
                "trend": "unknown" if pressure_delta is None else "down" if pressure_delta < -0.5 else "up" if pressure_delta > 0.5 else "steady",
                "series": recent_pressures,
            },
            "rain_accum_72h": {
                "value": round(precip_72h, 1),
                "unit": "mm",
                "status": "Saturación alta" if precip_72h > 80 else "Saturación media" if precip_72h > 35 else "Suelo normal",
            },
            "estimated_gusts": {"value": gust_val, "unit": "km/h", "direction": gust_dir},
            "air_quality_visibility": {
                "pm25": pm25,
                "pm25_unit": "µg/m³",
                "visibility_km": vis_km,
                "status": air_status,
            },
        },
        "forecast_next_6h": forecast_next_6h,
        "ai_analysis": ai_analysis,
        "live_observation": {
            "metar": metar,
            "current_wmo_code": cur_wmo_code,
            "current_wmo_label": cur_wmo_label,
            "nowcast_rain_2h_mm": nc_rain_2h,
            "nowcast_has_storm": nc_has_storm,
            "nowcast_has_rain": nc_has_rain,
            "nowcast_peak_label": wmo_code_label(nc_max_code),
            "nowcast_first_rain_time": nc_first_rain_time,
        },
    }
    _DASHBOARD_CACHE[zone_id] = (time.monotonic(), payload)
    return payload
