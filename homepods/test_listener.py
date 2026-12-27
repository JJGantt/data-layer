"""The HomePod listener's rules: when a listen ends, how far in it got, when that counts as a skip, and
when a lost connection is raised as an error.
Run: homepods/.venv/bin/python -m unittest homepods/test_listener.py."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pyatv.const import DeviceState  # noqa: E402
from listener import Away, Listener, knock_gave_up, loop_exception, LateReply, Tracker, Outage, skipped, replaced_filter, removal_applies, REPLACED_WINDOW_S, REMOVED_FOR_S, BACKOFF_MAX_S  # noqa: E402
import datetime  # noqa: E402
import requests  # noqa: E402
from types import SimpleNamespace  # noqa: E402
import importlib.util  # noqa: E402
import ipaddress  # noqa: E402
from unittest import mock  # noqa: E402
import listener  # noqa: E402
_spec = importlib.util.spec_from_file_location('homepods_module', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'homepods.py'))
hp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(hp)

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

    def test_a_removed_song_moved_past_is_not_a_second_skip(self):
        t = Tracker()
        _, started = t.update(*song(0, '1', 'A'))
        started['removed'] = True
        ended, _ = t.update(*song(1, '2', 'B'))
        self.assertEqual(ended['reason'], 'removed')
        self.assertFalse(skipped(ended))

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



class LateReplyTest(unittest.TestCase):
    def test_a_late_reply_is_reworded_to_a_line_that_is_the_same_every_day(self):
        import logging
        r = SimpleNamespace(protocol='RTSP', code=200, headers={'Date': 'Tue, 01 Dec 2026 05:18:10 GMT', 'CSeq': '6'})
        rec = logging.LogRecord('pyatv.support.http', logging.WARNING, '', 0,
                                'Got response without having a request: %s', (r,), None)
        self.assertTrue(LateReply().filter(rec))
        self.assertEqual(rec.getMessage(), 'a HomePod answered a request that had already timed out (RTSP 200, CSeq 6)')

    def test_other_pyatv_warnings_pass_unchanged(self):
        import logging
        rec = logging.LogRecord('pyatv.support.http', logging.WARNING, '', 0, 'something else %s', ('x',), None)
        self.assertTrue(LateReply().filter(rec))
        self.assertEqual(rec.getMessage(), 'something else x')

if __name__ == '__main__':
    unittest.main()


class OutageTest(unittest.TestCase):
    def test_a_blip_is_retried_without_an_error(self):
        o = Outage()
        self.assertEqual([o.failed() for _ in range(3)], [(5, False), (10, False), (20, False)])

    def test_a_connection_still_failing_at_the_longest_wait_is_an_error_once(self):
        o = Outage()
        results = [o.failed() for _ in range(10)]
        self.assertEqual([e for _, e in results].count(True), 1)
        self.assertEqual(results[[e for _, e in results].index(True)][0], BACKOFF_MAX_S)
        self.assertTrue(all(w <= BACKOFF_MAX_S for w, _ in results))

    def test_reconnecting_starts_a_new_outage(self):
        o = Outage()
        for _ in range(8):
            o.failed()
        o.connected()
        errors = [e for _, e in (o.failed() for _ in range(10))]
        self.assertEqual(errors.count(True), 1)
        self.assertFalse(errors[0])


class AwayTest(unittest.TestCase):
    """The Mac taken out of the house: no HomePod can answer, and that is not the speakers failing."""
    HOME, OUT = [ipaddress.ip_network('10.0.0.0/24')], [ipaddress.ip_network('192.168.4.0/22')]

    def run_failures(self, nets, fallback=True, speakers=('10.0.0.2', '10.0.0.97')):
        """What each failed connect logs and waits, on the networks given in turn."""
        li = Listener.__new__(Listener)
        li.fallback, li.away, outage, waits = fallback, Away(), Outage(), []
        with mock.patch.object(listener.hp, 'addresses', lambda: list(speakers)), \
                mock.patch.object(listener, 'networks', side_effect=nets), \
                self.assertLogs('homepod-listener', 'WARNING') as logs:
            for _ in nets:
                waits.append(li.connect_failed(outage))
        return li, waits, [(r.levelname, r.getMessage()) for r in logs.records]

    def test_away_is_counted_once_and_keeps_trying(self):
        li, waits, logs = self.run_failures([self.OUT] * 20)
        self.assertEqual(waits, [BACKOFF_MAX_S] * 20)
        self.assertEqual([lv for lv, _ in logs], ['WARNING'])
        self.assertIn('away from the HomePods', logs[0][1])
        self.assertTrue(li.away.now)

    def test_at_home_speakers_that_stay_silent_are_still_an_error(self):
        li, _, logs = self.run_failures([self.HOME] * 10)
        self.assertEqual([lv for lv, _ in logs].count('ERROR'), 1)
        self.assertFalse(li.away.now)

    def test_back_home_with_silent_speakers_is_a_new_outage(self):
        _, waits, logs = self.run_failures([self.OUT] * 5 + [self.HOME] * 10)
        self.assertEqual(waits[5], 5)
        self.assertEqual([lv for lv, _ in logs].count('ERROR'), 1)

    def test_no_network_keeps_the_last_answer(self):
        li, _, logs = self.run_failures([self.OUT, [], self.OUT])
        self.assertTrue(li.away.now)
        self.assertEqual(len(logs), 1)
        li, _, logs = self.run_failures([[]] * 10)
        self.assertFalse(li.away.now)
        self.assertEqual([lv for lv, _ in logs].count('ERROR'), 1)

    def test_the_primary_never_moves_so_it_is_never_away(self):
        _, _, logs = self.run_failures([self.OUT] * 10, fallback=False)
        self.assertEqual([lv for lv, _ in logs].count('ERROR'), 1)

    def test_no_known_speaker_is_not_away(self):
        li, _, _ = self.run_failures([self.OUT], speakers=())
        self.assertFalse(li.away.now)

    def test_loopback_link_local_and_tailscale_are_not_networks_it_is_on(self):
        def ad(ip, prefix):
            return SimpleNamespace(ips=[SimpleNamespace(is_IPv4=True, ip=ip, network_prefix=prefix)])
        with mock.patch.object(listener.ifaddr, 'get_adapters', lambda: [
                ad('127.0.0.1', 8), ad('169.254.3.4', 16), ad('100.104.4.100', 32), ad('10.0.0.5', 24)]):
            self.assertEqual(listener.networks(), self.HOME)


class CacheTest(unittest.TestCase):
    def conf(self, name, addr):
        return SimpleNamespace(name=name, address=addr)

    def test_a_speaker_missing_from_one_scan_stays_known(self):
        self.assertEqual(hp.merged({'Living Room': '10.0.0.2', 'Bathroom': '10.0.0.97'}, [self.conf('Bathroom', '10.0.0.97')]),
                         {'Living Room': '10.0.0.2', 'Bathroom': '10.0.0.97'})

    def test_a_speaker_the_probe_found_survives_an_empty_scan(self):
        found = hp.combined([self.conf('Living Room', '10.0.0.2')], [])
        self.assertEqual([c.name for c in found], ['Living Room'])

    def test_the_scan_answer_wins_for_a_speaker_both_found(self):
        found = hp.combined([self.conf('Bathroom', '10.0.0.97')], [self.conf('Bathroom', '10.0.0.50'), self.conf('Living Room', '10.0.0.2')])
        self.assertEqual({c.name: c.address for c in found}, {'Bathroom': '10.0.0.50', 'Living Room': '10.0.0.2'})

    def test_a_new_address_replaces_the_old_one(self):
        self.assertEqual(hp.merged({'Bathroom': '10.0.0.97'}, [self.conf('Bathroom', '10.0.0.50'), self.conf('Living Room', '10.0.0.2')]),
                         {'Bathroom': '10.0.0.50', 'Living Room': '10.0.0.2'})


class HalfConnectedTest(unittest.TestCase):
    """A connection made without the protocol that lists a speaker's outputs: counted, reconnected, nothing raised."""

    def listener(self):
        import asyncio
        import pyatv

        def no_outputs(name):
            raise pyatv.exceptions.NotSupportedError('output_devices is not supported')
        li = Listener.__new__(Listener)
        li.machine, li.fallback, li.trackers, li.open_rows = 'mac', False, {}, {}
        li.lost, li.sp = asyncio.Event(), SimpleNamespace(leader_of=no_outputs)
        li.rows = []
        li.db = SimpleNamespace(insert=lambda t, r: li.rows.append((t, r)) or {'id': 1}, get=lambda *a, **k: [],
                                patch=lambda *a: None)
        return li

    def test_a_now_playing_push_reconnects_without_an_error(self):
        li = self.listener()
        p = SimpleNamespace(device_state=P, itunes_store_identifier=1, title='T', artist='A', album='B', position=0, total_time=200)
        with self.assertLogs('homepod-listener', 'WARNING') as logs:
            li.on_playing('Bathroom', p)
        self.assertTrue(li.lost.is_set(), 'the speakers are reconnected')
        self.assertEqual([r.levelname for r in logs.records], ['WARNING'])
        self.assertEqual(li.rows, [])

    def test_a_volume_change_is_still_recorded(self):
        li = self.listener()
        with self.assertLogs('homepod-listener', 'WARNING'):
            li.on_volume('Bathroom', 20, 30)
        self.assertEqual([(t, r['speaker'], r['to_level']) for t, r in li.rows], [('music_volume_changes', 'Bathroom', 30)])
        self.assertTrue(li.lost.is_set())


class MissingSpeakerTest(unittest.TestCase):
    """One speaker off the network: the other keeps its connection until there is something to reconnect for."""

    def listen(self, looks, lose_after=None):
        import asyncio
        from unittest import mock
        li = Listener.__new__(Listener)
        looked = []

        async def discover(loop, full):
            looked.append(1)
            if lose_after == len(looked):
                li.lost.set()
            found = looks[min(len(looked), len(looks)) - 1]
            if not found:
                raise RuntimeError('no HomePod answered on the network')
            return [SimpleNamespace(name=n) for n in found]

        async def go():
            li.lost, li.loop = asyncio.Event(), asyncio.get_running_loop()
            await asyncio.wait_for(li.listen_without({'Bathroom'}, Outage()), 10)
        with mock.patch('listener.BACKOFF_MIN_S', 0.001), mock.patch('listener.BACKOFF_MAX_S', 0.004), \
                mock.patch('listener.hp.discover', discover), self.assertLogs('homepod-listener', 'WARNING') as logs:
            asyncio.run(go())
        return len(looked), [r.levelname for r in logs.records]

    def test_it_reconnects_only_when_the_missing_speaker_answers(self):
        looked, levels = self.listen([{'Living Room'}, set(), {'Living Room'}, {'Living Room', 'Bathroom'}])
        self.assertEqual(looked, 4)
        self.assertEqual(levels, ['WARNING', 'WARNING', 'ERROR', 'WARNING'], 'one error once the waits are at their longest')

    def test_losing_the_speaker_that_worked_ends_it_at_once(self):
        self.assertEqual(self.listen([{'Living Room'}], lose_after=2)[0], 2)


class OpenTest(unittest.TestCase):
    """A speaker that answers the probe but fails to connect must not keep the listener off the rest."""

    def run_open(self, broken, partial):
        import asyncio
        async def connect(conf, loop):
            if conf.name in broken:
                raise RuntimeError(f'{conf.name}: Failed to set up remote control channel')
            return SimpleNamespace(name=conf.name)
        real, hp.pyatv.connect = hp.pyatv.connect, connect
        real_sleep, hp.asyncio.sleep = hp.asyncio.sleep, lambda s: real_sleep(0)
        try:
            sp = hp.Speakers(None, [SimpleNamespace(name='Living Room'), SimpleNamespace(name='Bathroom')])
            asyncio.run(sp.open(partial=partial))
            return sp
        finally:
            hp.pyatv.connect, hp.asyncio.sleep = real, real_sleep

    def test_partial_keeps_the_speakers_that_connected(self):
        sp = self.run_open({'Bathroom'}, True)
        self.assertEqual(set(sp.atvs), {'Living Room'})
        self.assertEqual(set(sp.failed), {'Bathroom'})

    def test_partial_raises_when_no_speaker_connects(self):
        with self.assertRaises(RuntimeError):
            self.run_open({'Bathroom', 'Living Room'}, True)

    def test_a_command_still_needs_every_speaker(self):
        with self.assertRaises(RuntimeError):
            self.run_open({'Bathroom'}, False)


class RemovalTest(unittest.TestCase):
    def play(self, removed, age_s, now=10**9):
        at = datetime.datetime.fromtimestamp(now - age_s, datetime.timezone.utc).isoformat()
        return {'played_at': at, 'removed': removed}, now

    def test_a_removed_song_of_the_newest_queue_is_moved_past(self):
        p, now = self.play(['5'], 60)
        self.assertTrue(removal_applies(p, '5', now))
        self.assertFalse(removal_applies(p, '6', now))

    def test_an_old_queue_no_longer_removes_anything(self):
        p, now = self.play(['5'], REMOVED_FOR_S + 1)
        self.assertFalse(removal_applies(p, '5', now))

    def test_nothing_queued_or_no_song_id_removes_nothing(self):
        self.assertFalse(removal_applies(None, '5', 0))
        p, now = self.play(['5'], 60)
        self.assertFalse(removal_applies(p, None, now))


_hp_placed = hp.placed


class AddedTest(unittest.TestCase):
    def test_next_is_straight_after_the_song_playing(self):
        self.assertTrue(_hp_placed(['p', 'x', 'y', 'a'], ['x', 'y'], 'next'))
        self.assertFalse(_hp_placed(['p', 'a', 'x', 'y'], ['x', 'y'], 'next'))

    def test_next_still_counts_once_the_first_added_song_has_begun(self):
        self.assertTrue(_hp_placed(['x', 'y', 'a'], ['x', 'y'], 'next'))
        self.assertTrue(_hp_placed(['y', 'a'], ['x', 'y'], 'next'))

    def test_end_is_the_last_songs(self):
        self.assertTrue(_hp_placed(['p', 'a', 'x', 'y'], ['x', 'y'], 'end'))
        self.assertFalse(_hp_placed(['p', 'x', 'y', 'a'], ['x', 'y'], 'end'))


class AlreadyTest(unittest.TestCase):
    """already() decides that an add was done before, so a retry inserts nothing."""
    def test_next_songs_waiting_straight_after_the_song_playing_are_already_queued(self):
        self.assertTrue(hp.already(['p', 'x', 'y', 'a'], ['x', 'y'], 'next'))
        self.assertTrue(hp.already(['x', 'y', 'a'], ['x', 'y'], 'next'))

    def test_next_songs_anywhere_else_are_not(self):
        self.assertFalse(hp.already(['p', 'a', 'x', 'y'], ['x', 'y'], 'next'))
        self.assertFalse(hp.already(['p', 'x', 'a', 'y'], ['x', 'y'], 'next'))

    def test_one_song_that_is_playing_now_can_still_be_queued_next(self):
        self.assertFalse(hp.already(['x', 'a'], ['x'], 'next'))
        self.assertTrue(hp.already(['p', 'x', 'a'], ['x'], 'next'))

    def test_end_is_the_last_songs(self):
        self.assertTrue(hp.already(['p', 'a', 'x', 'y'], ['x', 'y'], 'end'))
        self.assertFalse(hp.already(['p', 'x', 'y', 'a'], ['x', 'y'], 'end'))


class FakeQueue:
    """A HomePod's queue over the MRP calls add() makes. `lost_reads` queue reads go unanswered first;
    `insert` is 'ok', 'lost' (inserted, answer never comes) or 'ignored' (no answer and nothing inserted)."""

    def __init__(self, queue, lost_reads=0, insert='ok'):
        self.queue, self.lost_reads, self.insert, self.inserts, self.reads = list(queue), lost_reads, insert, 0, 0

    async def send(self, msg, timeout=None):
        import asyncio
        import plistlib
        if msg.type == hp.pb.ProtocolMessage.PLAYBACK_QUEUE_REQUEST_MESSAGE:
            self.reads += 1
            if self.lost_reads:
                self.lost_reads -= 1
                raise asyncio.TimeoutError()
            r = msg.inner()
            items = [SimpleNamespace(identifier=f'c{c}', metadata=SimpleNamespace(iTunesStoreIdentifier=c))
                     for c in self.queue[r.location:r.location + r.length]]
            return SimpleNamespace(inner=lambda: SimpleNamespace(playbackQueue=SimpleNamespace(contentItems=items)))
        self.inserts += 1
        if self.insert != 'ignored':
            self.queue[1:1] = plistlib.loads(msg.inner().options.systemAppPlaybackQueueData)['PQst']
        if self.insert != 'ok':
            raise asyncio.TimeoutError()
        return SimpleNamespace(inner=lambda: SimpleNamespace(sendError=hp.pb.SendError.NoError, handlerReturnStatus=0))


class AddTest(unittest.TestCase):
    def run_add(self, fq, ids):
        import asyncio
        playing = SimpleNamespace(device_state=P, title='Desire')

        async def now():
            return playing

        async def describe(n):
            return n
        sp = SimpleNamespace(atvs={'L': SimpleNamespace(metadata=SimpleNamespace(playing=now))},
                             leader_of=lambda n: 'L', describe=describe)
        orig = hp.mrp, hp.asyncio.sleep, hp.ADD_VERIFY_S

        async def no_sleep(s):
            pass
        hp.mrp = lambda atv: SimpleNamespace(protocol=SimpleNamespace(send_and_receive=fq.send))
        hp.asyncio.sleep, hp.ADD_VERIFY_S = no_sleep, 0.05
        try:
            return asyncio.run(hp.add(sp, ['L'], ids, 'next'))
        finally:
            hp.mrp, hp.asyncio.sleep, hp.ADD_VERIFY_S = orig

    def test_the_queue_is_read_in_pages_past_one(self):
        fq = FakeQueue(['p'] + [str(i) for i in range(60)])
        self.assertRegex(self.run_add(fq, ['x']), '^Added 1 song')
        self.assertEqual(fq.queue[:3], ['p', 'x', '0'])

    def test_a_first_read_that_goes_unanswered_is_asked_again(self):
        fq = FakeQueue(['p', 'a'], lost_reads=1)
        self.assertRegex(self.run_add(fq, ['x', 'y']), '^Added 2 song')
        self.assertEqual(fq.queue, ['p', 'x', 'y', 'a'])

    def test_a_retry_of_an_add_already_done_inserts_nothing(self):
        fq = FakeQueue(['p', 'x', 'y', 'a'])
        self.assertTrue(self.run_add(fq, ['x', 'y']).startswith(hp.ALREADY_QUEUED))
        self.assertEqual((fq.inserts, fq.queue), (0, ['p', 'x', 'y', 'a']))

    def test_an_insert_whose_answer_is_lost_is_judged_by_the_queue(self):
        fq = FakeQueue(['p', 'a'], insert='lost')
        out = self.run_add(fq, ['x', 'y'])
        self.assertRegex(out, '^Added 2 song')
        self.assertIn(hp.SLOW_PREFIX, out)
        self.assertEqual(fq.queue, ['p', 'x', 'y', 'a'])

    def test_an_insert_with_no_answer_and_no_songs_fails_saying_a_retry_is_safe(self):
        fq = FakeQueue(['p', 'a'], insert='ignored')
        with self.assertRaisesRegex(RuntimeError, 'will not queue them twice'):
            self.run_add(fq, ['x', 'y'])


class FakeSpeakers:
    """A leader 'L' and a follower 'B' that plays along only after `join_after` reads of its own state."""

    def __init__(self, leader_state, join_after):
        self.reads, self.join_after, self.calls = 0, join_after, []
        lead = SimpleNamespace(device_state=leader_state, itunes_store_identifier=7)
        fake = self

        async def lead_playing():
            return lead

        async def follower_playing():
            fake.reads += 1
            on = leader_state == P and fake.reads > fake.join_after
            return SimpleNamespace(device_state=P if on else I, itunes_store_identifier=7 if on else None)

        async def record(*a):
            fake.calls.append(a)

        audio = SimpleNamespace(remove_output_devices=record, add_output_devices=record)
        self.atvs = {'L': SimpleNamespace(metadata=SimpleNamespace(playing=lead_playing), audio=audio),
                     'B': SimpleNamespace(metadata=SimpleNamespace(playing=follower_playing), audio=audio)}

    def uid(self, n):
        return n

    async def describe(self, n):
        return n if n == 'L' else ('B along' if self.reads > self.join_after else 'B NOT PLAYING')


class GroupTest(unittest.TestCase):
    def run_group(self, sp):
        import asyncio
        orig_set, orig_sleep = hp.set_group, hp.asyncio.sleep

        async def no_set(sp, names):
            pass

        async def no_sleep(s):
            pass
        hp.set_group, hp.asyncio.sleep = no_set, no_sleep
        try:
            return asyncio.run(hp.group(sp, ['L', 'B']))
        finally:
            hp.set_group, hp.asyncio.sleep = orig_set, orig_sleep

    def test_a_follower_still_joining_is_waited_for_not_reported_silent(self):
        sp = FakeSpeakers(P, join_after=8)
        self.assertEqual(self.run_group(sp), 'L\nB along')
        self.assertEqual(sp.calls, [])

    def test_a_follower_that_never_plays_along_fails_naming_it(self):
        sp = FakeSpeakers(P, join_after=10 ** 6)
        with self.assertRaisesRegex(RuntimeError, 'B .*did not play along'):
            self.run_group(sp)
        self.assertEqual(len(sp.calls), 2)  # taken out and re-added once

    def test_grouping_with_nothing_playing_does_not_wait(self):
        sp = FakeSpeakers(I, join_after=0)
        self.assertEqual(self.run_group(sp), 'L\nB NOT PLAYING')
        self.assertEqual(sp.reads, 0)


class StartQueueTest(unittest.TestCase):
    """start_queue decides by the song playing, not by the command's answer."""
    def run_start(self, send, playing_after):
        import asyncio
        reads = {'n': 0}

        class Meta:
            async def playing(self):
                reads['n'] += 1
                on = reads['n'] > playing_after
                return SimpleNamespace(device_state=P if on else I, itunes_store_identifier='11' if on else None)
        sp = SimpleNamespace(atvs={'L': SimpleNamespace(metadata=Meta())})
        orig_mrp, orig_sleep = hp.mrp, hp.asyncio.sleep

        async def no_sleep(s):
            pass
        hp.mrp = lambda atv: SimpleNamespace(protocol=SimpleNamespace(send_and_receive=send))
        hp.asyncio.sleep = no_sleep
        try:
            return asyncio.run(hp.start_queue(sp, 'L', ['11', '12'], False))
        finally:
            hp.mrp, hp.asyncio.sleep = orig_mrp, orig_sleep

    @staticmethod
    async def late(msg, timeout=None):
        import asyncio
        raise asyncio.TimeoutError()

    @staticmethod
    async def answered(msg, timeout=None):
        return SimpleNamespace(inner=lambda: SimpleNamespace(sendError=hp.pb.SendError.NoError))

    def test_a_late_answer_with_the_queue_playing_is_a_start(self):
        self.assertEqual(self.run_start(self.late, playing_after=8), (True, False))

    def test_a_late_answer_with_nothing_playing_is_not_a_start(self):
        self.assertEqual(self.run_start(self.late, playing_after=10 ** 6), (False, False))

    def test_an_answered_queue_that_plays_is_a_start(self):
        self.assertEqual(self.run_start(self.answered, playing_after=2), (True, True))

    def test_a_refused_queue_raises(self):
        async def refused(msg, timeout=None):
            return SimpleNamespace(inner=lambda: SimpleNamespace(sendError=hp.pb.SendError.NoSuchPlayer if hasattr(hp.pb.SendError, 'NoSuchPlayer') else 1))
        with self.assertRaisesRegex(RuntimeError, 'refused the queue'):
            self.run_start(refused, playing_after=0)


class KnockTest(unittest.TestCase):
    """pyatv's abandoned wake-up knock on a speaker that is off Wi-Fi is counted, not raised; any other
    unretrieved task exception still reaches asyncio's handler, which logs it as an error."""

    def _ctx(self, coro_fn, exc, patch_connect=False):
        import asyncio
        from pyatv.support import knock

        async def fail(*a, **k):
            raise exc
        orig = knock.asyncio.open_connection
        if patch_connect:
            knock.asyncio.open_connection = fail
        loop = asyncio.new_event_loop()
        try:
            task = loop.create_task(coro_fn())
            loop.run_until_complete(asyncio.wait([task]))
            task.exception()  # retrieved here, so this test's own task is not reported at collection
        finally:
            loop.close()
            knock.asyncio.open_connection = orig
        return {'message': 'Task exception was never retrieved', 'exception': exc, 'future': task}

    def test_a_knock_on_a_host_that_is_down_is_an_occurrence(self):
        import errno
        from pyatv.support import knock
        exc = OSError(errno.EHOSTDOWN, 'Host is down')
        ctx = self._ctx(lambda: knock._async_knock('10.0.0.2', 7000, 1), exc, patch_connect=True)
        self.assertIs(ctx['future'].exception(), exc)
        self.assertTrue(knock_gave_up(ctx))
        calls = []
        with self.assertLogs('homepod-listener', 'WARNING') as logs:
            loop_exception(SimpleNamespace(default_exception_handler=calls.append), ctx)
        self.assertEqual(calls, [])
        self.assertEqual(logs.records[0].levelname, 'WARNING')
        self.assertIn('did not answer the wake-up knock', logs.output[0])

    def test_any_other_unretrieved_exception_goes_to_the_default_handler(self):
        exc = OSError(64, 'Host is down')

        async def something_else():
            raise exc
        ctx = self._ctx(something_else, exc)
        self.assertFalse(knock_gave_up(ctx))
        calls = []
        loop_exception(SimpleNamespace(default_exception_handler=calls.append), ctx)
        self.assertEqual(calls, [ctx])

    def test_a_knock_failing_with_a_non_os_error_goes_to_the_default_handler(self):
        from pyatv.support import knock
        exc = RuntimeError('boom')
        ctx = self._ctx(lambda: knock._async_knock('10.0.0.2', 7000, 1), exc, patch_connect=True)
        self.assertFalse(knock_gave_up(ctx))
