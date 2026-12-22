import os
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone, timedelta
from typing import Dict, Any, List, Optional, Tuple

import httpx
from dotenv import load_dotenv

load_dotenv()

# Configurar la URL real del feed CAP del SMN en .env si difiere
SMN_CAP_FEED_URL = os.getenv(
    "SMN_CAP_FEED_URL",
    "https://www.smn.gob.ar/sites/default/files/alerts/feed.xml",
)

CACHE_TTL_SECONDS = 300  # 5 minutos
_CACHE: Dict[str, Any] = {
    "timestamp": 0.0,
    "alerts": [],
}

# Prioridad de severidad para mostrar siempre la más grave si se superponen
LEVEL_RANK = {"green": 0, "yellow": 1, "orange": 2, "red": 3}

LEVEL_LABELS = {
    "green": "SIN ALERTAS",
    "yellow": "ALERTA AMARILLA",
    "orange": "ALERTA NARANJA",
    "red": "ALERTA ROJA",
}


def _strip_ns(tag: str) -> str:
    """Elimina el namespace XML de una etiqueta."""
    return tag.split("}", 1)[-1] if "}" in tag else tag


def _parse_polygon(polygon_str: str) -> List[Tuple[float, float]]:
    """Convierte un string CAP 'lat,lon lat,lon ...' en una lista de tuplas."""
    pts: List[Tuple[float, float]] = []
    for pair in polygon_str.strip().split():
        parts = pair.split(",")
        if len(parts) == 2:
            try:
                pts.append((float(parts[0]), float(parts[1])))
            except ValueError:
                continue
    return pts


def _point_in_polygon(lat: float, lon: float, polygon: List[Tuple[float, float]]) -> bool:
    """Algoritmo ray-casting simple para validar si (lat, lon) está dentro del polígono."""
    n = len(polygon)
    if n < 3:
        return False
    inside = False
    j = n - 1
    for i in range(n):
        lat_i, lon_i = polygon[i]
        lat_j, lon_j = polygon[j]
        intersects = ((lon_i > lon) != (lon_j > lon)) and (
            lat < (lat_j - lat_i) * (lon - lon_i) / ((lon_j - lon_i) or 1e-12) + lat_i
        )
        if intersects:
            inside = not inside
        j = i
    return inside


def _map_cap_level(severity: str, event: str = "", headline: str = "") -> str:
    """Traduce severity/título CAP a los niveles de semáforo de VigIA."""
    text = f"{severity} {event} {headline}".lower()
    if "extreme" in text or "roja" in text:
        return "red"
    if "severe" in text or "naranja" in text:
        return "orange"
    if "moderate" in text or "amarilla" in text:
        return "yellow"
    return "green"


def _format_valid_until(expires_iso: Optional[str]) -> str:
    if not expires_iso:
        return ""
    try:
        dt = datetime.fromisoformat(expires_iso.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            return ""
        dt = dt.astimezone(timezone(timedelta(hours=-3)))
        return f"{dt.hour:02d}:{dt.minute:02d} hs"
    except ValueError:
        return ""


def _stamp(value):
    try:
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return date.timestamp() if date.tzinfo else None
    except (ValueError, OverflowError):
        return None


def _parse_cap_xml(xml_text: str) -> List[Dict[str, Any]]:
    """Extrae alertas CAP desde un XML directo o un feed RSS/Atom que las envuelva."""
    alerts: List[Dict[str, Any]] = []
    root = ET.fromstring(xml_text)
    if _strip_ns(root.tag) not in {"alert", "feed", "rss"}:
        raise ET.ParseError("Unexpected CAP document")
    if not any(_strip_ns(node.tag) == "info" for node in root.iter()):
        raise ET.ParseError("No embedded CAP information")

    parents = {child: parent for parent in root.iter() for child in parent}
    for elem in root.iter():
        if _strip_ns(elem.tag) != "info":
            continue

        parent = parents[elem]
        meta = {_strip_ns(n.tag): (n.text or "").strip() for n in parent}
        fields = {_strip_ns(n.tag): (n.text or "").strip() for n in elem}
        issued = _stamp(meta.get("sent", ""))
        begins = _stamp(fields.get("onset") or fields.get("effective") or meta.get("sent", ""))
        ends = _stamp(fields.get("expires", ""))
        if (_strip_ns(parent.tag) != "alert" or meta.get("status") != "Actual"
                or meta.get("msgType") not in ("Alert", "Update")
                or meta.get("scope") != "Public" or not meta.get("identifier")
                or not issued or not begins or not ends
                or not max(issued, begins) <= time.time() < ends):
            raise ET.ParseError("Unverified CAP metadata or validity")
        event = ""
        headline = ""
        description = ""
        severity = ""
        expires = ""
        polygons: List[List[Tuple[float, float]]] = []

        for child in elem:
            tag = _strip_ns(child.tag)
            text = (child.text or "").strip()
            if tag == "event":
                event = text
            elif tag == "headline":
                headline = text
            elif tag == "description":
                description = text
            elif tag == "severity":
                severity = text
            elif tag == "expires":
                expires = text
            elif tag == "area":
                for area_child in child:
                    if _strip_ns(area_child.tag) == "polygon" and area_child.text:
                        poly = _parse_polygon(area_child.text)
                        if poly:
                            polygons.append(poly)

        level = _map_cap_level(severity, event, headline)
        if level != "green" and not any(len(poly) >= 3 for poly in polygons):
            raise ET.ParseError("Missing CAP coverage")
        if level != "green":
            alerts.append({
                "identifier": meta["identifier"],
                "issued_at": issued,
                "expires_at": ends,
                "level": level,
                "label": LEVEL_LABELS[level],
                "title": event or headline or "Alerta meteorológica",
                "valid_until": _format_valid_until(expires),
                "summary": description or headline or "Alerta oficial emitida vía feed CAP.",
                "polygons": polygons,
            })
    return alerts


async def fetch_active_cap_alerts(client: httpx.AsyncClient) -> List[Dict[str, Any]]:
    """Obtiene las alertas CAP activas usando caché en memoria de 5 minutos."""
    now = time.time()
    if now - _CACHE["timestamp"] < CACHE_TTL_SECONDS:
        return _CACHE["alerts"]

    try:
        resp = await client.get(SMN_CAP_FEED_URL, timeout=8.0, follow_redirects=True)
        resp.raise_for_status()
        parsed = _parse_cap_xml(resp.text)
        _CACHE["alerts"] = parsed
        _CACHE["timestamp"] = now
        return parsed
    except (httpx.HTTPError, ET.ParseError):
        _CACHE.update(timestamp=0.0, alerts=[])
        return []


async def get_alert_for_coord(
    client: httpx.AsyncClient,
    lat: float,
    lon: float,
    fallback_level: str = "green",
    fallback_summary: str = "Sin alertas oficiales activas para la zona seleccionada.",
) -> Dict[str, Any]:
    """Devuelve la alerta de mayor severidad cuyo polígono contenga (lat, lon).

    Si el feed CAP del SMN no responde o no está disponible, nunca informa
    un falso 'SIN ALERTAS' oficial: marca la lectura como no verificada y
    adjunta el enlace directo a smn.gob.ar/alertas.
    """
    smn_url = "https://www.smn.gob.ar/alertas"
    feed_ok = False
    now = time.time()
    if now - _CACHE["timestamp"] < CACHE_TTL_SECONDS and _CACHE["timestamp"] > 0:
        alerts = _CACHE["alerts"]
        feed_ok = True
    else:
        alerts = await fetch_active_cap_alerts(client)
        feed_ok = _CACHE["timestamp"] > 0

    if any(a.get("expires_at", 0) <= time.time() for a in alerts):
        alerts, feed_ok = [], False
    matching = [
        a for a in alerts
        if any(_point_in_polygon(lat, lon, poly) for poly in a["polygons"])
    ]

    if matching:
        top = max(matching, key=lambda x: LEVEL_RANK.get(x["level"], 0))
        return {
            "identifier": top["identifier"],
            "issued_at": top["issued_at"],
            "expires_at": top["expires_at"],
            "level": top["level"],
            "label": top["label"],
            "title": top["title"],
            "valid_until": top["valid_until"],
            "summary": top["summary"],
            "source": "smn_cap",
            "official_url": smn_url,
        }

    if feed_ok:
        return {
            "level": "green",
            "label": "SIN COINCIDENCIAS CAP",
            "title": "Consultar SMN",
            "valid_until": "",
            "summary": "Ningún polígono del feed consultado abarca este punto. Verificá el mapa oficial.",
            "source": "smn_cap",
            "official_url": smn_url,
        }

    return {
        "level": "yellow" if fallback_level == "yellow" else "green",
        "label": "SMN NO VERIFICADO",
        "title": "Verificar smn.gob.ar/alertas",
        "valid_until": "En vivo",
        "summary": (
            "El feed CAP del SMN no respondió. No se puede confirmar si hay alertas "
            "o avisos a corto plazo vigentes — verificá directo en smn.gob.ar/alertas."
        ),
        "source": "fallback",
        "official_url": smn_url,
    }
