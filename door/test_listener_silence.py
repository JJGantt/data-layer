"""What the listener makes of a silent lock (deaf, or out of range), when it restarts its own Bluetooth
scan, what its beat says meanwhile, and that an advert heard by the scan is reported."""
import asyncio
import itertools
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
        self.assertEqual(silence(5, 10_000, 1, 10_000), (None, False))
        self.assertEqual(silence(SILENT_S, 10_000, 1, 10_000), (None, False))

    def test_a_scan_that_once_heard_the_lock_is_restarted_before_it_is_judged(self):
        # Started before the Mac slept, silent since it woke, whatever else it hears.
        self.assertEqual(silence(SILENT_S + 42, 10_000, 1, 10_000), ("unknown", True))
        self.assertEqual(silence(SILENT_S + 42, 10_000, 9_000, 10_000), ("unknown", True))

    def test_a_fresh_scan_gets_time_to_hear_the_lock(self):
        self.assertEqual(silence(SILENT_S + 30, 30, 1, 10_000), ("unknown", False))

    def test_a_fresh_scan_that_hears_nothing_at_all_is_deaf(self):
        self.assertEqual(silence(SILENT_S + 60, 60, SILENT_S, 10_000), ("deaf", False))

    def test_a_fresh_scan_that_hears_only_other_devices_is_away(self):
        self.assertEqual(silence(SILENT_S + 60, 60, 1, 10_000), ("away", False))

    def test_a_scan_that_slept_and_hears_nothing_is_replaced_once_awake_a_while_not_judged(self):
        self.assertEqual(silence(5_000, 120, 120, 0), ("unknown", False))
        self.assertEqual(silence(5_000, 120, 120, 59), ("unknown", False))
        self.assertEqual(silence(5_000, 120, 120, 60), ("unknown", True))

    def test_a_scan_started_since_the_wake_that_hears_nothing_is_deaf(self):
        self.assertEqual(silence(5_000, 60, 180, 60), ("deaf", False))

    def test_others_heard_right_after_a_sleep_is_away(self):
        self.assertEqual(silence(5_000, 120, 1, 0), ("away", False))

    def test_the_scan_keeps_restarting_while_the_lock_stays_silent(self):
        self.assertEqual(silence(5_000, SILENT_S + 1, 1, 10_000), ("away", True))
        self.assertEqual(silence(5_000, SILENT_S + 1, 5_000, 10_000), ("deaf", True))


class FakeScanner:
    def __init__(self, cb, **_):
        self.cb = cb


OTHER = SimpleNamespace(manufacturer_data={76: b"\x01"})
LOCK = SimpleNamespace(manufacturer_data={2409: ADVERT})


def scanner(*adverts):
    """A scan that hears `adverts` again and again for as long as it runs."""
    class Hears(FakeScanner):
        async def __aenter__(self):
            async def go():
                while True:
                    for a in adverts:
                        self.cb(None, a)
                    await asyncio.sleep(0.002)
            self.task = asyncio.create_task(go())
            return self

        async def __aexit__(self, *_):
            self.task.cancel()
            return False
    return Hears


class HeardOnce(FakeScanner):
    """A scan that hears the lock as it starts and then goes deaf, as over a sleep."""
    async def __aenter__(self):
        asyncio.get_running_loop().call_later(0.02, self.cb, None, LOCK)
        return self

    async def __aexit__(self, *_):
        return False


class Listen(unittest.TestCase):
    def run_scans(self, *scanners, report=None):
        """One listen() per scanner, sharing `last` as main() does; each ends by asking for a restart, except
        the last, which is cut off. Returns the last scan's beats, as their `info`."""
        now = time.monotonic()
        self.last = {"key": None, "heard": now, "any": now, "lost": None, "restarted": False, "radio": None}
        beat = mock.Mock()

        async def go():
            with mock.patch.object(listener, "SILENT_S", 0.3), mock.patch.object(listener, "BEAT_S", 0.06), \
                    mock.patch.object(listener, "report", report or mock.Mock(return_value=[])), \
                    mock.patch.object(listener, "BLUEZ", False), \
                    mock.patch.object(listener.ops, "beat", beat):
                for i, s in enumerate(scanners):
                    beat.reset_mock()
                    final = i == len(scanners) - 1
                    with mock.patch.object(listener, "BleakScanner", s):
                        try:
                            await asyncio.wait_for(listener.listen(asyncio.Queue(), self.last), 0.25 if final else 3)
                        except asyncio.TimeoutError:
                            self.assertTrue(final, "a silent scan never asked for a restart")
        asyncio.run(go())
        return [c.kwargs.get("info") for c in beat.call_args_list]

    def test_an_advert_is_reported_as_the_lock_state_and_beats_as_ready(self):
        report = mock.Mock(return_value=[{"event": "locked"}])
        beats = self.run_scans(scanner(OTHER, LOCK), report=report)
        state = report.call_args.args[0]
        self.assertEqual((state["lock"], state["door"], state["battery"], state["seq"]), ("locked", "closed", 63, 7))
        self.assertTrue(beats)
        self.assertTrue(all(b is None for b in beats))

    def test_hearing_nothing_is_an_error_once_and_stops_the_beat(self):
        with self.assertLogs("door", "WARNING") as logs:
            beats = self.run_scans(scanner(), scanner(), scanner())
        self.assertEqual(beats, [])
        self.assertEqual([r.levelname for r in logs.records], ["ERROR"])
        self.assertIn("no advertisement from the front door lock", logs.output[0])

    def test_the_lock_out_of_range_is_one_occurrence_and_every_beat_says_so(self):
        with self.assertLogs("door", "WARNING") as logs:
            beats = self.run_scans(scanner(OTHER), scanner(OTHER), scanner(OTHER))
        self.assertTrue(beats)
        self.assertTrue(all(b == {"out_of_range": True} for b in beats))
        self.assertEqual([r.levelname for r in logs.records], ["WARNING"])
        self.assertIn("out of range", logs.output[0])

    def test_a_deaf_scan_healed_by_its_restart_is_one_occurrence(self):
        with self.assertLogs("door", "WARNING") as logs:
            beats = self.run_scans(HeardOnce, scanner(LOCK))
        self.assertEqual([r.levelname for r in logs.records], ["WARNING"])
        self.assertIn("only after the Bluetooth scan was restarted", logs.output[0])
        self.assertTrue(all(b is None for b in beats) and beats)

    def test_a_mac_asleep_but_for_short_wakes_while_away_reports_nothing_more(self):
        # Every look finds the machine has slept since the one before.
        naps = itertools.count(0, 900)
        first = scanner(OTHER)
        with self.assertLogs("door", "WARNING") as logs:
            with mock.patch.object(listener, "slept", lambda: next(naps)):
                self.run_scans(first, first, scanner(), scanner())
        self.assertEqual([r.levelname for r in logs.records], ["WARNING"])
        self.assertIn("out of range", logs.output[0])

    def slept_once(self):
        # The machine sleeps once, between the first scan's start and its first look.
        naps = itertools.chain([0], itertools.repeat(900))
        return mock.patch.object(listener, "slept", lambda: next(naps))

    def test_a_scan_left_deaf_by_a_sleep_is_replaced_and_the_new_one_finds_the_lock_out_of_range(self):
        with self.assertLogs("door", "WARNING") as logs, self.slept_once():
            beats = self.run_scans(scanner(), scanner(OTHER))
        self.assertEqual([r.levelname for r in logs.records], ["WARNING"])
        self.assertIn("out of range", logs.output[0])
        self.assertIn({"out_of_range": True}, beats)

    def test_a_scan_still_deaf_after_it_was_replaced_since_the_sleep_is_an_error(self):
        with self.assertLogs("door", "WARNING") as logs, self.slept_once():
            self.run_scans(scanner(), scanner())
        self.assertEqual([r.levelname for r in logs.records], ["ERROR"])

    def test_slept_does_not_count_time_awake(self):
        before = listener.slept()
        time.sleep(0.05)
        self.assertLess(abs(listener.slept() - before), 0.02)

    def test_going_deaf_while_away_is_an_error(self):
        with self.assertLogs("door", "WARNING") as logs:
            self.run_scans(scanner(OTHER), scanner(OTHER), scanner())
        self.assertEqual([r.levelname for r in logs.records], ["WARNING", "ERROR"])

    def test_coming_home_beats_as_ready_again(self):
        with self.assertLogs("door", "INFO") as logs:
            beats = self.run_scans(scanner(OTHER), scanner(OTHER), scanner(OTHER, LOCK))
        self.assertIsNone(beats[-1])
        self.assertIsNone(self.last["lost"])
        self.assertTrue(any("heard again" in o for o in logs.output))


class Refuses(FakeScanner):
    """A scan the radio will not start."""
    async def __aenter__(self):
        raise RuntimeError("[org.bluez.Error.InProgress] Operation already in progress")

    async def __aexit__(self, *_):
        return False


class StalledRadio(unittest.TestCase):
    """The Pi's radio goes silent under a running scan; only a new bluetoothd brings it back."""
    def run_radio(self, before, after, bluez=True, command=("true",), seconds=1.5):
        """scan_forever() over `before` scans in turn, then `after` ones once bluetoothd has been restarted.
        Returns the log records and how often it was restarted."""
        now = time.monotonic()
        last = {"key": None, "heard": now, "any": now, "lost": None, "restarted": False, "radio": None}
        scans = itertools.chain(before, itertools.repeat(before[-1]))
        restarts = []
        real = listener.restart_radio

        async def restart():
            restarts.append(1)
            await real()

        def make(cb, **kw):
            return (after if restarts else next(scans))(cb, **kw)

        async def go():
            with mock.patch.multiple(listener, SILENT_S=0.3, BEAT_S=0.06, RADIO_SETTLE_S=0, BLUEZ=bluez,
                                     RADIO_RESTART=command, restart_radio=restart, BleakScanner=make,
                                     report=mock.Mock(return_value=[])), mock.patch.object(listener.ops, "beat"):
                try:
                    await asyncio.wait_for(listener.scan_forever(asyncio.Queue(), last), seconds)
                except asyncio.TimeoutError:
                    pass
        with self.assertLogs("door", "INFO") as logs:
            asyncio.run(go())
        return logs.records, len(restarts)

    def levels(self, records):
        return [r.levelname for r in records if r.levelname != "INFO"]

    def test_a_deaf_radio_is_restarted_and_hearing_the_lock_again_is_no_error(self):
        records, restarts = self.run_radio([scanner()], scanner(LOCK))
        self.assertEqual((self.levels(records), restarts), (["WARNING"], 1))
        self.assertTrue(any("heard again after bluetoothd" in r.getMessage() for r in records))

    def test_a_radio_that_refuses_the_replacing_scan_is_restarted_at_once(self):
        records, restarts = self.run_radio([scanner(), Refuses], scanner(LOCK))
        self.assertEqual((self.levels(records), restarts), (["WARNING"], 1))

    def test_still_deaf_after_the_restart_is_one_error_and_no_second_restart(self):
        records, restarts = self.run_radio([scanner()], scanner())
        self.assertEqual((self.levels(records), restarts), (["WARNING", "ERROR"], 1))

    def test_scans_still_refused_after_the_restart_are_an_error(self):
        records, restarts = self.run_radio([scanner(), Refuses], Refuses)
        self.assertEqual((self.levels(records), restarts), (["WARNING", "ERROR"], 1))

    def test_a_restart_that_fails_is_an_error(self):
        records, _ = self.run_radio([scanner()], scanner(LOCK), command=("false",))
        self.assertEqual(self.levels(records), ["WARNING", "ERROR"])

    def test_a_scan_that_cannot_start_with_no_silence_before_it_is_an_error_not_a_restart(self):
        records, restarts = self.run_radio([Refuses], Refuses, seconds=0.3)
        self.assertEqual((self.levels(records), restarts), (["ERROR"], 0))

    def test_the_mac_never_restarts_a_radio(self):
        records, restarts = self.run_radio([scanner()], scanner(), bluez=False)
        self.assertEqual((self.levels(records), restarts), (["ERROR"], 0))


if __name__ == "__main__":
    unittest.main()
