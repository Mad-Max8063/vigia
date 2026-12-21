import os
import time
from typing import Any, Dict, List
import httpx
from dotenv import load_dotenv

load_dotenv()

CACHE_TTL = 120  # 2 minutos por zona
_OSINT_CACHE: Dict[str, Dict[str, Any]] = {}

# Opcional: URL de un endpoint público de cámaras / rayos sacado de DATA_SOURCES.md
OSINT_CAMERAS_URL = os.getenv("OSINT_CAMERAS_URL", "")
OSINT_LIGHTNING_URL = os.getenv("OSINT_LIGHTNING_URL", "")


def _default_cameras(max_rain: float, vis_km: float) -> List[Dict[str, Any]]:
    return [
        {
            "id": "CAM-04",
            "name": "Morón",
            "coords": [-34.653, -58.62],
            "status": "rain_detected" if max_rain > 2 else "clear",
            "visibility_km": vis_km,
            "caption": (
                "Precipitación activa detectada en el sector oeste."
                if max_rain > 2
                else "Sin lluvia activa en el punto de observación."
            ),
        },
        {
            "id": "CAM-11",
            "name": "Aeroparque",
            "coords": [-34.559, -58.416],
            "status": "low_ceiling" if max_rain > 5 else "clear",
            "visibility_km": vis_km,
            "caption": (
                "Techo bajo y reducción de visibilidad sobre cabecera."
                if max_rain > 5
                else "Visibilidad operativa normal."
            ),
        },
    ]


async def get_osint_layers(
    client: httpx.AsyncClient,
    lat: float,
    lon: float,
    max_rain: float,
    vis_km: float,
    force_refresh: bool = False,
) -> Dict[str, Any]:
    cache_key = f"{lat:.3f},{lon:.3f}"
    now = time.time()
    cached = _OSINT_CACHE.get(cache_key)
    if (
        not force_refresh
        and cached
        and (now - cached["timestamp"]) < CACHE_TTL
        and cached["cameras"]
    ):
        return {
            "lightning_30km": cached["lightning_30km"],
            "cameras": cached["cameras"],
        }

    strikes = 0
    cameras = _default_cameras(max_rain, vis_km)

    # Hook para feed real de rayos cuando definas OSINT_LIGHTNING_URL en .env
    if OSINT_LIGHTNING_URL:
        try:
            resp = await client.get(
                OSINT_LIGHTNING_URL,
                params={"lat": lat, "lon": lon, "radius_km": 30},
                timeout=6.0,
            )
            resp.raise_for_status()
            payload = resp.json()
            strikes = int(payload.get("count", 0))
        except httpx.HTTPError:
            pass

    # Hook para feed real de cámaras cuando definas OSINT_CAMERAS_URL en .env
    if OSINT_CAMERAS_URL:
        try:
            resp = await client.get(
                OSINT_CAMERAS_URL,
                params={"lat": lat, "lon": lon, "radius_km": 40},
                timeout=6.0,
            )
            resp.raise_for_status()
            data = resp.json()
            if isinstance(data, list) and data:
                cameras = data[:10]
        except httpx.HTTPError:
            pass

    _OSINT_CACHE[cache_key] = {
        "timestamp": now,
        "lightning_30km": strikes,
        "cameras": cameras,
    }

    return {"lightning_30km": strikes, "cameras": cameras}
