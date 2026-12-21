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
from pydantic import BaseModel, Field

from backend.ai_analyst import generate_tactical_analysis
from backend.analog_engine import DATABASE_URL, build_live_vector, predict_suspensions_from_analogs
from pgvector.psycopg import register_vector
from backend.metar_live import get_metar_for_zone
from backend.osint_feeds import get_osint_layers
from backend.smn_cap import get_alert_for_coord

DASHBOARD_CACHE_TTL = 90  # 90 segundos por zona para balancear frescura y cuota Open-Meteo
_DASHBOARD_CACHE: Dict[str, tuple[float, Dict[str, Any]]] = {}

app = FastAPI(title="VigIA API", version="0.1.0")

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
    return "AMBA_OESTE", ZONES["AMBA_OESTE"]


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


class ReportOutcomeRequest(BaseModel):
    zone: str = Field(..., description="Zona (ej. AMBA Oeste, AEP, EZE, CABA Norte)")
    activity_type: str = Field(..., pattern="^(flight|football|train)$")
    severity: str = Field(..., pattern="^(none|delay|partial_suspension|full_suspension)$")
    lead_time_min: int = Field(default=30, ge=0, le=360)
    notes: str = Field(default="", max_length=280)
    confirmed_by: str = Field(default="community_report", max_length=64)


@app.post("/api/v1/report-outcome")
async def report_outcome(
    payload: ReportOutcomeRequest,
    x_admin_key: str | None = Header(default=None),
) -> Dict[str, Any]:
    expected_key = os.getenv("REPORT_ADMIN_KEY", "").strip()
    if not expected_key:
        raise HTTPException(
            status_code=503,
            detail="REPORT_ADMIN_KEY no está configurada en el servidor.",
        )
    if not x_admin_key or not hmac.compare_digest(x_admin_key, expected_key):
        raise HTTPException(status_code=401, detail="No autorizado.")

    zone_id, _ = resolve_zone(payload.zone)
    try:
        with psycopg.connect(DATABASE_URL, connect_timeout=5) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT id FROM weather_snapshots
                    WHERE zone_id = %s
                    ORDER BY observed_at DESC
                    LIMIT 1;
                    """,
                    (zone_id,),
                )
                row = cur.fetchone()
                if not row:
                    raise HTTPException(
                        status_code=404,
                        detail=f"No hay snapshots registrados para la zona {zone_id}.",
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
                        payload.confirmed_by.strip() or "community_report",
                    ),
                )
                event_id = int(cur.fetchone()[0])
            conn.commit()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Base de datos no disponible para registrar reporte: {exc}",
        )

    # Invalidar caché de la zona para reflejar el nuevo evento en próximas consultas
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
    authorization: str | None = Header(default=None),
) -> Dict[str, Any]:
    """Guarda un snapshot real en vivo de las 4 zonas en Neon (pgvector).

    Pensado para ejecutarse vía Vercel Cron (y protegido si CRON_SECRET está definido).
    """
    cron_secret = os.getenv("CRON_SECRET", "").strip()
    if cron_secret:
        expected = f"Bearer {cron_secret}"
        if not authorization or not hmac.compare_digest(authorization, expected):
            raise HTTPException(status_code=401, detail="No autorizado.")

    art_now = datetime.now(timezone(timedelta(hours=-3)))
    saved_zones: List[str] = []
    auto_events = 0

    async with httpx.AsyncClient() as client:
        with psycopg.connect(DATABASE_URL, connect_timeout=8) as conn:
            register_vector(conn)
            with conn.cursor() as cur:
                for zone_id, zone_info in ZONES.items():
                    lat, lon = zone_info["coords"]
                    ecmwf, air = await asyncio.gather(
                        fetch_open_meteo_model(client, lat, lon, "ecmwf_ifs025"),
                        fetch_air_quality(client, lat, lon),
                    )
                    cur_ec = ecmwf.get("current", {})
                    ec_hourly = ecmwf.get("hourly", {})
                    hourly_times = ec_hourly.get("time", [])
                    hourly_precip = ec_hourly.get("precipitation", [])
                    pressures = ec_hourly.get("surface_pressure", [])

                    now_naive = art_now.replace(tzinfo=None)
                    now_idx = len(hourly_times) - 1 if hourly_times else 0
                    for i, t_str in enumerate(hourly_times):
                        try:
                            if datetime.fromisoformat(t_str) >= now_naive:
                                now_idx = i
                                break
                        except ValueError:
                            continue

                    past_end = max(1, now_idx + 1) if hourly_times else len(hourly_precip)
                    rain_24h = sum(p for p in hourly_precip[max(0, past_end - 24):past_end] if p is not None)
                    rain_72h = sum(p for p in hourly_precip[max(0, past_end - 72):past_end] if p is not None)
                    recent_p = [float(p) for p in pressures[max(0, past_end - 5):past_end] if p is not None]
                    pressure_delta = round(recent_p[-1] - recent_p[0], 1) if len(recent_p) >= 2 else 0.0

                    temp_c = float(cur_ec.get("temperature_2m", 20.0))
                    humidity_pct = float(cur_ec.get("relative_humidity_2m", 60.0))
                    pressure_hpa = float(cur_ec.get("surface_pressure", 1012.0))
                    wind_speed = float(cur_ec.get("wind_speed_10m", 10.0))
                    wind_gust = float(cur_ec.get("wind_gusts_10m", 15.0))
                    wind_dir = float(cur_ec.get("wind_direction_10m", 225.0))
                    rain_1h = float(cur_ec.get("precipitation", 0.0))
                    pm25 = round(float(air.get("current", {}).get("pm2_5", 12.0)), 1)
                    vis_m = 4500.0 if pm25 > 35 else 8000.0 if pm25 > 20 else 10000.0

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
                        continue

                    cur.execute(
                        """
                        INSERT INTO weather_snapshots (
                            zone_id, observed_at, source, temp_c, humidity_pct,
                            pressure_hpa, pressure_delta_3h, wind_speed_kmh, wind_gust_kmh,
                            wind_dir_deg, rain_1h_mm, rain_24h_mm, rain_72h_mm,
                            lightning_count_30km, cape_jkg, pm25, pm10, visibility_m,
                            day_of_year, state_vector
                        ) VALUES (
                            %s, %s, 'LIVE', %s, %s,
                            %s, %s, %s, %s,
                            %s, %s, %s, %s,
                            0, 0.0, %s, NULL, %s,
                            %s, %s
                        )
                        RETURNING id;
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
                            vec,
                        ),
                    )
                    snap_id = int(cur.fetchone()[0])
                    saved_zones.append(zone_id)

                    if wind_gust >= 60:
                        cur.execute(
                            """
                            INSERT INTO event_outcomes (
                                snapshot_id, activity_type, severity, lead_time_min, notes, confirmed_by
                            ) VALUES (%s, 'flight', 'delay', 30, %s, 'live_cron_auto')
                            """,
                            (snap_id, f"Auto LIVE: ráfagas {round(wind_gust)} km/h"),
                        )
                        auto_events += 1
                    if rain_1h >= 15 or wind_gust >= 65:
                        cur.execute(
                            """
                            INSERT INTO event_outcomes (
                                snapshot_id, activity_type, severity, lead_time_min, notes, confirmed_by
                            ) VALUES (%s, 'football', 'full_suspension', 15, %s, 'live_cron_auto')
                            """,
                            (snap_id, f"Auto LIVE: lluvia {rain_1h} mm/h o ráfagas {round(wind_gust)} km/h"),
                        )
                        auto_events += 1
                    if rain_72h >= 80 and rain_1h >= 5:
                        cur.execute(
                            """
                            INSERT INTO event_outcomes (
                                snapshot_id, activity_type, severity, lead_time_min, notes, confirmed_by
                            ) VALUES (%s, 'train', 'partial_suspension', 45, %s, 'live_cron_auto')
                            """,
                            (snap_id, f"Auto LIVE: suelo saturado 72h ({round(rain_72h, 1)} mm) + lluvia activa"),
                        )
                        auto_events += 1
            conn.commit()

    return {
        "status": "ok",
        "saved_zones": saved_zones,
        "auto_events": auto_events,
        "observed_at": art_now.isoformat(),
    }


@app.get("/health")
async def health_check(response: Response) -> Dict[str, Any]:
    response.headers["Cache-Control"] = "public, max-age=0, s-maxage=60, stale-while-revalidate=30, must-revalidate"
    db_ok = False
    snapshots_count = 0
    try:
        with psycopg.connect(DATABASE_URL, connect_timeout=3) as conn:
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

    async with httpx.AsyncClient() as client:
        try:
            ecmwf, gfs, icon, air, nowcast, metar = await asyncio.gather(
                fetch_open_meteo_model(client, lat, lon, "ecmwf_ifs025"),
                fetch_open_meteo_model(client, lat, lon, "gfs_seamless"),
                fetch_open_meteo_model(client, lat, lon, "icon_seamless"),
                fetch_air_quality(client, lat, lon),
                fetch_open_meteo_nowcast(client, lat, lon),
                get_metar_for_zone(client, zone_id, force_refresh=refresh),
            )
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"Error consultando Open-Meteo: {exc}")

    models_raw = [("ECMWF", ecmwf), ("GFS", gfs), ("ICON", icon)]
    models_out: List[Dict[str, Any]] = []
    rains, gusts = [], []

    for name, payload in models_raw:
        cur = payload.get("current", {})
        rain = round(float(cur.get("precipitation", 0.0)), 1)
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
        diff = abs(m["rain_mmh"] - (sum(rains) / len(rains)))
        m["agreement"] = "high" if diff < 3 else "medium" if diff < 8 else "low"

    # Variables críticas desde ECMWF (referencia principal)
    ec_hourly = ecmwf.get("hourly", {})
    pressures = ec_hourly.get("surface_pressure", [])
    hourly_precip = ec_hourly.get("precipitation", [])
    hourly_times = ec_hourly.get("time", [])
    hourly_clouds = ec_hourly.get("cloud_cover", [])
    hourly_gusts = ec_hourly.get("wind_gusts_10m", [])
    hourly_codes = ec_hourly.get("weather_code", [])

    art_now = datetime.now(timezone(timedelta(hours=-3)))
    hour_floor = art_now.replace(tzinfo=None, minute=0, second=0, microsecond=0)
    now_idx = len(hourly_times) - 6 if len(hourly_times) >= 6 else len(hourly_times)
    if hourly_times:
        for i, t_str in enumerate(hourly_times):
            try:
                if datetime.fromisoformat(t_str) >= hour_floor:
                    now_idx = i
                    break
            except ValueError:
                continue

    # Acumulados reales hasta la hora actual (sin mezclar horas futuras)
    past_end = max(1, now_idx + 1) if hourly_times else len(hourly_precip)
    precip_24h = sum(p for p in hourly_precip[max(0, past_end - 24):past_end] if p is not None)
    precip_72h = sum(p for p in hourly_precip[max(0, past_end - 72):past_end] if p is not None)
    recent_pressures = (
        [round(p, 1) for p in pressures[max(0, past_end - 5):past_end] if p is not None]
        if len(pressures) >= 5
        else [1012.0, 1011.5, 1011.0, 1010.5, 1010.0]
    )
    if len(recent_pressures) < 2:
        recent_pressures = [1012.0, 1011.5, 1011.0, 1010.5, 1010.0]
    pressure_delta = round(recent_pressures[-1] - recent_pressures[0], 1)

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
    vis_km = 4.5 if pm25 > 35 else 8.0 if pm25 > 20 else 10.0
    if metar and metar.get("visibility_km") is not None:
        vis_km = min(vis_km, float(metar["visibility_km"]))
    air_status = "Humo / Bruma moderada" if pm25 > 35 else "Bruma leve" if pm25 > 20 else "Aire limpio"

    metar_raining = bool(metar and metar.get("is_raining"))
    metar_storm = bool(metar and metar.get("has_thunderstorm"))
    live_precip_active = metar_raining or (cur_wmo_code is not None and cur_wmo_code >= 51) or max(rains) > 0.2
    live_storm_active = metar_storm or nc_has_storm

    art_now = datetime.now(timezone(timedelta(hours=-3)))

    # Predicción por análogos históricos ERA5 en pgvector (antes de Gemini para cruzarla en el análisis)
    suspension_predictions: List[Dict[str, Any]] = []
    live_vec = build_live_vector(
        zone_id=zone_id,
        temp_c=float(cur_ec.get("temperature_2m", 20.0)),
        humidity_pct=float(cur_ec.get("relative_humidity_2m", 60.0)),
        pressure_hpa=float(cur_ec.get("surface_pressure", recent_pressures[-1])),
        pressure_delta_3h=pressure_delta,
        wind_speed_kmh=float(cur_ec.get("wind_speed_10m", 10.0)),
        wind_gust_kmh=float(gust_val),
        wind_dir_deg=float(cur_ec.get("wind_direction_10m", 225.0)),
        rain_1h_mm=float(cur_ec.get("precipitation", 0.0)),
        rain_24h_mm=float(precip_24h),
        rain_72h_mm=float(precip_72h),
        cape_jkg=0.0,
        pm25=pm25,
        visibility_m=vis_km * 1000.0,
        observed_at=art_now,
    )
    if live_vec is not None:
        try:
            suspension_predictions = predict_suspensions_from_analogs(zone_id, live_vec)
        except Exception as exc:
            print(f"[analog_engine] Error consultando pgvector, usando heurística: {exc}")

    if not suspension_predictions:
        suspension_predictions = [
            {
                "id": "flights_aep",
                "activity": "Vuelos / Aeroparque",
                "severity": "red" if gust_val > 75 else "orange" if gust_val > 55 else "yellow" if gust_val > 35 else "green",
                "probability_pct": min(95, max(5, int(gust_val * 0.9))),
                "label": "prob. de demoras",
                "lead_time_min": 45,
                "evidence": "Heurística inicial (fallback sin respuesta de pgvector ERA5)",
            },
            {
                "id": "outdoor_events",
                "activity": "Eventos / Fútbol al aire libre",
                "severity": "red" if max(rains) > 20 else "orange" if max(rains) > 8 else "green",
                "probability_pct": min(95, max(5, int(max(rains) * 3.5))),
                "label": "riesgo de suspensión",
                "lead_time_min": 30,
                "evidence": "Basado en tasa de precipitación multi-modelo",
            },
            {
                "id": "transport_flood",
                "activity": "Transporte / Anegamientos",
                "severity": "orange" if precip_72h > 80 else "yellow" if precip_72h > 40 else "green",
                "probability_pct": min(90, max(5, int(precip_72h * 0.7))),
                "label": "riesgo de cortes",
                "lead_time_min": 60,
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
    async with httpx.AsyncClient() as ext_client:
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
            "era5_analogs": [
                {
                    "activity": p["activity"],
                    "prob_pct": p["probability_pct"],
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
        smn_cap_alert, osint_layers, ai_analysis = await asyncio.gather(
            get_alert_for_coord(
                ext_client,
                lat,
                lon,
                fallback_level=fallback_alert_level,
                fallback_summary=fallback_alert_summary,
            ),
            get_osint_layers(
                ext_client,
                lat,
                lon,
                max_rain=max(max(rains), 3.0 if live_precip_active else 0.0),
                vis_km=vis_km,
                force_refresh=refresh,
            ),
            generate_tactical_analysis(
                ext_client,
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
                "max_dbz": (
                    52
                    if max(rains) > 15 or live_storm_active
                    else 32
                    if max(rains) > 2 or live_precip_active
                    else 10
                ),
                "cell_label": (
                    "Tormenta activa / inminente"
                    if live_storm_active
                    else "Precipitación detectada"
                    if live_precip_active or max(rains) > 2
                    else "Sin eco severo"
                ),
                "movement": f"{gust_dir} ({int(gust_val * 0.6)} km/h)",
            },
            "lightning": {
                "active": osint_layers["lightning_30km"] > 0,
                "strikes_30km_last_15m": osint_layers["lightning_30km"],
            },
            "air_quality_smoke": {"active": False, "pm25": pm25, "status": air_status},
            "public_cameras": {
                "active": True,
                "pins": osint_layers["cameras"],
            },
        },
        "suspension_predictions": suspension_predictions,
        "multi_model_consensus": {
            "confidence_pct": confidence,
            "summary": "Alta coincidencia" if confidence >= 75 else "Dispersión moderada entre modelos",
            "models": models_out,
        },
        "critical_variables": {
            "pressure_delta_3h": {
                "value": pressure_delta,
                "unit": "hPa",
                "trend": "down" if pressure_delta < -0.5 else "up" if pressure_delta > 0.5 else "steady",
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
