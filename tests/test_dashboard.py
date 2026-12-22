import os
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch, AsyncMock

from fastapi.testclient import TestClient

from backend import server
from backend.analog_engine import build_live_vector, summarize_analogs


def fixture():
    now = datetime.now(timezone(timedelta(hours=-3))).replace(minute=0, second=0, microsecond=0)
    times = [(now + timedelta(hours=i)).strftime("%Y-%m-%dT%H:%M") for i in range(-72, 6)]
    return {"current": {"temperature_2m": 22, "relative_humidity_2m": 78,
                        "wind_gusts_10m": 85, "precipitation": 0},
            "hourly": {"time": times, "surface_pressure": [1012] * 69 + [1010, 1009, 1008, 1007] + [995] * 5,
                       "precipitation": [1] * 73 + [100] * 5}}


class Dashboard(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(server.app)
        server._DASHBOARD_CACHE.clear()
        self.addCleanup(server._DASHBOARD_CACHE.clear)
        self.enterContext(patch.dict(os.environ, REPORT_ADMIN_KEY="local-test", CRON_SECRET="local-test"))
        self.model = fixture()
        self.predict = self.enterContext(patch.object(server, "predict_suspensions_from_analogs"))
        self.predict.return_value = summarize_analogs([
            (1, 1, "flight", "delay", 10, "observed", 1),
            (2, 1, "football", "full_suspension", 15, "era5_bootstrap", 2)])
        async def weather(client, lat, lon, model):
            gust = {"gfs_seamless": 25, "icon_seamless": 55}.get(model, 85)
            return {**self.model, "current": {**self.model["current"], "wind_gusts_10m": gust}}
        self.enterContext(patch.object(server, "fetch_open_meteo_model", weather))
        for name, value in {
            "fetch_air_quality": {"current": {"pm2_5": 28}}, "fetch_open_meteo_nowcast": {},
            "get_metar_for_zone": None, "generate_tactical_analysis": None,
            "get_alert_for_coord": {"level": "green", "source": "fallback", "label": "SMN NO VERIFICADO",
                                    "title": "Verificar", "summary": "Sin verificar", "valid_until": ""},
            "get_osint_layers": {"lightning": {"flashes": None}, "cameras": [], "checked_at": None},
        }.items():
            self.enterContext(patch.object(server, name, AsyncMock(return_value=value)))

    def dashboard(self, zone="AEP"):
        res = self.client.get("/api/v1/dashboard", params={"zone": zone, "refresh": "true"})
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()

    def test_all_zones(self):
        for zone in server.ZONES:
            data = self.dashboard(zone)
            self.assertEqual(data["zone"]["id"], zone)
            self.assertEqual(data["critical_variables"]["pressure_delta_3h"]["value"], -3)
            self.assertEqual(data["critical_variables"]["rain_accum_72h"]["value"], 72)
            self.assertEqual(len(data["forecast_next_6h"]), 6)
            consensus = data["multi_model_consensus"]
            self.assertEqual(consensus["confidence_pct"], 52)
            self.assertEqual([m["agreement"] for m in consensus["models"]], ["low", "low", "high"])
            self.assertEqual([p["source_type"] for p in data["suspension_predictions"]],
                             ["observed_analogs", "bootstrap_rules", "insufficient_data"])

    def test_public_refresh_respects_cache(self):
        with patch.dict(os.environ, VERCEL_ENV="production"):
            self.dashboard()
            self.dashboard()
            self.predict.assert_called_once()

    def test_degraded(self):
        self.predict.side_effect = RuntimeError("offline test")
        for item in self.dashboard()["suspension_predictions"]:
            self.assertEqual(item["source_type"], "live_heuristic")
            self.assertIsNone(item["lead_time_min"])
            self.assertIsNone(item["probability_pct"])

    def test_unknown_zone_and_missing_observations(self):
        self.assertEqual(self.client.get("/api/v1/dashboard?zone=bad").status_code, 422)
        data = self.dashboard()
        self.assertNotIn("max_dbz", data["map_layers"]["radar_live"])
        self.assertIsNone(data["critical_variables"]["air_quality_visibility"]["visibility_km"])

    def test_cron_partial_and_retry(self):
        self.model["current"].update(surface_pressure=1012, wind_speed_10m=15, wind_direction_10m=90)
        url = "/api/v1/cron/snapshot"
        headers = {"Authorization": "Bearer local-test"}
        with patch.object(server.psycopg, "connect") as connect, patch.object(server, "register_vector"), \
                patch.object(server, "fetch_open_meteo_model", side_effect=[ValueError()] + [self.model]*7):
            cur = connect.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
            cur.fetchone.side_effect = [None]*4 + [(1,)]*3
            first = self.client.get(url, headers=headers)
            self.assertEqual(first.status_code, 503)
            self.assertEqual(len(first.json()["saved_zones"]), 3)
            self.assertEqual(self.client.get(url, headers=headers).status_code, 200)
            inserts = [c for c in cur.execute.call_args_list if "INSERT INTO" in c.args[0]]
            self.assertEqual(len(inserts), 4)

    def test_gap(self):
        self.model["hourly"]["surface_pressure"][71] = None
        data = self.dashboard()
        self.assertIsNone(data["critical_variables"]["pressure_delta_3h"]["value"])
        self.predict.assert_not_called()

    def test_vectors(self):
        for zone in server.ZONES:
            def vector(pm, visibility):
                return build_live_vector(zone, 22, 60, 1012, -2, 10, 65, 270, 2, 4, 40,
                                         0, pm, visibility, datetime(2026, 8, 1))
            self.assertEqual(len(vector(12, 10000)), 16)
            self.assertEqual(vector(12, 10000), vector(99, 800))

    def test_report_guardrails(self):
        headers = {"X-Admin-Key": "local-test"}
        payload = {"zone": "AEP", "activity_type": "flight", "severity": "delay"}
        url = "/api/v1/report-outcome"
        with patch.object(server.psycopg, "connect") as connect:
            for date in (None, "2025-01-01T12:00", "2099-01-01T12:00Z"):
                payload["observed_at"] = date
                self.assertEqual(self.client.post(url, headers=headers, json=payload).status_code, 422)
            payload["observed_at"] = "2025-01-01T12:00Z"
            self.assertEqual(self.client.post(url, json=payload).status_code, 401)
            connect.assert_not_called()
            cur = connect.return_value.__enter__.return_value.cursor.return_value.__enter__.return_value
            cur.fetchone.return_value = None
            self.assertEqual(self.client.post(url, headers=headers, json=payload).status_code, 404)
            self.assertEqual(cur.execute.call_count, 1)

    def test_preview_never_writes(self):
        with patch.dict(os.environ, VERCEL_ENV="preview"), patch.object(server.psycopg, "connect") as db:
            res = self.client.get("/api/v1/cron/snapshot", headers={"Authorization": "Bearer local-test"})
            self.assertEqual(res.status_code, 403)
            res = self.client.post("/api/v1/report-outcome", headers={"X-Admin-Key": "local-test"},
                                   json={"zone": "AEP", "severity": "delay", "activity_type": "flight",
                                         "observed_at": "2025-01-01T12:00Z"})
            self.assertEqual(res.status_code, 403)
            db.assert_not_called()

    def test_production_cron_requires_secret(self):
        with patch.dict(os.environ, VERCEL_ENV="production", CRON_SECRET=""):
            self.assertEqual(self.client.get("/api/v1/cron/snapshot").status_code, 503)

    def test_invalid_cap_does_not_claim_official_clear(self):
        import asyncio
        import httpx
        from backend import smn_cap
        async def check():
            for content in ("<html/>", "<rss/>", "bad xml", "<alert><info><severity>Severe</severity></info></alert>"):
                transport = httpx.MockTransport(lambda req: httpx.Response(200, text=content))
                async with httpx.AsyncClient(transport=transport) as client:
                    with patch.dict(smn_cap._CACHE, timestamp=1, alerts=[]):
                        result = await smn_cap.get_alert_for_coord(client, -34.5, -58.4)
                        self.assertEqual(result["label"], "SMN NO VERIFICADO")
        asyncio.run(check())
