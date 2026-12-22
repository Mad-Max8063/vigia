"""Piloto hidrometeorológico bajo demanda (INA Alerta A5).

Módulo aislado: sin parámetros de usuario, sin DB, sin IA, sin cron, sin alertas ni sonidos.
Consulta en paralelo únicamente tres series fijas de referencia regional (85, 33347 y 36837).
"""

from __future__ import annotations

import asyncio
import math
import time
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Response

router = APIRouter()

INA_A5_SERIES_URL = "https://alerta.ina.gob.ar/a5/obs/puntual/series/{series_id}"
INA_A5_HOME_URL = "https://alerta.ina.gob.ar/a5/"
CACHE_TTL_SECONDS = 900
UPSTREAM_TIMEOUT_SECONDS = 6.0
LOOKBACK_HOURS = 24
REFERENCE_NOTICE = (
    "Referencias regionales hidrométricas y pluviométricas. "
    "No indican anegamiento en calle ni reemplazan alertas oficiales."
)


@dataclass(frozen=True)
class StationSpec:
    series_id: int
    station_id: int
    var_id: int
    unit_id: int
    unit_abrev: str
    unit_name: str
    name: str
    variable: Literal["level", "rain"]
    variable_label: str
    coords: tuple[float, float]  # (lat, lon)
    max_age_minutes: int
    allow_negative: bool
    expected_duration: timedelta
    credit: str
    credit_full: str


STATIONS: tuple[StationSpec, ...] = (
    StationSpec(
        series_id=85,
        station_id=85,
        var_id=2,
        unit_id=11,
        unit_abrev="m",
        unit_name="metros",
        name="Buenos Aires · Río de la Plata",
        variable="level",
        variable_label="Altura hidrométrica",
        coords=(-34.56108, -58.399288),
        max_age_minutes=60,
        allow_negative=True,
        expected_duration=timedelta(0),
        credit="PNA",
        credit_full="Prefectura Naval Argentina (vía INA)",
    ),
    StationSpec(
        series_id=33347,
        station_id=6512,
        var_id=31,
        unit_id=9,
        unit_abrev="mm",
        unit_name="milimetros",
        name="INA - Ezeiza",
        variable="rain",
        variable_label="Lluvia horaria",
        coords=(-34.797222, -58.520278),
        max_age_minutes=120,
        allow_negative=False,
        expected_duration=timedelta(hours=1),
        credit="INA",
        credit_full="Instituto Nacional del Agua (RHN)",
    ),
    StationSpec(
        series_id=36837, station_id=7237, var_id=2, unit_id=11,
        unit_abrev="m", unit_name="metros",
        name="Arroyo Medrano · Tecnópolis",
        variable="level", variable_label="Nivel del reservorio",
        coords=(-34.5611111111111, -58.5077777777778),
        max_age_minutes=60, allow_negative=True, expected_duration=timedelta(0),
        credit="RHN - SAT", credit_full="RHN - SAT (vía INA)",
    ),
)

_HYDRO_CACHE: tuple[float, dict[str, Any]] | None = None


def reset_hydro_cache() -> None:
    """Limpia la caché en memoria (útil en pruebas unitarias)."""
    global _HYDRO_CACHE
    _HYDRO_CACHE = None


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _format_utc_z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _normalize_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    decomposed = unicodedata.normalize("NFKD", value.strip().lower())
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _is_exact_int(value: Any, expected: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value == expected


def _parse_aware_utc(raw: Any) -> datetime | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except (ValueError, OverflowError):
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return None
    try:
        return parsed.astimezone(timezone.utc)
    except OverflowError:
        return None


def _validate_metadata(payload: Any, spec: StationSpec) -> list[Any] | None:
    if not isinstance(payload, dict):
        return None
    if payload.get("tipo") != "puntual":
        return None
    if not _is_exact_int(payload.get("id"), spec.series_id):
        return None

    estacion = payload.get("estacion")
    if not isinstance(estacion, dict) or not _is_exact_int(estacion.get("id"), spec.station_id):
        return None

    variable = payload.get("var")
    if not isinstance(variable, dict) or not _is_exact_int(variable.get("id"), spec.var_id):
        return None

    procedimiento = payload.get("procedimiento")
    if not isinstance(procedimiento, dict):
        return None
    if not _is_exact_int(procedimiento.get("id"), 1):
        return None
    if _normalize_text(procedimiento.get("nombre")) != "medicion directa":
        return None

    unidades = payload.get("unidades")
    if not isinstance(unidades, dict):
        return None
    if not _is_exact_int(unidades.get("id"), spec.unit_id):
        return None
    if _normalize_text(unidades.get("abrev")) != spec.unit_abrev:
        return None
    if _normalize_text(unidades.get("nombre")) != spec.unit_name:
        return None

    observaciones = payload.get("observaciones")
    if not isinstance(observaciones, list):
        return None
    return observaciones


def _extract_series(
    observaciones: list[Any],
    spec: StationSpec,
    now_utc: datetime,
) -> list[dict[str, Any]]:
    # Deduplica por (start_utc, end_utc) priorizando timeupdate más reciente.
    dedup: dict[tuple[datetime, datetime], tuple[datetime | None, int, float]] = {}

    for idx, obs in enumerate(observaciones):
        if not isinstance(obs, dict):
            continue

        obs_series_id = obs.get("series_id")
        if obs_series_id is not None and not _is_exact_int(obs_series_id, spec.series_id):
            continue

        obs_tipo = obs.get("tipo")
        if obs_tipo is not None and obs_tipo != "puntual":
            continue

        obs_unit_id = obs.get("unit_id")
        if obs_unit_id is not None and not _is_exact_int(obs_unit_id, spec.unit_id):
            continue

        start_utc = _parse_aware_utc(obs.get("timestart"))
        end_utc = _parse_aware_utc(obs.get("timeend"))
        if start_utc is None or end_utc is None:
            continue

        if end_utc > now_utc or start_utc < now_utc - timedelta(hours=LOOKBACK_HOURS):
            continue
        if end_utc < start_utc:
            continue
        if (end_utc - start_utc) != spec.expected_duration:
            continue

        raw_val = obs.get("valor")
        if raw_val is None or isinstance(raw_val, bool):
            continue
        if not isinstance(raw_val, (int, float)):
            continue
        try:
            val = float(raw_val)
        except OverflowError:
            continue
        if not math.isfinite(val):
            continue
        if not spec.allow_negative and val < 0.0:
            continue
        if val == 0.0:
            val = 0.0

        updated_utc = _parse_aware_utc(obs.get("timeupdate"))
        key = (start_utc, end_utc)
        prev = dedup.get(key)
        if prev is None:
            dedup[key] = (updated_utc, idx, val)
        else:
            prev_updated, prev_idx, _ = prev
            if prev_updated is not None and updated_utc is not None:
                if (updated_utc, idx) >= (prev_updated, prev_idx):
                    dedup[key] = (updated_utc, idx, val)
            elif updated_utc is not None and prev_updated is None:
                dedup[key] = (updated_utc, idx, val)
            elif prev_updated is None and updated_utc is None:
                dedup[key] = (updated_utc, idx, val)

    ordered = sorted(dedup.items(), key=lambda item: (item[0][1], item[0][0]))
    return [
        {
            "start": _format_utc_z(start_utc),
            "end": _format_utc_z(end_utc),
            "value": value,
        }
        for (start_utc, end_utc), (_, _, value) in ordered
    ]


def _station_base(spec: StationSpec) -> dict[str, Any]:
    return {
        "id": spec.series_id,
        "station_id": spec.station_id,
        "variable": spec.variable,
        "variable_label": spec.variable_label,
        "name": spec.name,
        "coords": [spec.coords[0], spec.coords[1]],
        "unit": spec.unit_abrev,
        "max_age_minutes": spec.max_age_minutes,
        "source": {
            "name": "INA Alerta A5",
            "url": INA_A5_HOME_URL,
            "credit": spec.credit,
            "credit_full": spec.credit_full,
        },
    }


def hourly_delta_cm(series: list[dict[str, Any]], status: str) -> float | None:
    """Cambio neto en la serie validada, ordenada y sin duplicados."""
    if status != "fresh" or not series:
        return None
    last = series[-1]
    previous = datetime.fromisoformat(last["end"].replace("Z", "+00:00"))
    target = previous - timedelta(hours=1)
    for point in reversed(series[:-1]):
        current = datetime.fromisoformat(point["end"].replace("Z", "+00:00"))
        if current < target or not timedelta(0) < previous - current <= timedelta(minutes=15):
            return None
        if current == target:
            return round((last["value"] - point["value"]) * 100, 1) or 0.0
        previous = current
    return None


def _level_comparison(payload: dict[str, Any], latest: dict[str, Any], status: str) -> str:
    """Comparación experimental al generar la respuesta, sin emitir avisos."""
    if status != "fresh":
        return "unknown"
    threshold = payload["estacion"].get("nivel_alerta")
    # Sólo el valor revisado para estación 85. Si cambia, requiere revisión.
    if threshold != 3.3:
        return "unknown"
    return "at_or_above" if latest["value"] >= threshold else "below"


def _build_station_result(
    spec: StationSpec,
    payload: Any | None,
    now_utc: datetime,
) -> dict[str, Any]:
    base = _station_base(spec)
    if spec.series_id == 85:
        base["level_comparison_at_generation"] = "unknown"
    observaciones = _validate_metadata(payload, spec)
    if observaciones is None:
        return {**base, "status": "unavailable", "latest": None, "series": []}

    series = _extract_series(observaciones, spec, now_utc)
    if not series:
        return {**base, "status": "unavailable", "latest": None, "series": []}

    latest = series[-1]
    latest_end = _parse_aware_utc(latest["end"])
    assert latest_end is not None
    age = now_utc - latest_end
    status: Literal["fresh", "stale"] = (
        "fresh" if age <= timedelta(minutes=spec.max_age_minutes) else "stale"
    )
    if spec.variable == "level":
        base["hourly_delta_cm"] = hourly_delta_cm(series, status)
    if spec.series_id == 85:
        base["level_comparison_at_generation"] = _level_comparison(payload, latest, status)
    return {
        **base,
        "status": status,
        "latest": latest,
        "series": series,
    }


def _create_http_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        timeout=httpx.Timeout(UPSTREAM_TIMEOUT_SECONDS),
        headers={
            "Accept": "application/json",
            "User-Agent": "VigIA-Hidro/0.1",
        },
    )


async def _fetch_station_payload(
    client: httpx.AsyncClient,
    spec: StationSpec,
    timestart: str,
    timeend: str,
) -> Any | None:
    url = INA_A5_SERIES_URL.format(series_id=spec.series_id)
    params = {
        "timestart": timestart,
        "timeend": timeend,
        "format": "json",
    }

    async def _request() -> Any:
        resp = await client.get(url, params=params)
        resp.raise_for_status()
        return resp.json()

    try:
        return await asyncio.wait_for(_request(), timeout=UPSTREAM_TIMEOUT_SECONDS)
    except (asyncio.TimeoutError, httpx.HTTPError, ValueError):
        return None


async def fetch_hydro_payload() -> dict[str, Any]:
    now_utc = _utc_now()
    timestart = _format_utc_z(now_utc - timedelta(hours=LOOKBACK_HOURS))
    timeend = _format_utc_z(now_utc)

    async with _create_http_client() as client:
        raw_results = await asyncio.gather(
            *(
                _fetch_station_payload(client, spec, timestart, timeend)
                for spec in STATIONS
            ),
            return_exceptions=True,
        )

    stations_out: list[dict[str, Any]] = []
    for spec, raw in zip(STATIONS, raw_results):
        payload = None if isinstance(raw, BaseException) else raw
        stations_out.append(_build_station_result(spec, payload, now_utc))

    return {
        "generated_at": timeend,
        "reference_notice": REFERENCE_NOTICE,
        "freshness_criteria_minutes": {
            "level": 60,
            "rain": 120,
        },
        "stations": stations_out,
    }


def _remaining_ttl(payload: dict[str, Any], elapsed: float) -> int:
    ttl = CACHE_TTL_SECONDS - elapsed
    now = _utc_now()
    for station in payload["stations"]:
        if station["status"] == "unavailable":
            return 0
        if station["status"] == "fresh":
            end = _parse_aware_utc(station["latest"]["end"])
            if end is None:
                return 0
            ttl = min(ttl, station["max_age_minutes"] * 60 - (now - end).total_seconds())
    return max(0, int(ttl))


@router.get("/api/v1/hydro")
async def get_hydro(response: Response) -> dict[str, Any]:
    global _HYDRO_CACHE
    ttl = 0
    if _HYDRO_CACHE is not None:
        cached_at, payload = _HYDRO_CACHE
        ttl = _remaining_ttl(payload, time.monotonic() - cached_at)
    if not ttl:
        payload = await fetch_hydro_payload()
        ttl = _remaining_ttl(payload, 0)
        _HYDRO_CACHE = (time.monotonic(), payload) if ttl else None

    response.headers["Cache-Control"] = (
        f"public, max-age=0, s-maxage={ttl}, must-revalidate" if ttl else "no-store"
    )
    # El resultado experimental nunca se expone por HTTP.
    public = []
    for station in payload["stations"]:
        item = station.copy()
        item.pop("level_comparison_at_generation", None)
        public.append(item)
    return {**payload, "stations": public}
