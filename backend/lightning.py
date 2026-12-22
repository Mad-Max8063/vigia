"""NOAA GLM LCFA. Optical flashes, not ground strikes."""
import asyncio
from datetime import datetime, timedelta, timezone
from io import BytesIO
import math
import re
import xml.etree.ElementTree as ET

import h5py
import httpx

BUCKET = "https://noaa-goes19.s3.amazonaws.com/"
STEP = timedelta(seconds=20)
FILES = 45
MAX_AGE = timedelta(minutes=5)
# Only keep AMBA coordinates in memory across requests.
_cache = {}


def read_granule(raw, start):
    with h5py.File(BytesIO(raw), "r") as ds:
        for field, expected in (("start", start), ("end", start + STEP)):
            stamp = ds.attrs["time_coverage_" + field]
            if isinstance(stamp, bytes):
                stamp = stamp.decode()
            actual = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            if abs((actual - expected).total_seconds()) > 0.5:
                raise ValueError("GLM coverage mismatch")
        lat, lon, flag = (ds[name][:] for name in ("flash_lat", "flash_lon", "flash_quality_flag"))
        if not (lat.shape == lon.shape == flag.shape) or (flag.size and not (flag == 0).any()):
            raise ValueError("No valid observations")
        keep = (flag == 0) & (lat > -36) & (lat < -33) & (lon > -60) & (lon < -57)
        return [(float(y), float(x)) for y, x in zip(lat[keep], lon[keep])]


def distance_km(lat, lon, y, x):
    a = math.sin(math.radians(y - lat) / 2) ** 2
    b = math.cos(math.radians(lat)) * math.cos(math.radians(y))
    return 12742 * math.asin(math.sqrt(a + b * math.sin(math.radians(x - lon) / 2) ** 2))


async def list_hour(client, hour):
    prefix = hour.strftime("GLM-L2-LCFA/%Y/%j/%H/")
    response = await client.get(BUCKET, params={"list-type": "2", "prefix": prefix}, timeout=4)
    response.raise_for_status()
    files = {}
    for node in ET.fromstring(response.content).findall("{*}Contents"):
        key = node.findtext("{*}Key", "")
        pattern = r"OR_GLM-L2-LCFA_G19_s([0-9]{13})[0-9]_e[0-9]{14}_c[0-9]{14}\.nc"
        match = re.fullmatch(re.escape(prefix) + pattern, key)
        if match and 0 < int(node.findtext("{*}Size", "0")) <= 8_000_000:
            start = datetime.strptime(match[1], "%Y%j%H%M%S").replace(tzinfo=timezone.utc)
            files[start] = key
    return files


def unavailable():
    return {"active": False, "source": "NOAA GOES-19 GLM", "status": "unavailable",
            "flashes": None, "points": [], "end": None, "start": None,
            "radius_km": 30, "expected_files": FILES, "valid_files": 0}


async def collect(client, lat, lon, now):
    hour = now.replace(minute=0, second=0, microsecond=0)
    files = await list_hour(client, hour)
    if now - hour < STEP * FILES + MAX_AGE:
        files.update(await list_hour(client, hour - timedelta(hours=1)))
    last = max(t for t in files if t + STEP <= now)
    if now - (last + STEP) > MAX_AGE:
        return unavailable()
    times = [last - STEP * i for i in range(FILES)]
    for old in list(_cache):
        if old < times[-1]:
            _cache.pop(old, None)
    slots = asyncio.Semaphore(8)

    async def fetch(t):
        if t not in files:
            return None
        key = files[t]
        async with slots:
            if t in _cache and _cache[t][0] == key:
                return _cache[t][1]
            try:
                res = await client.get(BUCKET + key, timeout=4)
                res.raise_for_status()
                points = await asyncio.to_thread(read_granule, res.content, t)
                _cache[t] = (key, points)
                return points
            except (httpx.HTTPError, ValueError, OSError, KeyError, RuntimeError):
                return None

    batches = await asyncio.gather(*(fetch(t) for t in times))
    valid = sum(batch is not None for batch in batches)
    points = [[round(y, 4), round(x, 4)] for batch in batches if batch for y, x in batch
              if distance_km(lat, lon, y, x) <= 30]
    return {**unavailable(), "active": valid > 0, "valid_files": valid,
            "status": "complete" if valid == FILES else "partial" if valid else "unavailable",
            "start": times[-1].isoformat(), "end": (last + STEP).isoformat(),
            "flashes": len(points) if valid == FILES else None, "points": points[:250]}


async def lightning(client, lat, lon):
    try:
        return await asyncio.wait_for(collect(client, lat, lon, datetime.now(timezone.utc)), timeout=8)
    except (httpx.HTTPError, ET.ParseError, ValueError, asyncio.TimeoutError):
        return unavailable()
