import os
import unittest
from unittest.mock import patch
from uuid import uuid4
from fastapi.testclient import TestClient
from backend import feedback as feedback_mod
from backend.server import app

URL = "/api/v1/feedback"


def sample():
    return dict(id=str(uuid4()), zone="AEP", rating=4, useful=True, matched="partly",
                forecast=dict(source="dashboard", observed_at="2026-12-22T10:00:00Z",
                              hours=[dict(time="2026-12-22T07:00", rain_mm=1.2, gusts_kmh=11)]))


class FeedbackTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)
        self.enterContext(patch.dict(os.environ, REPORT_ADMIN_KEY="test", VERCEL_ENV="production", VIGIA_READ_ONLY="0"))
        self.db = self.enterContext(patch("backend.feedback.psycopg.connect"))
        self.enterContext(patch.object(feedback_mod, "_SCHEMA_READY", False))

    def test_private_and_read_only(self):
        self.assertEqual(self.client.get(URL).status_code, 405)
        self.assertEqual(self.client.post(URL, json=sample(), headers={"x-feedback-check":"bad"}).status_code, 401)
        with patch.dict(os.environ, VERCEL_ENV="preview"):
            self.assertEqual(self.client.post(URL, json=sample()).status_code, 403)
        self.db.assert_not_called()

    def test_validation(self):
        for invalid in [dict(email="bad"), dict(rating=0), dict(rating=6), dict(zone="ZZ"),
                        dict(issue="x"*801), dict(extra=True), dict(matched="test")]:
            self.assertEqual(self.client.post(URL, json={**sample(), **invalid}).status_code, 422)
        self.db.assert_not_called()

    def test_rate_limit(self):
        conn = self.db.return_value.__enter__.return_value
        conn.execute.return_value.fetchone.return_value = (8,)
        self.assertEqual(self.client.post(URL, json=sample()).status_code, 429)

    def test_optional_email_and_forecast(self):
        conn = self.db.return_value.__enter__.return_value
        conn.execute.return_value.fetchone.return_value = (0,)
        self.assertEqual(self.client.post(URL, json=sample()).json(), {"saved": True})
        args = conn.execute.call_args.args[1]
        self.assertIsNone(args[7])
        self.assertEqual(args[8].obj["hours"][0]["rain_mm"], 1.2)

    def test_schema_initialized_once_without_check_header(self):
        conn = self.db.return_value.__enter__.return_value
        conn.execute.return_value.fetchone.return_value = (0,)
        self.assertEqual(self.client.post(URL, json=sample()).json(), {"saved": True})
        self.assertEqual(self.client.post(URL, json=sample()).json(), {"saved": True})
        schema_calls = [c for c in conn.execute.call_args_list if "CREATE TABLE IF NOT EXISTS" in c.args[0]]
        self.assertEqual(len(schema_calls), 1)
