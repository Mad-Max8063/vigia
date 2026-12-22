import unittest
from datetime import datetime, timedelta, timezone
from xml.etree.ElementTree import ParseError
from backend.smn_cap import _parse_cap_xml


class VerifiedAlert(unittest.TestCase):
    def setUp(self):
        now = datetime.now(timezone.utc)
        self.sent = (now - timedelta(minutes=1)).isoformat()
        self.expiry = (now + timedelta(hours=2)).isoformat()
        self.xml = f"""<alert><identifier>sample</identifier><sent>{self.sent}</sent>
          <status>Actual</status><msgType>Alert</msgType><scope>Public</scope>
          <info><event>Tormentas</event><severity>Severe</severity><expires>{self.expiry}</expires>
          <area><polygon>-35,-59 -34,-59 -34,-58 -35,-59</polygon></area></info></alert>"""

    def test_public_active(self):
        a, = _parse_cap_xml(self.xml)
        self.assertEqual((a["identifier"], a["level"]), ("sample", "orange"))
        self.assertGreater(a["expires_at"], a["issued_at"])

    def test_unverified(self):
        for src, replacement in (("Actual", "Test"), ("sample", ""), ("Public", "Private"),
                                 (self.expiry, self.sent), ("Alert", "Cancel")):
            with self.subTest(src=src), self.assertRaises(ParseError):
                _parse_cap_xml(self.xml.replace(src, replacement))
