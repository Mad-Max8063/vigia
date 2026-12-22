import json
import math
import os
from datetime import datetime
from pathlib import Path
from typing import Dict, Any, List

import psycopg
from dotenv import load_dotenv
from pgvector import Vector
from pgvector.psycopg import register_vector

load_dotenv()

DATABASE_URL = os.getenv(
    "DATABASE_URL", "postgresql://postgres:vigia@127.0.0.1:5432/vigia"
)
SCALER_PATH = Path(__file__).parent / "vector_scaler.json"

_SCALER_CACHE: Dict[str, Any] = {}


def load_scaler(zone_id: str) -> Dict[str, Any] | None:
    global _SCALER_CACHE
    if not _SCALER_CACHE and SCALER_PATH.exists():
        _SCALER_CACHE = json.loads(SCALER_PATH.read_text(encoding="utf-8"))
    return _SCALER_CACHE.get(zone_id)


def build_live_vector(
    zone_id: str,
    temp_c: float,
    humidity_pct: float,
    pressure_hpa: float,
    pressure_delta_3h: float | None,
    wind_speed_kmh: float,
    wind_gust_kmh: float,
    wind_dir_deg: float,
    rain_1h_mm: float,
    rain_24h_mm: float,
    rain_72h_mm: float,
    cape_jkg: float,
    pm25: float,
    visibility_m: float | None,
    observed_at: datetime,
) -> List[float] | None:
    scaler = load_scaler(zone_id)
    if not scaler:
        return None

    if pressure_delta_3h is None:
        return None

    rad_wind = math.radians(wind_dir_deg)
    doy = observed_at.timetuple().tm_yday
    rad_doy = 2 * math.pi * (doy / 365.25)

    features = {
        "temp_c": temp_c,
        "humidity_pct": humidity_pct,
        "pressure_hpa": pressure_hpa,
        "pressure_delta_3h": pressure_delta_3h,
        "wind_speed_kmh": wind_speed_kmh,
        "wind_gust_kmh": wind_gust_kmh,
        "wind_sin": math.sin(rad_wind),
        "wind_cos": math.cos(rad_wind),
        "rain_1h_mm": rain_1h_mm,
        "rain_24h_mm": rain_24h_mm,
        "rain_72h_mm": rain_72h_mm,
        "cape_jkg": cape_jkg,
        "pm25": pm25,
        "visibility_m": visibility_m,
        "doy_sin": math.sin(rad_doy),
        "doy_cos": math.cos(rad_doy),
    }

    vec = []
    for col in scaler["feature_cols"]:
        mu = scaler["means"][col]
        sigma = scaler["stds"][col] if scaler["stds"][col] > 1e-6 else 1.0
        w = scaler["weights"][col]
        value = features[col] if features[col] is not None else mu
        vec.append(float(w * ((value - mu) / sigma)))
    return vec if all(map(math.isfinite, vec)) else None


# Compare regular ERA5 samples to avoid oversampling storm hours. Legacy LIVE
# vectors also contain unscaled visibility and a four-hour pressure change.
ANALOG_SQL = """
    WITH candidates AS (
        SELECT DISTINCT ON (date_trunc('hour', observed_at AT TIME ZONE 'UTC'))
            id, state_vector, observed_at
        FROM weather_snapshots
        WHERE zone_id = %s AND observed_at < NOW() - INTERVAL '7 days'
          AND (source = 'LIVE_V2' OR
               (source = 'ERA5' AND
                MOD(EXTRACT(HOUR FROM observed_at AT TIME ZONE 'UTC')::int, 3) = 0))
        ORDER BY date_trunc('hour', observed_at AT TIME ZONE 'UTC'),
                 (source = 'LIVE_V2') DESC, id DESC
    ), top_k AS (
        SELECT id, state_vector <-> %s::vector AS distance
        FROM candidates ORDER BY distance, id LIMIT %s
    )
    SELECT tk.id, tk.distance, eo.activity_type, eo.severity,
           eo.lead_time_min, eo.confirmed_by, eo.id
    FROM top_k tk LEFT JOIN event_outcomes eo ON eo.snapshot_id = tk.id
    ORDER BY tk.distance, tk.id, eo.id
"""

ACTIVITIES = (
    ("flight", "flights_aep", "Vuelos en la zona"),
    ("football", "outdoor_events", "Eventos / Fútbol al aire libre"),
    ("train", "transport_flood", "Transporte / Anegamientos"),
)


def summarize_analogs(rows, tau=2.0):
    """Report counts, never turn sparse or synthetic labels into odds or ETAs."""
    if not math.isfinite(tau) or tau <= 0:
        raise ValueError("tau must be positive and finite")
    snapshots = set()
    outcomes = {}
    for snap, distance, activity, severity, _, origin, event_id in rows:
        if distance is None or not math.isfinite(distance) or distance < 0:
            continue
        # A zero RBF weight is not evidence. Never divide by a sum of weights.
        z = distance / tau
        if math.exp(-0.5 * z * z) == 0:
            continue
        snapshots.add(snap)
        if severity not in {"none", "delay", "partial_suspension", "full_suspension"}:
            continue
        if origin not in {"observed", "era5_bootstrap", "live_cron_auto"}:
            continue
        if origin != "observed" and severity == "none":
            continue
        key = (activity, snap)
        rank = (origin == "observed", event_id)
        if key not in outcomes or rank > outcomes[key][0]:
            outcomes[key] = (rank, severity != "none")
    if not snapshots:
        return []

    cards = []
    for activity, card_id, title in ACTIVITIES:
        records = [outcomes[(activity, snap)] for snap in snapshots if (activity, snap) in outcomes]
        observed = [hit for (is_real, _), hit in records if is_real]
        synthetic = sum(hit for (is_real, _), hit in records if not is_real)
        unknown = len(snapshots) - len(records)
        source = "observed_analogs" if observed else "bootstrap_rules" if synthetic else "insufficient_data"
        evidence = [f"Horas similares consultadas: {len(snapshots)}"]
        if observed:
            evidence.append(f"Impactos en horas verificadas: {sum(observed)} de {len(observed)}")
        if synthetic:
            evidence.append(f"Umbrales superados sin confirmar: {synthetic}")
        if unknown:
            evidence.append(f"Sin registro: {unknown}")
        cards.append({
            "id": card_id, "activity": title, "source_type": source,
            "severity": None, "probability_pct": None, "lead_time_min": None,
            "matched_hits": sum(observed), "observed_count": len(observed),
            "synthetic_count": synthetic, "unknown_count": unknown,
            "analog_count": len(snapshots), "evidence": " · ".join(evidence),
            "label": "Antecedentes" if observed else "Sin confirmar" if synthetic else "Datos insuficientes",
        })
    return cards


def predict_suspensions_from_analogs(
    zone_id: str, live_vec: List[float], k_neighbors: int = 20,
) -> List[Dict[str, Any]]:
    with psycopg.connect(DATABASE_URL, connect_timeout=5) as conn:
        conn.read_only = True
        register_vector(conn)
        with conn.cursor() as cur:
            cur.execute(ANALOG_SQL, (zone_id, Vector(live_vec), k_neighbors))
            return summarize_analogs(cur.fetchall())
