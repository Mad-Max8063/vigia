import unittest
from backend.analog_engine import summarize_analogs

def _row(sid, d=0.5, act="flight", sev="none", lt=None, by="observed", eid=None):
    return (sid, d, act, sev, lt, by, sid if eid is None else eid)

def _unk(sid, d=0.5):
    return (sid, d, None, None, None, None, None)

class TestSummarizeAnalogs(unittest.TestCase):
    def test_dedup_event_id_and_observed_priority(self):
        rows = [
            _row(1, sev="full_suspension", lt=45, eid=25),
            _row(1, sev="delay", lt=15, eid=10),
            _row(2, sev="delay", lt=20, eid=12),
            _row(2, sev="none", lt=None, eid=30),
            _row(3, sev="full_suspension", lt=10, by="era5_bootstrap", eid=900),
            _row(3, sev="none", lt=None, by="observed", eid=1),
            _row(3, sev="delay", lt=10, by="live_cron_auto", eid=999),
            *(_row(i) for i in range(4, 21)),
        ]
        f = summarize_analogs(rows)[0]
        self.assertEqual((f["observed_count"], f["matched_hits"]), (20, 1))
        self.assertEqual((f["source_type"], f["lead_time_min"]), ("observed_analogs", None))
        self.assertIsNone(f["probability_pct"])

    def test_synthetic_only_and_mixed_zero_hits(self):
        syn = [_row(i, sev="delay", lt=30, by="era5_bootstrap" if i % 2 else "live_cron_auto") for i in range(1, 11)]
        f = summarize_analogs(syn)[0]
        self.assertEqual((f["source_type"], f["observed_count"], f["matched_hits"]), ("bootstrap_rules", 0, 0))
        self.assertEqual((f["probability_pct"], f["lead_time_min"]), (None, None))
        mixed = [_row(i) for i in range(1, 16)] + [_row(i, sev="full_suspension", lt=15, by="era5_bootstrap" if i % 2 else "live_cron_auto") for i in range(16, 21)]
        m = summarize_analogs(mixed)[0]
        self.assertEqual((m["source_type"], m["observed_count"], m["matched_hits"]), ("observed_analogs", 15, 0))
        self.assertEqual((m["probability_pct"], m["lead_time_min"]), (None, None))

    def test_unknown_hours_and_insufficient_data(self):
        u = summarize_analogs([_unk(i) for i in range(1, 11)])[0]
        self.assertEqual((u["source_type"], u["observed_count"], u["matched_hits"]), ("insufficient_data", 0, 0))
        self.assertEqual((u["probability_pct"], u["lead_time_min"]), (None, None))
        low = [_row(1, sev="delay", lt=20)] + [_unk(i) for i in range(2, 21)]
        c = summarize_analogs(low)[0]
        self.assertEqual((c["source_type"], c["observed_count"], c["matched_hits"]), ("observed_analogs", 1, 1))
        self.assertEqual((c["probability_pct"], c["lead_time_min"]), (None, None))
        mix = [_row(i, sev="delay", lt=30) for i in range(1, 13)] + [_unk(i) for i in range(13, 21)]
        cards = summarize_analogs(mix)
        self.assertEqual((cards[0]["source_type"], cards[0]["observed_count"], cards[0]["matched_hits"]), ("observed_analogs", 12, 12))
        self.assertIsNone(cards[0]["probability_pct"])
        self.assertIsNone(cards[0]["lead_time_min"])
        self.assertEqual((cards[1]["source_type"], cards[1]["probability_pct"], cards[1]["lead_time_min"]), ("insufficient_data", None, None))

    def test_rbf_underflow_total_and_partial(self):
        far = [_row(i, d=3200.0, sev="delay", lt=25) for i in range(1, 13)]
        self.assertEqual(summarize_analogs(far, tau=2.0), [])
        part = [_row(i) for i in range(1, 12)] + [_row(12, d=3200.0, sev="delay", lt=25)]
        p = summarize_analogs(part, tau=2.0)[0]
        self.assertEqual((p["observed_count"], p["matched_hits"], p["lead_time_min"]), (11, 0, None))
        self.assertIsNone(p["probability_pct"])

    def test_empty_and_unverified(self):
        self.assertEqual(summarize_analogs([]), [])
        f = summarize_analogs([_row(1, by=None, sev="delay"), _row(2, by="community_report")])[0]
        self.assertEqual((f["unknown_count"], f["observed_count"]), (2, 0))
