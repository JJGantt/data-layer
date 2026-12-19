"""When the listener reports a silent lock and when it restarts its own Bluetooth scan, and that an
advert heard by the scan is reported."""
import asyncio
import os
import sys
import time
import unittest
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import listener  # noqa: E402
from listener import SILENT_S, silence  # noqa: E402

# A locked, closed advert from the lock: its address, then sequence, status, door and battery bytes.
ADVERT = bytes.fromhex(listener.LOCK_MAC.replace(":", "")) + bytes([7, 0x80, 0x00, 63, 0, 0])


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


class FakeScanner:
    """Calls the listener's callback with ADVERT as soon as the scan starts."""
    def __init__(self, cb, **_):
        self.cb = cb

    async def __aenter__(self):
        self.cb(None, SimpleNamespace(manufacturer_data={2409: ADVERT}))
        return self

    async def __aexit__(self, *_):
        return False


class Listen(unittest.TestCase):
    def run_listen(self, report, wall_gap, scanner=FakeScanner, silent_s=None):
        last = {"key": None, "heard": time.monotonic() - wall_gap}
        self.returned = False

        async def go():
            with mock.patch.object(listener, "BleakScanner", scanner), \
                    mock.patch.object(listener, "SILENT_S", silent_s or listener.SILENT_S), \
                    mock.patch.object(listener, "report", report), \
                    mock.patch.object(listener.ops, "beat"), \
                    mock.patch.object(listener, "BEAT_S", 0.01):
                await asyncio.wait_for(listener.listen(asyncio.Queue(), last), 1)
                self.returned = True
        try:
            asyncio.run(go())
        except asyncio.TimeoutError:
            pass
        return last

    def test_an_advert_is_reported_as_the_lock_state(self):
        report = mock.Mock(return_value=[{"event": "locked"}])
        self.run_listen(report, 0)
        state = report.call_args.args[0]
        self.assertEqual((state["lock"], state["door"], state["battery"], state["seq"]), ("locked", "closed", 63, 7))


    def test_a_scan_that_hears_nothing_is_reported_and_ends_for_a_restart(self):
        class Deaf(FakeScanner):
            async def __aenter__(self):
                return self
        with self.assertLogs("door", "ERROR") as logs:
            last = self.run_listen(mock.Mock(), 0, scanner=Deaf, silent_s=0.05)
        self.assertTrue(self.returned)
        self.assertTrue(last["silent_reported"])
        self.assertIn("no advertisement from the front door lock", logs.output[0])


if __name__ == "__main__":
    unittest.main()
