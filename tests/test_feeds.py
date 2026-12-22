import unittest
from datetime import datetime, timezone, timedelta
from unittest.mock import patch

import httpx

from backend import lightning as glm
from backend.osint_feeds import camera


class Feeds(unittest.IsolatedAsyncioTestCase):
    def test_empty_glm_granule(self):
        import io
        with io.BytesIO() as buf:
            with glm.h5py.File(buf, "w") as ds:
                ds.attrs["time_coverage_start"] = self.now.isoformat()
                ds.attrs["time_coverage_end"] = (self.now + glm.STEP).isoformat()
                for key in ("flash_lat", "flash_lon", "flash_quality_flag"):
                    ds[key] = []
            self.assertEqual(glm.read_granule(buf.getvalue(), self.now), [])

    async def asyncSetUp(self):
        self.now = datetime(2026, 12, 22, 0, 3, tzinfo=timezone.utc)
        self.times = [self.now - i * glm.STEP for i in range(1, 46)]
        self.files = {t: str(i) for i, t in enumerate(self.times)}
        self.enterContext(patch.dict(glm._cache, clear=True))

        async def hour(client, when):
            return {t: k for t, k in self.files.items() if t.hour == when.hour}

        self.enterContext(patch.object(glm, "list_hour", hour))
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.MockTransport(lambda r: httpx.Response(200, content=b"test"))))

    async def collect(self, points):
        with patch.object(glm, "read_granule", return_value=points):
            return await glm.collect(self.client, -34.6, -58.4, self.now)

    async def test_midnight_and_distance(self):
        d = await self.collect([(-34.8, -58.4), (-35, -58.4)])
        self.assertEqual(d["flashes"], 45)
        self.assertEqual(d["valid_files"], 45)
        self.assertEqual(d["start"], "2026-12-21T23:48:00+00:00")
        self.assertTrue(all(p == [-34.8, -58.4] for p in d["points"]))

    async def test_one_gap_is_not_zero(self):
        self.files.pop(self.times[7])
        d = await self.collect([])
        self.assertEqual((d["status"], d["valid_files"], d["flashes"]), ("partial", 44, None))

    async def test_measured_zero(self):
        d = await self.collect([])
        self.assertEqual((d["status"], d["flashes"]), ("complete", 0))

    async def test_stale_data(self):
        self.now += timedelta(minutes=6)
        self.assertIsNone((await self.collect([]))["flashes"])

    async def test_timeout(self):
        with patch.object(glm, "collect", side_effect=httpx.ReadTimeout("test")):
            d = await glm.lightning(self.client, -34.6, -58.4)
            self.assertEqual((d["status"], d["flashes"]), ("unavailable", None))

    async def test_camera_validation(self):
        for data, status in [
            ({"success": True, "isLive": False}, "offline"),
            ({"success": True, "isLive": True, "videoId": "https://example.com"}, "unverified"),
            ({"success": True, "isLive": True, "videoId": "abcdefghijk"}, "live_reported"),
            (None, "unverified"),
        ]:
            async with httpx.AsyncClient(transport=httpx.MockTransport(
                    lambda r: httpx.Response(200, json=data))) as c:
                pin = await camera(c, "ombu", "Acassuso", [-34.48, -58.48], "Ombú", "")
                self.assertEqual(pin["status"], status)
                if status != "live_reported":
                    self.assertIsNone(pin["video_id"])
