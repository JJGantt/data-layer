"""The HomePod listener's rules: when a listen ends, how far in it got, and when that counts as a skip.
Run: homepods/.venv/bin/python -m unittest homepods/test_listener.py."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pyatv.const import DeviceState  # noqa: E402
from listener import Tracker, skipped, replaced_filter, REPLACED_WINDOW_S  # noqa: E402
import requests  # noqa: E402

P, PA, I = DeviceState.Playing, DeviceState.Paused, DeviceState.Idle


def song(t, sid, title, state=P, pos=0, dur=200):
    return (t, state, sid, title, 'Artist', 'Album', pos, dur)


class TrackerTest(unittest.TestCase):
    def test_a_song_played_to_the_end_is_not_a_skip(self):
        t = Tracker()
        t.update(*song(0, '1', 'A'))
        ended, started = t.update(*song(200, '2', 'B'))
        self.assertEqual(ended['reason'], 'next')
        self.assertEqual(ended['heard'], 200)
        self.assertFalse(skipped(ended))
        self.assertEqual(started['title'], 'B')

    def test_moving_on_early_is_a_skip(self):
        t = Tracker()
        t.update(*song(0, '1', 'A'))
        ended, _ = t.update(*song(30, '2', 'B'))
        self.assertEqual(ended['heard'], 30)
        self.assertTrue(skipped(ended))

    def test_the_last_few_seconds_do_not_count_against_a_song(self):
        t = Tracker()
        t.update(*song(0, '1', 'A'))
        ended, _ = t.update(*song(195, '2', 'B'))
        self.assertFalse(skipped(ended))

    def test_paused_time_is_not_heard(self):
        t = Tracker()
        t.update(*song(0, '1', 'A'))
        t.update(*song(50, '1', 'A', state=PA, pos=50))
        t.update(*song(500, '1', 'A', state=P, pos=50))
        ended, _ = t.update(*song(560, '2', 'B'))
        self.assertEqual(ended['heard'], 110)

    def test_a_song_left_paused_then_replaced_is_stopped_not_skipped(self):
        t = Tracker()
        t.update(*song(0, '1', 'A'))
        t.update(*song(40, '1', 'A', state=PA, pos=40))
        ended, _ = t.update(*song(900, '2', 'B'))
        self.assertEqual(ended['reason'], 'stopped')
        self.assertFalse(skipped(ended))

    def test_going_idle_ends_the_listen_as_stopped(self):
        t = Tracker()
        t.update(*song(0, '1', 'A'))
        ended, started = t.update(100, I, None, None, None, None, None, None)
        self.assertEqual(ended['reason'], 'stopped')
        self.assertIsNone(started)
        self.assertIsNone(t.cur)

    def test_a_repeated_push_of_the_same_song_changes_nothing(self):
        t = Tracker()
        t.update(*song(0, '1', 'A'))
        self.assertEqual(t.update(*song(5, '1', 'A', pos=5)), (None, None))

    def test_a_replaced_queue_is_not_a_skip(self):
        ended = {'reason': 'replaced', 'heard': 10, 'duration': 200}
        self.assertFalse(skipped(ended))


class QueryTest(unittest.TestCase):
    def test_the_replaced_check_sends_its_time_encoded(self):
        f = replaced_filter(1_800_000_000)
        url = requests.Request('GET', 'https://x/rest/v1/music_plays', params=f).prepare().url
        self.assertNotIn('+', url)
        self.assertIn('%2B00%3A00', url)
        self.assertTrue(f['played_at'].startswith('gte.'))
        self.assertEqual(REPLACED_WINDOW_S, 20)


if __name__ == '__main__':
    unittest.main()
