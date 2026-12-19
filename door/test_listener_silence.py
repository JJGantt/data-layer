"""When the listener reports a silent lock and when it restarts its own Bluetooth scan."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from listener import SILENT_S, silence  # noqa: E402


class Silence(unittest.TestCase):
    def test_lock_heard_recently_does_nothing(self):
        self.assertEqual(silence(5, 10_000, False), (False, False))
        self.assertEqual(silence(SILENT_S, 10_000, True), (False, False))

    def test_first_silence_reports_and_restarts_a_scan_that_ran_the_whole_time(self):
        # The scan was started before the Mac slept and has heard nothing since it woke.
        self.assertEqual(silence(SILENT_S + 42, SILENT_S + 42, False), (True, True))

    def test_silence_is_reported_once(self):
        self.assertEqual(silence(SILENT_S + 400, SILENT_S + 60, True), (False, True))

    def test_a_fresh_scan_gets_its_own_window_before_another_restart(self):
        # Restarted at 5 min; the lock is still silent a minute later (its battery, or out of range).
        self.assertEqual(silence(SILENT_S + 60, 60, True), (False, False))
        self.assertEqual(silence(SILENT_S + 60, 60, False), (True, False))


if __name__ == "__main__":
    unittest.main()
