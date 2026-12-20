import json
import math
import os
from pathlib import Path
from typing import Dict, Any, List

import httpx
import numpy as np
import pandas as pd
import psycopg
from dotenv import load_dotenv
from pgvector.psycopg import register_vector

load_dotenv()  # Carga automáticamente el .env de la raíz del proyecto

# Cargar DATABASE_URL desde entorno (o .env si lo usás con python-dotenv)
DATABASE_URL = os.getenv(
    "DATABASE_URL", "postgresql://postgres:postgres@127.0.0.1:5432/vigia"
)
SCALER_PATH = Path(__file__).parent / "vector_scaler.json"

ZONES: Dict[str, Dict[str, Any]] = {
    "AMBA_OESTE": {"lat": -34.6534, "lon": -58.6197},
    "AEP": {"lat": -34.5590, "lon": -58.4160},
    "EZE": {"lat": -34.8222, "lon": -58.5358},
    "CABA_NORTE": {"lat": -34.5450, "lon": -58.4600},
}

# Rango histórico a descargar (ajustalo según cuánto quieras cargar inicialmente)
START_DATE = "2021-01-01"
END_DATE = "2026-12-19"

# 16 dimensiones exactas para VECTOR(16)
FEATURE_COLS: List[str] = [
    "temp_c",
    "humidity_pct",
    "pressure_hpa",
    "pressure_delta_3h",
    "wind_speed_kmh",
    "wind_gust_kmh",
    "wind_sin",
    "wind_cos",
    "rain_1h_mm",
    "rain_24h_mm",
    "rain_72h_mm",
    "cape_jkg",
    "pm25",
    "visibility_m",
    "doy_sin",
    "doy_cos",
]

# Pesos de dominio: los disparadores de tormentas y suspensiones pesan más
FEATURE_WEIGHTS: Dict[str, float] = {
    "temp_c": 1.0,
    "humidity_pct": 1.0,
    "pressure_hpa": 0.8,
    "pressure_delta_3h": 2.0,
    "wind_speed_kmh": 1.2,
    "wind_gust_kmh": 2.0,
    "wind_sin": 1.0,
    "wind_cos": 1.0,
    "rain_1h_mm": 1.8,
    "rain_24h_mm": 1.5,
    "rain_72h_mm": 1.8,
    "cape_jkg": 1.2,
    "pm25": 1.0,
    "visibility_m": 1.6,
    "doy_sin": 0.5,
    "doy_cos": 0.5,
}


def fetch_era5_history(lat: float, lon: float, start: str, end: str) -> pd.DataFrame:
    """Descarga datos horarios históricos de ERA5 vía Open-Meteo Archive API."""
    url = "https://archive-api.open-meteo.com/v1/archive"
    params = {
        "latitude": lat,
        "longitude": lon,
        "start_date": start,
        "end_date": end,
        "hourly": ",".join([
            "temperature_2m",
            "relative_humidity_2m",
            "surface_pressure",
            "wind_speed_10m",
            "wind_gusts_10m",
            "wind_direction_10m",
            "precipitation",
        ]),
        "timezone": "America/Argentina/Buenos_Aires",
    }
    print(f"Descargando ERA5 ({start} -> {end}) para ({lat}, {lon})...")
    with httpx.Client(timeout=60.0) as client:
        resp = client.get(url, params=params)
        resp.raise_for_status()
        data = resp.json()

    hourly = data["hourly"]
    df = pd.DataFrame({
        "observed_at": pd.to_datetime(hourly["time"]),
        "temp_c": hourly["temperature_2m"],
        "humidity_pct": hourly["relative_humidity_2m"],
        "pressure_hpa": hourly["surface_pressure"],
        "wind_speed_kmh": hourly["wind_speed_10m"],
        "wind_gust_kmh": hourly["wind_gusts_10m"],
        "wind_dir_deg": hourly["wind_direction_10m"],
        "rain_1h_mm": hourly["precipitation"],
    })

    # Rellenar nulos menores si existieran
    df = df.ffill().bfill()

    # Variables derivadas (la "película" del clima)
    df["pressure_delta_3h"] = df["pressure_hpa"] - df["pressure_hpa"].shift(3)
    df["rain_24h_mm"] = df["rain_1h_mm"].rolling(window=24, min_periods=1).sum()
    df["rain_72h_mm"] = df["rain_1h_mm"].rolling(window=72, min_periods=1).sum()

    # Codificación cíclica de dirección del viento y día del año
    rad_wind = np.radians(df["wind_dir_deg"])
    df["wind_sin"] = np.sin(rad_wind)
    df["wind_cos"] = np.cos(rad_wind)

    df["day_of_year"] = df["observed_at"].dt.dayofyear
    rad_doy = 2 * math.pi * (df["day_of_year"] / 365.25)
    df["doy_sin"] = np.sin(rad_doy)
    df["doy_cos"] = np.cos(rad_doy)

    # Valores neutrales para variables no incluidas en ERA5 estándar (se enriquecen en vivo)
    df["cape_jkg"] = 0.0
    df["pm25"] = 12.0
    df["visibility_m"] = 10000.0

    # Descartar las primeras 3 horas sin delta de presión
    df = df.dropna(subset=["pressure_delta_3h"]).reset_index(drop=True)
    return df


def compute_and_save_scaler(df: pd.DataFrame, zone_id: str) -> Dict[str, Any]:
    """Calcula media y desvío estándar para Z-score y los guarda en JSON."""
    scaler_all: Dict[str, Any] = {}
    if SCALER_PATH.exists():
        scaler_all = json.loads(SCALER_PATH.read_text(encoding="utf-8"))

    means = {col: float(df[col].mean()) for col in FEATURE_COLS}
    stds = {col: float(df[col].std() or 1.0) for col in FEATURE_COLS}

    scaler_all[zone_id] = {
        "feature_cols": FEATURE_COLS,
        "means": means,
        "stds": stds,
        "weights": FEATURE_WEIGHTS,
    }
    SCALER_PATH.write_text(json.dumps(scaler_all, indent=2), encoding="utf-8")
    return scaler_all[zone_id]


def build_vectors(df: pd.DataFrame, scaler: Dict[str, Any]) -> np.ndarray:
    """Construye la matriz de state_vector normalizados y ponderados."""
    matrix = np.zeros((len(df), len(FEATURE_COLS)), dtype=np.float32)
    for idx, col in enumerate(FEATURE_COLS):
        mu = scaler["means"][col]
        sigma = scaler["stds"][col] if scaler["stds"][col] > 1e-6 else 1.0
        w = scaler["weights"][col]
        matrix[:, idx] = w * ((df[col].to_numpy(dtype=np.float32) - mu) / sigma)
    return matrix


def insert_zone_data(conn: psycopg.Connection, zone_id: str, df: pd.DataFrame, vectors: np.ndarray) -> None:
    """Inserta snapshots y genera etiquetas bootstrap en event_outcomes para eventos severos."""
    # Filtramos para guardar todas las horas con lluvia/viento relevante o cada 3 horas si estuvo tranquilo
    # (ahorra espacio en DB y mantiene los extremos)
    mask_keep = (
        (df["rain_1h_mm"] >= 0.5)
        | (df["wind_gust_kmh"] >= 40)
        | (df["pressure_delta_3h"] <= -2.0)
        | (df["observed_at"].dt.hour % 3 == 0)
    )
    df_save = df[mask_keep].reset_index(drop=True)
    vec_save = vectors[mask_keep.to_numpy()]

    print(f"[{zone_id}] Insertando {len(df_save)} snapshots (de {len(df)} horas totales)...")

    insert_sql = """
        INSERT INTO weather_snapshots (
            zone_id, observed_at, source, temp_c, humidity_pct,
            pressure_hpa, pressure_delta_3h, wind_speed_kmh, wind_gust_kmh,
            wind_dir_deg, rain_1h_mm, rain_24h_mm, rain_72h_mm,
            lightning_count_30km, cape_jkg, pm25, pm10, visibility_m,
            day_of_year, state_vector
        ) VALUES (
            %s, %s, 'ERA5', %s, %s,
            %s, %s, %s, %s,
            %s, %s, %s, %s,
            0, %s, %s, NULL, %s,
            %s, %s
        )
        RETURNING id
    """

    bootstrap_events = []
    with conn.cursor() as cur:
        for i, row in df_save.iterrows():
            vec_list = vec_save[i].tolist()
            cur.execute(insert_sql, (
                zone_id,
                row["observed_at"].to_pydatetime(),
                float(row["temp_c"]),
                float(row["humidity_pct"]),
                float(row["pressure_hpa"]),
                float(row["pressure_delta_3h"]),
                float(row["wind_speed_kmh"]),
                float(row["wind_gust_kmh"]),
                int(round(row["wind_dir_deg"])),
                float(row["rain_1h_mm"]),
                float(row["rain_24h_mm"]),
                float(row["rain_72h_mm"]),
                float(row["cape_jkg"]),
                float(row["pm25"]),
                float(row["visibility_m"]),
                int(row["day_of_year"]),
                vec_list,
            ))
            snap_id = cur.fetchone()[0]

            # Bootstrap automático de impactos por umbrales físicos (para evitar arranque en frío)
            if row["wind_gust_kmh"] >= 60:
                bootstrap_events.append((snap_id, "flight", "delay", 30, "Bootstrap ERA5: ráfagas >= 60 km/h"))
            if row["rain_1h_mm"] >= 15 or row["wind_gust_kmh"] >= 65:
                bootstrap_events.append((snap_id, "football", "full_suspension", 15, "Bootstrap ERA5: lluvia intensa o ráfagas severas"))
            if row["rain_72h_mm"] >= 80 and row["rain_1h_mm"] >= 5:
                bootstrap_events.append((snap_id, "train", "partial_suspension", 45, "Bootstrap ERA5: suelo saturado (72h) + lluvia activa"))

        if bootstrap_events:
            cur.executemany(
                """
                INSERT INTO event_outcomes (
                    snapshot_id, activity_type, severity, lead_time_min, notes, confirmed_by
                ) VALUES (%s, %s, %s, %s, %s, 'era5_bootstrap')
                """,
                bootstrap_events,
            )
    conn.commit()
    print(f"[{zone_id}] OK — {len(bootstrap_events)} etiquetas bootstrap creadas.")


def main() -> None:
    with psycopg.connect(DATABASE_URL) as conn:
        register_vector(conn)
        for zone_id, coords in ZONES.items():
            df = fetch_era5_history(coords["lat"], coords["lon"], START_DATE, END_DATE)
            scaler = compute_and_save_scaler(df, zone_id)
            vectors = build_vectors(df, scaler)
            insert_zone_data(conn, zone_id, df, vectors)
    print(f"Backfill completo. Scaler guardado en {SCALER_PATH}")


if __name__ == "__main__":
    main()
