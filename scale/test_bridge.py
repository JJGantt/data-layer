"""bridge.rows_for: measure groups -> weight_log rows. Run: .venv/bin/python -I test_bridge.py"""
import os
import sys
import unittest
from datetime import UTC, datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bridge  # noqa: E402
from withings_local.withings_wpp.measures import Measure, MeasureGroup  # noqa: E402

T = datetime(2026, 12, 4, 12, 30, tzinfo=UTC).timestamp()   # 07:30 in New York


def g(user, ts, kg=None):
    return MeasureGroup(time=datetime.fromtimestamp(ts, UTC), user_ids=[user], attrib=0, uid=1,
                        measures=[Measure(1, kg)] if kg is not None else [])


class RowsFor(unittest.TestCase):
    def test_a_weigh_in_is_pounds_to_a_tenth_at_local_wall_clock(self):
        rows, _ = bridge.rows_for([g(5, T, 82.15)], since=T - 1)
        self.assertEqual(rows, [{"date": "2026-12-04", "weight_lbs": 181.1, "logged_at": "2026-12-04T07:30:00",
                                 "source": "withings", "external_id": f"wbs06:5:{int(T)}"}])

    def test_readings_from_before_since_are_never_logged(self):
        self.assertEqual(bridge.rows_for([g(5, T - 3600, 80)], since=T), ([], []))

    def test_an_unattributed_reading_is_held_out(self):
        rows, un = bridge.rows_for([g(0, T, 70)], since=T - 1)
        self.assertEqual(rows, [])
        self.assertEqual(len(un), 1)

    def test_groups_without_a_weight_and_other_users_are_skipped(self):
        self.assertEqual(bridge.rows_for([g(5, T), g(6, T, 70)], since=T - 1, users={5}), ([], []))


class BtAddress(unittest.TestCase):
    def test_bt_mac_wins_over_the_account_mac(self):
        self.assertEqual(bridge.bt_address({"mac": "a4:7e:fa:00:00:34", "bt_mac": "a4:7e:fa:00:00:35"}),
                         "A4:7E:FA:00:00:35")

    def test_without_bt_mac_the_account_mac_is_used(self):
        self.assertEqual(bridge.bt_address({"mac": "a4:7e:fa:00:00:34"}), "A4:7E:FA:00:00:34")


if __name__ == "__main__":
    unittest.main()
