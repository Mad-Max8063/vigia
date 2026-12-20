import json
import math
import os
from datetime import datetime
from pathlib import Path
from typing import Dict, Any, List

import psycopg
from dotenv import load_dotenv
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
    pressure_delta_3h: float,
    wind_speed_kmh: float,
    wind_gust_kmh: float,
    wind_dir_deg: float,
    rain_1h_mm: float,
    rain_24h_mm: float,
    rain_72h_mm: float,
    cape_jkg: float,
    pm25: float,
    visibility_m: float,
    observed_at: datetime,
) -> List[float] | None:
    scaler = load_scaler(zone_id)
    if not scaler:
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
        vec.append(float(w * ((features[col] - mu) / sigma)))
    return vec


def _severity_from_prob(prob_pct: int) -> str:
    if prob_pct >= 75:
        return "red"
    if prob_pct >= 55:
        return "orange"
    if prob_pct >= 30:
        return "yellow"
    return "green"


def predict_suspensions_from_analogs(
    zone_id: str,
    live_vec: List[float],
    k_neighbors: int = 20,
    tau: float = 2.0,
) -> List[Dict[str, Any]]:
    query = """
        WITH top_k AS (
            SELECT
                ws.id,
                ws.observed_at,
                (ws.state_vector <-> %s::vector) AS distance
            FROM weather_snapshots ws
            WHERE ws.zone_id = %s
              AND ws.observed_at < NOW() - INTERVAL '7 days'
            ORDER BY ws.state_vector <-> %s::vector
            LIMIT %s
        )
        SELECT
            tk.id,
            tk.distance,
            eo.activity_type,
            eo.severity,
            eo.lead_time_min
        FROM top_k tk
        LEFT JOIN event_outcomes eo ON eo.snapshot_id = tk.id
        ORDER BY tk.distance ASC;
    """

    with psycopg.connect(DATABASE_URL) as conn:
        register_vector(conn)
        with conn.cursor() as cur:
            cur.execute(query, (live_vec, zone_id, live_vec, k_neighbors))
            rows = cur.fetchall()

    if not rows:
        return []

    # Pesos RBF por snapshot único
    snap_weights: Dict[int, float] = {}
    activity_hits: Dict[str, List[tuple[float, int]]] = {
        "flight": [],
        "football": [],
        "train": [],
    }

    for snap_id, distance, activity_type, severity, lead_time_min in rows:
        if snap_id not in snap_weights:
            d = float(distance or 0.0)
            snap_weights[snap_id] = math.exp(-(d * d) / (2.0 * tau * tau))

        if activity_type in activity_hits and severity in (
            "delay",
            "partial_suspension",
            "full_suspension",
        ):
            activity_hits[activity_type].append(
                (snap_weights[snap_id], int(lead_time_min or 45))
            )

    total_weight = sum(snap_weights.values()) or 1.0

    meta = [
        ("flight", "flights_aep", "Vuelos / Aeroparque", "prob. de demoras"),
        ("football", "outdoor_events", "Eventos / Fútbol al aire libre", "riesgo de suspensión"),
        ("train", "transport_flood", "Transporte / Anegamientos", "riesgo de cortes"),
    ]

    results: List[Dict[str, Any]] = []
    for act_key, card_id, title, label in meta:
        hits = activity_hits[act_key]
        hit_weight = sum(w for w, _ in hits)
        prob_pct = min(98, max(2, int(round((hit_weight / total_weight) * 100))))
        if hits:
            lead_time = int(round(sum(w * lt for w, lt in hits) / hit_weight))
            evidence = f"Basado en {len(hits)} de {len(snap_weights)} eventos similares (ERA5)"
        else:
            lead_time = 60
            evidence = f"0 de {len(snap_weights)} análogos ERA5 registraron impacto"

        results.append({
            "id": card_id,
            "activity": title,
            "severity": _severity_from_prob(prob_pct),
            "probability_pct": prob_pct,
            "label": label,
            "lead_time_min": lead_time,
            "evidence": evidence,
        })

    return results
