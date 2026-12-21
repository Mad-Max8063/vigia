import re
import time
from typing import Any, Dict, List, Optional

import httpx

AWC_METAR_URL = "https://aviationweather.gov/api/data/metar"
STATION_IDS = ["SADM", "SADP", "SABE", "SAEZ"]

ZONE_STATIONS: Dict[str, List[str]] = {
    "AMBA_OESTE": ["SADM", "SADP"],
    "AEP": ["SABE"],
    "EZE": ["SAEZ"],
    "CABA_NORTE": ["SABE"],
}

STATION_LABELS: Dict[str, str] = {
    "SADM": "Morón (SADM)",
    "SADP": "El Palomar (SADP)",
    "SABE": "Aeroparque (SABE)",
    "SAEZ": "Ezeiza (SAEZ)",
}

METAR_CACHE_TTL = 120  # 2 minutos
_METAR_CACHE: Dict[str, Any] = {
    "timestamp": 0.0,
    "by_icao": {},
}


def _parse_wx_tokens(wx_str: str, raw_ob: str) -> tuple[str, bool, bool]:
    """Interpreta códigos meteorológicos METAR (wxString o rawOb) en español."""
    text = f" {wx_str} ".upper()
    if not wx_str.strip() and raw_ob:
        # Extraer códigos de fenómeno si wxString vino vacío pero están en el raw
        m = re.findall(
            r"\b(?:VC)?[+-]?(?:TS(?:RA|GR|GS|SHRA)?|SHRA|RA|DZ|GR|GS|SQ|FG|BR|HZ)\b",
            raw_ob.upper(),
        )
        if m:
            text = " " + " ".join(m) + " "

    has_ts = bool(re.search(r"\b(?:VC)?[+-]?TS", text))
    has_hail = bool(re.search(r"\b(?:VC)?[+-]?(?:TS)?G[RS]\b", text))
    has_heavy_rain = bool(re.search(r"\+(?:TS|SH)?RA\b", text))
    has_rain = bool(re.search(r"\b(?:VC)?[+-]?(?:TS|SH)?RA\b", text))
    has_drizzle = bool(re.search(r"\b[+-]?DZ\b", text))
    has_vcts = "VCTS" in text
    has_fog = bool(re.search(r"\b(?:FG|BR)\b", text))
    has_sq = bool(re.search(r"\bSQ\b", text))

    is_raining = has_rain or has_drizzle or has_heavy_rain

    if has_ts and has_hail:
        return "Tormenta eléctrica con granizo", True, True
    if has_ts and has_heavy_rain:
        return "Tormenta eléctrica con lluvia fuerte", True, True
    if has_ts and has_rain:
        return "Tormenta eléctrica con lluvia", True, True
    if has_vcts:
        return "Tormenta en cercanías (VCTS)", is_raining, True
    if has_ts:
        return "Tormenta eléctrica reportada", is_raining, True
    if has_sq:
        return "Turbonada / ráfagas severas", is_raining, True
    if has_heavy_rain:
        return "Lluvia fuerte", True, False
    if has_rain:
        return "Lluvia activa", True, False
    if has_drizzle:
        return "Llovizna activa", True, False
    if has_fog:
        return "Niebla / neblina", False, False
    return "Sin precipitación reportada", False, False


def _parse_visib_km(raw_visib: Any) -> Optional[float]:
    if raw_visib is None:
        return None
    s = str(raw_visib).strip().replace("+", "")
    try:
        miles = float(s)
        return round(min(10.0, miles * 1.60934), 1)
    except ValueError:
        return None


def _normalize_metar_entry(item: Dict[str, Any]) -> Dict[str, Any]:
    icao = str(item.get("icaoId") or "").upper()
    wx_str = str(item.get("wxString") or "").strip()
    raw_ob = str(item.get("rawOb") or "").strip()
    wx_label, is_raining, has_ts = _parse_wx_tokens(wx_str, raw_ob)

    wspd_kt = item.get("wspd")
    wgst_kt = item.get("wgst")
    wind_kmh = int(round(float(wspd_kt) * 1.852)) if isinstance(wspd_kt, (int, float)) else None
    gusts_kmh = int(round(float(wgst_kt) * 1.852)) if isinstance(wgst_kt, (int, float)) else None

    temp_val = item.get("temp")
    temp_c = round(float(temp_val), 1) if isinstance(temp_val, (int, float)) else None

    altim_val = item.get("altim")
    pressure_hpa = round(float(altim_val), 1) if isinstance(altim_val, (int, float)) else None

    return {
        "station_id": icao,
        "station_name": STATION_LABELS.get(icao, str(item.get("name") or icao)),
        "report_time": item.get("reportTime") or "",
        "temp_c": temp_c,
        "pressure_hpa": pressure_hpa,
        "wind_kmh": wind_kmh,
        "gusts_kmh": gusts_kmh,
        "visibility_km": _parse_visib_km(item.get("visib")),
        "wx_code": wx_str or None,
        "wx_label": wx_label,
        "is_raining": is_raining,
        "has_thunderstorm": has_ts,
        "flight_category": item.get("fltCat") or None,
        "raw_metar": raw_ob,
    }


async def _fetch_all_amba_metars(
    client: httpx.AsyncClient, force_refresh: bool = False
) -> Dict[str, Dict[str, Any]]:
    now = time.monotonic()
    if (
        not force_refresh
        and _METAR_CACHE["by_icao"]
        and (now - _METAR_CACHE["timestamp"]) < METAR_CACHE_TTL
    ):
        return _METAR_CACHE["by_icao"]

    try:
        resp = await client.get(
            AWC_METAR_URL,
            params={"ids": ",".join(STATION_IDS), "format": "json"},
            headers={"User-Agent": "VigIA/1.0 (https://vigia-dashboard-two.vercel.app)"},
            timeout=6.0,
        )
        resp.raise_for_status()
        data = resp.json()
        if isinstance(data, list) and data:
            by_icao: Dict[str, Dict[str, Any]] = {}
            for item in data:
                if isinstance(item, dict) and item.get("icaoId"):
                    norm = _normalize_metar_entry(item)
                    by_icao[norm["station_id"]] = norm
            if by_icao:
                _METAR_CACHE["by_icao"] = by_icao
                _METAR_CACHE["timestamp"] = now
                return by_icao
    except (httpx.HTTPError, ValueError):
        pass

    return _METAR_CACHE["by_icao"]


async def get_metar_for_zone(
    client: httpx.AsyncClient,
    zone_id: str,
    force_refresh: bool = False,
) -> Optional[Dict[str, Any]]:
    """Devuelve la observación METAR más cercana a la zona (verdad de terreno)."""
    by_icao = await _fetch_all_amba_metars(client, force_refresh=force_refresh)
    if not by_icao:
        return None

    preferred = ZONE_STATIONS.get(zone_id, ["SADM", "SADP", "SABE"])
    for icao in preferred:
        if icao in by_icao:
            return by_icao[icao]

    # Fallback a cualquier estación AMBA disponible
    for icao in STATION_IDS:
        if icao in by_icao:
            return by_icao[icao]
    return None
