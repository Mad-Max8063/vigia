import asyncio
import json
import math
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from backend import hydro
from backend.server import app

URL = "/api/v1/hydro"
FIXED_NOW = datetime(2026, 12, 22, 15, 0, 0, tzinfo=timezone.utc)


def make_level_payload(observaciones: list[dict], **overrides) -> dict:
    payload = {
        "tipo": "puntual",
        "id": 85,
        "estacion": {
            "id": 85,
            "nombre": "Buenos Aires",
            "propietario": "PNA",
            "geom": {"type": "Point", "coordinates": [-58.399288, -34.56108]},
        },
        "var": {"id": 2, "nombre": "Altura hidrométrica"},
        "procedimiento": {"id": 1, "nombre": "medición directa"},
        "unidades": {"id": 11, "nombre": "metros", "abrev": "m"},
        "observaciones": observaciones,
    }
    payload.update(overrides)
    return payload


def make_rain_payload(observaciones: list[dict], **overrides) -> dict:
    payload = {
        "tipo": "puntual",
        "id": 33347,
        "estacion": {
            "id": 6512,
            "nombre": "INA - Ezeiza",
            "propietario": "RHN",
            "geom": {"type": "Point", "coordinates": [-58.520278, -34.797222]},
        },
        "var": {"id": 31, "nombre": "precipitación horaria"},
        "procedimiento": {"id": 1, "nombre": "medición directa"},
        "unidades": {"id": 9, "nombre": "milímetros", "abrev": "mm"},
        "observaciones": observaciones,
    }
    payload.update(overrides)
    return payload


def level_obs(ts: str, valor, *, timeupdate: str | None = None, **extra) -> dict:
    item = {
        "tipo": "puntual",
        "series_id": 85,
        "timestart": ts,
        "timeend": ts,
        "unit_id": None,
        "valor": valor,
    }
    if timeupdate is not None:
        item["timeupdate"] = timeupdate
    item.update(extra)
    return item


def rain_obs(start: str, end: str, valor, *, timeupdate: str | None = None, **extra) -> dict:
    item = {
        "tipo": "puntual",
        "series_id": 33347,
        "timestart": start,
        "timeend": end,
        "unit_id": None,
        "valor": valor,
    }
    if timeupdate is not None:
        item["timeupdate"] = timeupdate
    item.update(extra)
    return item


def client_factory_from_handler(handler):
    def _factory() -> httpx.AsyncClient:
        return httpx.AsyncClient(
            transport=httpx.MockTransport(handler),
            timeout=httpx.Timeout(hydro.UPSTREAM_TIMEOUT_SECONDS),
        )

    return _factory


class HydroTests(unittest.TestCase):
    def test_level_comparison_at_generation(self):
        for value, threshold, ts, expected in [
            (3.3, 3.3, "14:00", "at_or_above"),
            (3.299, 3.3, "14:50", "below"),
            (3.3, 3.3, "14:50", "at_or_above"),
            (3.4, 3.3, "14:50", "at_or_above"),
            (3.4, 3.3, "13:59", "unknown"),
            (3.4, None, "14:50", "unknown"),
            (3.4, 3.2, "14:50", "unknown"),
            (None, 3.3, "14:50", "unknown"),
        ]:
            with self.subTest(value=value, threshold=threshold, ts=ts):
                raw = make_level_payload([level_obs(f"2026-12-22T{ts}:00Z", value)])
                raw["estacion"]["nivel_alerta"] = threshold
                result = hydro._build_station_result(hydro.STATIONS[0], raw, FIXED_NOW)
                self.assertEqual(result["level_comparison_at_generation"], expected)
        rain = hydro._build_station_result(hydro.STATIONS[1], None, FIXED_NOW)
        self.assertNotIn("level_comparison_at_generation", rain)

    def test_hourly_trends(self):
        points = [{"end": (FIXED_NOW - timedelta(minutes=i)).isoformat(), "value": 1}
                  for i in (60, 45, 30, 15, 0)]
        for value, expected in [(1, 0), (1.125, 12.5), (0.77, -23)]:
            points[-1]["value"] = value
            self.assertEqual(hydro.hourly_delta_cm(points, "fresh"), expected)
        self.assertIsNone(hydro.hourly_delta_cm(points, "stale"))
        for invalid in [[], points[1:], points[:2]+points[3:], points[:2]+points[1:]]:
            self.assertIsNone(hydro.hourly_delta_cm(invalid, "fresh"))

    def setUp(self):
        hydro.reset_hydro_cache()
        self.client = TestClient(app)

    def tearDown(self):
        hydro.reset_hydro_cache()

    def test_fresh_both_stations_utc_params_zero_and_negative_level(self):
        seen_requests: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen_requests.append(request)
            if request.url.path.endswith("/36837"):
                obs = level_obs("2026-12-22T14:45:00Z", 0.04, series_id=36837)
                return httpx.Response(200, json=make_level_payload([obs], id=36837, estacion={"id": 7237}))
            if request.url.path.endswith("/85"):
                data = make_level_payload([
                    level_obs("2026-12-22T14:30:00.000Z", 0.614),
                    level_obs("2026-12-22T11:00:00-03:00", -0.35),  # 14:00Z, altura negativa válida
                    level_obs("2026-12-22T14:15:00Z", 0),  # 0 válido
                ])
                return httpx.Response(200, json=data)
            if request.url.path.endswith("/33347"):
                data = make_rain_payload([
                    rain_obs("2026-12-22T12:00:00Z", "2026-12-22T13:00:00Z", 0.25),
                    rain_obs("2026-12-22T13:00:00Z", "2026-12-22T14:00:00Z", 0),  # 0 mm válido
                    rain_obs("2026-12-22T14:00:00Z", "2026-12-22T15:00:00Z", None),
                ])
                return httpx.Response(200, json=data)
            return httpx.Response(404)

        with (
            patch("backend.hydro._utc_now", return_value=FIXED_NOW),
            patch("backend.hydro._create_http_client", side_effect=client_factory_from_handler(handler)),
        ):
            resp = self.client.get(URL)

        self.assertEqual(resp.status_code, 200)
        self.assertIn("s-maxage=900", resp.headers.get("cache-control", ""))

        # Verifica exactamente las dos consultas upstream en UTC ISO Z últimas 24h
        self.assertEqual(len(seen_requests), 3)
        paths = sorted(r.url.path for r in seen_requests)
        self.assertEqual(paths, ["/a5/obs/puntual/series/33347", "/a5/obs/puntual/series/36837", "/a5/obs/puntual/series/85"])
        for req in seen_requests:
            self.assertEqual(req.url.host, "alerta.ina.gob.ar")
            self.assertEqual(req.url.params.get("format"), "json")
            self.assertEqual(req.url.params.get("timestart"), "2026-12-21T15:00:00Z")
            self.assertEqual(req.url.params.get("timeend"), "2026-12-22T15:00:00Z")

        body = resp.json()
        self.assertEqual(body["generated_at"], "2026-12-22T15:00:00Z")
        stations = {s["id"]: s for s in body["stations"]}
        self.assertEqual(set(stations.keys()), {85, 33347, 36837})

        ba = stations[85]
        self.assertEqual(ba["status"], "fresh")
        self.assertEqual(ba["unit"], "m")
        self.assertEqual(ba["coords"], [-34.56108, -58.399288])
        self.assertEqual(ba["source"]["credit"], "PNA")
        self.assertEqual(ba["source"]["url"], "https://alerta.ina.gob.ar/a5/")
        # Ordenado ascendente por tiempo UTC y con altura negativa y 0 preservados
        self.assertEqual(
            ba["series"],
            [
                {"start": "2026-12-22T14:00:00Z", "end": "2026-12-22T14:00:00Z", "value": -0.35},
                {"start": "2026-12-22T14:15:00Z", "end": "2026-12-22T14:15:00Z", "value": 0.0},
                {"start": "2026-12-22T14:30:00Z", "end": "2026-12-22T14:30:00Z", "value": 0.614},
            ],
        )
        self.assertEqual(ba["latest"]["value"], 0.614)

        eze = stations[33347]
        self.assertEqual(eze["status"], "fresh")
        self.assertEqual(eze["unit"], "mm")
        self.assertEqual(eze["coords"], [-34.797222, -58.520278])
        self.assertEqual(eze["source"]["credit"], "INA")
        self.assertEqual(len(eze["series"]), 2)
        self.assertEqual(eze["latest"], {
            "start": "2026-12-22T13:00:00Z",
            "end": "2026-12-22T14:00:00Z",
            "value": 0.0,
        })

    def test_memory_cache_15_minutes_and_expiry(self):
        calls = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal calls
            calls += 1
            if request.url.path.endswith("/36837"):
                obs = level_obs("2026-12-22T14:45:00Z", 0.04, series_id=36837)
                return httpx.Response(200, json=make_level_payload([obs], id=36837, estacion={"id": 7237}))
            if request.url.path.endswith("/85"):
                return httpx.Response(200, json=make_level_payload([level_obs("2026-12-22T14:45:00Z", 0.5)]))
            return httpx.Response(200, json=make_rain_payload([rain_obs("2026-12-22T13:00:00Z", "2026-12-22T14:00:00Z", 0)]))

        clock = [1000.0]

        with (
            patch("backend.hydro._utc_now", return_value=FIXED_NOW),
            patch("backend.hydro.time.monotonic", side_effect=lambda: clock[0]),
            patch("backend.hydro._create_http_client", side_effect=client_factory_from_handler(handler)),
        ):
            r1 = self.client.get(URL)
            self.assertEqual(r1.status_code, 200)
            self.assertNotIn("level_comparison_at_generation", r1.text)
            self.assertEqual(calls, 3)

            clock[0] += 899.0
            r2 = self.client.get(URL)
            self.assertEqual(r2.status_code, 200)
            self.assertIn("s-maxage=1,", r2.headers["cache-control"])
            self.assertEqual(calls, 3)

            clock[0] += 2.0
            r3 = self.client.get(URL)
            self.assertEqual(r3.status_code, 200)
            self.assertEqual(calls, 6)

    def test_filters_invalid_values_dates_future_periods_and_deduplicates(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/85"):
                raw_json = json.dumps(make_level_payload([
                    level_obs("2026-12-21T14:59:59Z", 1.25),  # fuera de las 24 h
                    level_obs("2026-12-22T14:00:00Z", None),  # null
                    level_obs("2026-12-22T14:05:00Z", True),  # bool
                    level_obs("2026-12-22T14:06:00Z", False),  # bool
                    level_obs("2026-12-22T14:07:00Z", "0.5"),  # string
                    level_obs("2026-12-22T14:10:00", 0.5),  # fecha naive sin tz
                    level_obs("2026-12-22T15:01:00Z", 0.9),  # futuro
                    {
                        "tipo": "puntual",
                        "series_id": 85,
                        "timestart": "2026-12-22T13:00:00Z",
                        "timeend": "2026-12-22T14:00:00Z",  # no instantánea
                        "unit_id": None,
                        "valor": 0.4,
                    },
                    level_obs("2026-12-22T14:20:00Z", 0.44, unit_id=9),  # unit_id incorrecto
                    level_obs("2026-12-22T14:30:00Z", 0.50, timeupdate="2026-12-22T14:35:00Z"),
                    level_obs("2026-12-22T14:30:00Z", 0.55, timeupdate="2026-12-22T14:40:00Z"),  # dup más reciente
                    level_obs("2026-12-22T14:30:00Z", 0.48, timeupdate="2026-12-22T14:31:00Z"),  # dup viejo
                    level_obs("2026-12-22T14:45:00Z", math.nan),
                    level_obs("2026-12-22T14:46:00Z", math.inf),
                ]))
                return httpx.Response(200, content=raw_json.encode("utf-8"), headers={"content-type": "application/json"})

            data = make_rain_payload([
                rain_obs("2026-12-22T10:00:00Z", "2026-12-22T11:00:00Z", -1.5),  # lluvia negativa excluida
                rain_obs("2026-12-22T11:00:00Z", "2026-12-22T11:30:00Z", 2.0),  # 30 min no horario
                rain_obs("2026-12-22T11:00:00Z", "2026-12-22T13:00:00Z", 3.0),  # 2 horas no horario
                rain_obs("2026-12-22T12:00:00Z", "2026-12-22T12:00:00Z", 1.0),  # instantáneo no horario
                rain_obs("2026-12-22T12:00:00", "2026-12-22T13:00:00", 1.0),  # fecha naive
                rain_obs("2026-12-22T14:30:00Z", "2026-12-22T15:30:00Z", 4.0),  # fin futuro
                rain_obs("2026-12-22T13:00:00Z", "2026-12-22T14:00:00Z", False),  # bool excluido
                rain_obs("2026-12-22T13:00:00Z", "2026-12-22T14:00:00Z", 1.25),  # válido
                rain_obs("2026-12-22T14:00:00Z", "2026-12-22T15:00:00Z", None),  # null excluido
            ])
            return httpx.Response(200, json=data)

        with (
            patch("backend.hydro._utc_now", return_value=FIXED_NOW),
            patch("backend.hydro._create_http_client", side_effect=client_factory_from_handler(handler)),
        ):
            body = self.client.get(URL).json()

        stations = {s["id"]: s for s in body["stations"]}
        self.assertEqual(
            stations[85]["series"],
            [{"start": "2026-12-22T14:30:00Z", "end": "2026-12-22T14:30:00Z", "value": 0.55}],
        )
        self.assertEqual(
            stations[33347]["series"],
            [{"start": "2026-12-22T13:00:00Z", "end": "2026-12-22T14:00:00Z", "value": 1.25}],
        )

    def test_stale_thresholds_level_60min_and_rain_120min(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/85"):
                # 61 minutos de antigüedad -> stale
                return httpx.Response(200, json=make_level_payload([level_obs("2026-12-22T13:59:00Z", 0.7)]))
            # Último valor válido termina 12:00Z (180 min -> stale), seguido de nulls recientes
            return httpx.Response(200, json=make_rain_payload([
                rain_obs("2026-12-22T11:00:00Z", "2026-12-22T12:00:00Z", 0),
                rain_obs("2026-12-22T12:00:00Z", "2026-12-22T13:00:00Z", None),
                rain_obs("2026-12-22T13:00:00Z", "2026-12-22T14:00:00Z", None),
                rain_obs("2026-12-22T14:00:00Z", "2026-12-22T15:00:00Z", None),
            ]))

        with (
            patch("backend.hydro._utc_now", return_value=FIXED_NOW),
            patch("backend.hydro._create_http_client", side_effect=client_factory_from_handler(handler)),
        ):
            body = self.client.get(URL).json()

        stations = {s["id"]: s for s in body["stations"]}
        self.assertEqual(stations[85]["status"], "stale")
        self.assertEqual(stations[85]["latest"]["value"], 0.7)
        self.assertEqual(stations[33347]["status"], "stale")
        self.assertEqual(stations[33347]["latest"]["value"], 0.0)
        self.assertEqual(stations[33347]["latest"]["end"], "2026-12-22T12:00:00Z")

    def test_partial_upstream_failure_does_not_break_other_station_and_never_zero(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/85"):
                return httpx.Response(503, text="Service Unavailable")
            return httpx.Response(200, json=make_rain_payload([
                rain_obs("2026-12-22T13:00:00Z", "2026-12-22T14:00:00Z", 2.5),
            ]))

        with (
            patch("backend.hydro._utc_now", return_value=FIXED_NOW),
            patch("backend.hydro._create_http_client", side_effect=client_factory_from_handler(handler)),
        ):
            resp = self.client.get(URL)

        self.assertEqual(resp.status_code, 200)
        stations = {s["id"]: s for s in resp.json()["stations"]}
        self.assertEqual(stations[85]["status"], "unavailable")
        self.assertIsNone(stations[85]["latest"])
        self.assertEqual(stations[85]["series"], [])

        self.assertEqual(stations[33347]["status"], "fresh")
        self.assertEqual(stations[33347]["latest"]["value"], 2.5)

    def test_all_null_observations_becomes_unavailable_never_zero(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/85"):
                return httpx.Response(200, json=make_level_payload([level_obs("2026-12-22T14:30:00Z", None)]))
            return httpx.Response(200, json=make_rain_payload([
                rain_obs("2026-12-22T14:00:00Z", "2026-12-22T15:00:00Z", None),
            ]))

        with (
            patch("backend.hydro._utc_now", return_value=FIXED_NOW),
            patch("backend.hydro._create_http_client", side_effect=client_factory_from_handler(handler)),
        ):
            stations = {s["id"]: s for s in self.client.get(URL).json()["stations"]}

        for sid in (85, 33347):
            self.assertEqual(stations[sid]["status"], "unavailable")
            self.assertIsNone(stations[sid]["latest"])
            self.assertEqual(stations[sid]["series"], [])

    def test_rejects_wrong_identity_unit_or_procedure(self):
        cases = [
            make_level_payload([level_obs("2026-12-22T14:30:00Z", 0.5)], id=999),
            make_level_payload([level_obs("2026-12-22T14:30:00Z", 0.5)], estacion={"id": 999}),
            make_level_payload([level_obs("2026-12-22T14:30:00Z", 0.5)], var={"id": 99}),
            make_level_payload(
                [level_obs("2026-12-22T14:30:00Z", 0.5)],
                unidades={"id": 12, "nombre": "centímetros", "abrev": "cm"},
            ),
            make_level_payload(
                [level_obs("2026-12-22T14:30:00Z", 0.5)],
                procedimiento={"id": 2, "nombre": "estimado"},
            ),
        ]
        for bad_level in cases:
            hydro.reset_hydro_cache()

            def handler(request: httpx.Request, payload=bad_level) -> httpx.Response:
                if request.url.path.endswith("/85"):
                    return httpx.Response(200, json=payload)
                return httpx.Response(200, json=make_rain_payload([
                    rain_obs("2026-12-22T13:00:00Z", "2026-12-22T14:00:00Z", 0.0),
                ]))

            with (
                patch("backend.hydro._utc_now", return_value=FIXED_NOW),
                patch("backend.hydro._create_http_client", side_effect=client_factory_from_handler(handler)),
            ):
                stations = {s["id"]: s for s in self.client.get(URL).json()["stations"]}

            self.assertEqual(stations[85]["status"], "unavailable")
            self.assertIsNone(stations[85]["latest"])
            self.assertEqual(stations[33347]["status"], "fresh")

    def test_station_timeout_is_isolated(self):
        async def slow_handler(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/85"):
                await asyncio.sleep(0.2)
                return httpx.Response(200, json=make_level_payload([level_obs("2026-12-22T14:30:00Z", 0.5)]))
            return httpx.Response(200, json=make_rain_payload([
                rain_obs("2026-12-22T13:00:00Z", "2026-12-22T14:00:00Z", 0.5),
            ]))

        with (
            patch("backend.hydro._utc_now", return_value=FIXED_NOW),
            patch("backend.hydro.UPSTREAM_TIMEOUT_SECONDS", 0.05),
            patch("backend.hydro._create_http_client", side_effect=client_factory_from_handler(slow_handler)),
        ):
            stations = {s["id"]: s for s in self.client.get(URL).json()["stations"]}

        self.assertEqual(stations[85]["status"], "unavailable")
        self.assertIsNone(stations[85]["latest"])
        self.assertEqual(stations[33347]["status"], "fresh")
        self.assertEqual(stations[33347]["latest"]["value"], 0.5)


if __name__ == "__main__":
    unittest.main()
