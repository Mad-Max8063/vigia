"""Free public weather layers. No inferred camera observations."""
import asyncio
from datetime import datetime, timezone
import re

import httpx

from backend.lightning import lightning


async def camera(client, site, name, coords, provider, url):
    pin = {"id": site, "name": name, "coords": coords, "provider": provider,
           "url": url, "status": "unverified", "video_id": None}
    try:
        if site == "ombu":
            r = await client.get("https://escuelaombu.com.ar/api/camara.php", timeout=4)
            r.raise_for_status()
            data = r.json()
            if data.get("success") is not True:
                return pin
            if data.get("isLive") is False:
                return {**pin, "status": "offline"}
            video = data.get("videoId")
            if data.get("isLive") is True and isinstance(video, str) and re.fullmatch(r"[\w-]{11}", video, re.ASCII):
                return {**pin, "status": "live_reported", "video_id": video}
        else:
            # oEmbed only verifies the public player, not live transmission.
            video = "1aEodCn83mI"
            r = await client.get("https://www.youtube.com/oembed", params={
                "url": "https://www.youtube.com/watch?v=" + video, "format": "json"
            }, timeout=4)
            r.raise_for_status()
            if r.json().get("author_name", "").upper() == "ARGENTINA NEWS":
                return {**pin, "status": "player", "video_id": video}
    except (httpx.HTTPError, ValueError, AttributeError, TypeError):
        pass
    return pin


async def get_osint_layers(client, lat, lon):
    # Public viewpoints, approximate coordinates. Never proxy the video.
    flashes, obelisco, ombu = await asyncio.gather(
        lightning(client, lat, lon),
        camera(client, "obelisco", "Obelisco", [-34.6037, -58.3816],
               "Argentina News", "https://www.youtube.com/@ArgentinaNewsTV/live"),
        camera(client, "ombu", "Acassuso", [-34.479, -58.483],
               "Escuela Ombú", "https://escuelaombu.com.ar/camara/"),
    )
    return {"lightning": flashes, "cameras": [obelisco, ombu],
            "checked_at": datetime.now(timezone.utc).isoformat()}
