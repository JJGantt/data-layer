#!/usr/bin/env python3
"""The HomePod listener (README § The HomePod listener): records everything that plays on the HomePods,
whoever started it (Siri, the assistant, his phone), into music_listens, every volume change into
music_volume_changes, and each skip into music_skips, which the queue builder weighs. A song taken out of
the queue in the hub's music pane is moved past when it begins.

    listener.py pi              the primary, a systemd service on the Pi
    listener.py mac --fallback  the Mac's launchd job: connected the whole time, but writes only while the
                                Pi's presence (worker_presence 'homepod-listener-pi') is stale, and reports
                                that it is doing so

Nothing polls the speakers: each HomePod pushes its now-playing and volume to this connection. The one
timer is the presence beat (and the responder's heartbeat) every PRESENCE_EVERY_S.
"""
import asyncio
import datetime
import ipaddress
import json
import logging
import os
import sys
import time

import ifaddr
import pyatv
import requests
from pyatv.const import DeviceState

import ops_report as ops

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import homepods as hp  # noqa: E402

SKIP_MARGIN_S = 10        # a song left with more than this still to play, for the next one, was skipped
REPLACED_WINDOW_S = 20    # a music_plays row this recent means the assistant replaced the queue
REMOVED_FOR_S = 12 * 3600 # a queue's removals stop applying once it is this old (50 songs is ~3.5 h)
PRESENCE_EVERY_S = 60
PRIMARY_STALE_S = 180
BACKOFF_MIN_S = 5         # reconnect waits double from this...
BACKOFF_MAX_S = 300       # ...to this, and a failure still there at the cap is raised as an error
log = logging.getLogger('homepod-listener')


class LateReply(logging.Filter):
    """pyatv warns 'Got response without having a request: <the whole response>' when a HomePod answers a
    request it has already timed out, just before the 'no response to CSeq N' drop that request causes.
    The response carries its Date header, whose weekday and month name survive the responder's
    fingerprinting, so the raw line is a new signal every day and no watch on it holds. This keeps the
    warning (it is still reported as an occurrence) and rewrites it to a stable line."""

    def filter(self, record):
        if record.msg == 'Got response without having a request: %s' and record.args:
            r = record.args[0]
            headers = getattr(r, 'headers', None) or {}
            record.msg = 'a HomePod answered a request that had already timed out (%s %s, CSeq %s)'
            record.args = (getattr(r, 'protocol', '?'), getattr(r, 'code', '?'), headers.get('CSeq', 'none'))
        return True


def knock_gave_up(context):
    """True for the one unretrieved task pyatv leaves behind on purpose: its unicast scan 'knocks' on a
    speaker's ports to wake it, and when the address answers EHOSTDOWN or EHOSTUNREACH (the speaker is off
    Wi-Fi) `_async_knock` re-raises to abort the knock, in a task nobody awaits, so asyncio logs 'Task
    exception was never retrieved' at ERROR (#2328). The scan just misses that speaker, which the
    reconnect already handles (`listening without <name>`)."""
    exc, task = context.get('exception'), context.get('future')
    coro = getattr(task, 'get_coro', lambda: None)() if task is not None else None
    return isinstance(exc, OSError) and getattr(coro, '__qualname__', '') == '_async_knock'


def loop_exception(loop, context):
    """The loop's handler for exceptions nothing retrieved: pyatv's abandoned knock is an occurrence, and
    everything else goes to asyncio's own handler, which logs it as an error."""
    if knock_gave_up(context):
        log.warning('a HomePod did not answer the wake-up knock: %s', context['exception'])
    else:
        loop.default_exception_handler(context)


def utc(t=None):
    return datetime.datetime.fromtimestamp(t if t is not None else time.time(), datetime.timezone.utc).isoformat()


class Tracker:
    """What one group leader is playing. `update` takes each now-playing push and answers with the listen
    that just ended (or None) and whether a new one began. Pure, so the rules are testable."""

    def __init__(self):
        self.cur = None

    def _end(self, now, reason):
        c, self.cur = self.cur, None
        if reason == 'next' and c.get('removed'):
            reason = 'removed'   # moved past because it was taken out of the queue: already counted as a skip
        return {**c, 'heard': round(self._heard_of(c, now)), 'ended': now, 'reason': reason}

    @staticmethod
    def _heard_of(c, now):
        h = c['pos'] + (now - c['pos_at'] if c['playing'] else 0)
        return max(0, min(h, c['duration'] or h))

    def update(self, now, state, song_id, title, artist, album, position, duration):
        playing = state == DeviceState.Playing
        has_track = bool(title) and state in (DeviceState.Playing, DeviceState.Paused, DeviceState.Loading)
        if not has_track:
            return (self._end(now, 'stopped') if self.cur else None), None
        same = self.cur and (self.cur['song_id'] == song_id if song_id else self.cur['title'] == title)
        if same:
            c = self.cur
            if position is not None:
                c['pos'], c['pos_at'] = position, now
            elif c['playing']:
                c['pos'], c['pos_at'] = self._heard_of(c, now), now
            c['playing'] = playing
            if duration:
                c['duration'] = duration
            return None, None
        ended = self._end(now, 'next' if self.cur['playing'] else 'stopped') if self.cur else None
        self.cur = {'song_id': song_id, 'title': title, 'artist': artist, 'album': album, 'started': now,
                    'pos': position or 0, 'pos_at': now, 'playing': playing, 'duration': duration}
        return ended, self.cur


def skipped(listen):
    return listen['reason'] == 'next' and bool(listen['duration']) and listen['heard'] < listen['duration'] - SKIP_MARGIN_S


def removal_applies(play, song_id, now):
    """Whether `song_id`, just begun, was taken out of the newest queue (`play`, its music_plays row) in the
    hub's music pane, so the listener should move past it (data-layer src/musicQueueEdit.ts)."""
    if not play or not song_id or song_id not in (play.get('removed') or []):
        return False
    return now - datetime.datetime.fromisoformat(play['played_at']).timestamp() < REMOVED_FOR_S


def replaced_filter(at):
    """The music_plays query that finds a queue the assistant put on just before `at`."""
    return {'played_at': f'gte.{utc(at - REPLACED_WINDOW_S)}', 'select': 'id', 'limit': '1'}


class Outage:
    """Reconnecting after a dropped or failed connection. A HomePod that drops off Wi-Fi for a minute is
    healed by the next attempt, so each failed attempt is an occurrence; once the waits have reached
    BACKOFF_MAX_S and the speakers still do not answer (about five minutes), it is an error, once per
    outage."""

    def __init__(self):
        self.connected()

    def connected(self):
        self.backoff, self.raised = BACKOFF_MIN_S, False

    def failed(self):
        """(seconds to wait before the next attempt, whether to raise this failure as an error)"""
        wait = self.backoff
        error = wait >= BACKOFF_MAX_S and not self.raised
        self.raised = self.raised or error
        self.backoff = min(self.backoff * 2, BACKOFF_MAX_S)
        return wait, error


def networks():
    """The private IPv4 networks this machine is on now, loopback and Tailscale left out."""
    found = [ipaddress.IPv4Interface(f'{a.ip}/{a.network_prefix}') for ad in ifaddr.get_adapters() for a in ad.ips if a.is_IPv4]
    return [i.network for i in found if i.ip.is_private and not i.ip.is_loopback and not i.ip.is_link_local]


class Away:
    """Whether the fallback has left the speakers' network. The Mac goes out of the house, and there no
    HomePod can answer, which is not the speakers failing. Judged only after a connect has failed, so a
    speaker that answers at a new address is found first."""

    def __init__(self):
        self.now = False

    def check(self, speakers, nets):
        """Whether it is away, given the speakers' known addresses and this machine's networks. With no
        network at all (just woken, Wi-Fi off) the last answer stands."""
        if speakers and nets:
            self.now = not any(ipaddress.ip_address(s) in n for s in speakers for n in nets)
        return self.now


class Db:
    """Supabase over REST, with the service key from data-layer's .env (or the environment)."""

    def __init__(self):
        env = {}
        try:
            with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '.env')) as f:
                env = dict(l.strip().split('=', 1) for l in f if '=' in l and not l.lstrip().startswith('#'))
        except OSError:
            pass
        self.url = (os.environ.get('SUPABASE_URL') or env.get('SUPABASE_URL') or 'https://felyggqjjhltwokdfhop.supabase.co') + '/rest/v1'
        key = os.environ.get('SUPABASE_KEY') or env.get('SUPABASE_KEY')
        if not key:
            raise RuntimeError('SUPABASE_KEY is not set (data-layer/.env)')
        self.h = {'apikey': key, 'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'}

    def _req(self, method, path, **kw):
        r = requests.request(method, f'{self.url}/{path}', headers={**self.h, **kw.pop('headers', {})}, timeout=15, **kw)
        if r.status_code >= 300:
            raise RuntimeError(f'Supabase {method} {path.split("?")[0]} -> {r.status_code} {r.text[:200]}')
        return r.json() if r.text else None

    def insert(self, table, row):
        return self._req('POST', table, json=row, headers={'Prefer': 'return=representation'})[0]

    def patch(self, table, row_id, row):
        self._req('PATCH', f'{table}?id=eq.{row_id}', json=row)

    def rpc(self, fn, args):
        return self._req('POST', f'rpc/{fn}', json=args)

    def get(self, table, **filters):
        # Filters go through `params` so requests encodes them: a raw '+00:00' in the URL reaches PostgREST
        # as a space and the query fails.
        return self._req('GET', table, params=filters)

    def beat(self, worker, info):
        self._req('POST', 'worker_presence', json={'worker': worker, 'last_seen': utc(), 'info': info},
                  headers={'Prefer': 'resolution=merge-duplicates'})


class Listener:
    def __init__(self, machine, fallback):
        self.machine, self.fallback, self.db = machine, fallback, Db()
        self.trackers, self.open_rows = {}, {}   # by leader name
        self.sp, self.lost = None, asyncio.Event()
        self.away = Away()

    # -- whether this machine records right now --
    def recording(self):
        if not self.fallback:
            return True
        rows = self.db.get('worker_presence', worker='eq.homepod-listener-pi', select='last_seen')
        fresh = rows and time.time() - datetime.datetime.fromisoformat(rows[0]['last_seen']).timestamp() < PRIMARY_STALE_S
        if fresh:
            return False
        log.error('HomePod listener on the Pi is not running; the %s is recording instead', self.machine)
        return True

    def replaced(self, at):
        return bool(self.db.get('music_plays', **replaced_filter(at)))

    def removed(self, song_id):
        rows = self.db.get('music_plays', select='played_at,removed', order='played_at.desc', limit='1')
        return removal_applies(rows[0] if rows else None, song_id, time.time())

    async def move_past(self, name, title):
        try:
            await self.sp.atvs[name].remote_control.next()
            print(f'{utc()} moved past {title}: it was removed from the queue', flush=True)
        except Exception:
            log.exception('moving past %s, removed from the queue, failed on %s', title, name)

    # -- events --
    def leader(self, name):
        """The leader of `name`'s group, or None when a connection came up without the protocol that lists a speaker's
        outputs (pyatv NotSupportedError on output_devices). Such a connection stays that way until it is made again,
        so it is counted and the speakers are reconnected; the next push after that is recorded as usual."""
        try:
            return self.sp.leader_of(name)
        except pyatv.exceptions.NotSupportedError as e:
            log.warning('a HomePod connection cannot list its outputs (%s); reconnecting', e)
            self.lost.set()
            return None

    def on_playing(self, name, p):
        try:
            leader = self.leader(name)
            if leader is None:
                return
            if leader != name:
                # A speaker playing along reports its leader's song; the leader records it. One that was
                # recording on its own (its leader was unreachable) hands the song back without a write.
                self.trackers.pop(name, None)
                self.open_rows.pop(name, None)
                return
            t = self.trackers.setdefault(name, Tracker())
            ended, started = t.update(time.time(), p.device_state, str(p.itunes_store_identifier or '') or None,
                                      p.title, p.artist, p.album, p.position, p.total_time)
            if not (ended or started) or not self.recording():
                return
            if ended:
                if ended['reason'] == 'next' and self.replaced(ended['ended']):
                    ended['reason'] = 'replaced'
                row_id = self.open_rows.pop(name, None)
                fields = {'ended_at': utc(ended['ended']), 'heard_s': ended['heard'], 'duration_s': ended['duration'],
                          'end_reason': ended['reason'], 'skipped': skipped(ended)}
                if row_id:
                    self.db.patch('music_listens', row_id, fields)
                else:   # began before this machine was recording
                    self.db.insert('music_listens', {'machine': self.machine, 'speaker': name, 'catalog_id': ended['song_id'],
                                   'title': ended['title'], 'artist': ended['artist'], 'album': ended['album'],
                                   'started_at': utc(ended['started']), **fields})
                if fields['skipped'] and ended['song_id']:
                    n = self.db.rpc('music_skip', {'song': ended['song_id']})
                    print(f'{utc()} skipped {ended["artist"]} - {ended["title"]} at {ended["heard"]}/{ended["duration"]}s ({n} skips)', flush=True)
            if started:
                if self.removed(started['song_id']):
                    started['removed'] = True
                    self.loop.create_task(self.move_past(name, started['title']))
                # A song already open (from before a restart, or recorded by another speaker of the group while
                # its leader was unreachable) keeps its one row: carry on with it.
                prior = self.db.get('music_listens', machine=f'eq.{self.machine}', ended_at='is.null',
                                    catalog_id=f'eq.{started["song_id"]}', select='id', order='id.desc', limit='1') if started['song_id'] else []
                if prior:
                    self.open_rows[name] = prior[0]['id']
                    return
                row = self.db.insert('music_listens', {'machine': self.machine, 'speaker': name, 'catalog_id': started['song_id'],
                                     'title': started['title'], 'artist': started['artist'], 'album': started['album'],
                                     'started_at': utc(started['started']), 'duration_s': started['duration']})
                self.open_rows[name] = row['id']
        except Exception:
            log.exception('recording what played on %s failed', name)

    def on_volume(self, name, old, new):
        try:
            if not self.recording():
                return
            cur = self.trackers.get(self.leader(name) or name, Tracker()).cur or {}
            self.db.insert('music_volume_changes', {'machine': self.machine, 'speaker': name,
                           'from_level': round(old) if old is not None else None, 'to_level': round(new),
                           'catalog_id': cur.get('song_id'), 'title': cur.get('title')})
        except Exception:
            log.exception('recording a volume change on %s failed', name)

    # -- connection --
    async def connect(self):
        loop = asyncio.get_running_loop()
        self.sp = hp.Speakers(loop, await hp.discover(loop, False))
        await self.sp.open(partial=True)
        me = self

        class L:
            def __init__(self, name):
                self.name = name

            def playstatus_update(self, _u, p):
                me.on_playing(self.name, p)

            def playstatus_error(self, _u, e):
                log.warning('now-playing push from %s failed: %s', self.name, e)

            def volume_update(self, old, new):
                me.on_volume(self.name, old, new)

            def outputdevices_update(self, old, new):
                pass

            def connection_lost(self, e):
                log.warning('lost the connection to %s: %s', self.name, e)
                me.lost.set()

            def connection_closed(self):
                me.lost.set()

        # pyatv holds listeners weakly: without these references they are collected and nothing arrives.
        self.listeners = []
        for name, atv in self.sp.atvs.items():
            l = L(name)
            self.listeners.append(l)
            atv.listener = l
            atv.audio.listener = l
            atv.push_updater.listener = l
            atv.push_updater.start()
        print(f'{utc()} listening to {", ".join(sorted(self.sp.atvs))}', flush=True)

    async def presence(self):
        while True:
            try:
                if not self.fallback:
                    self.db.beat('homepod-listener-pi', {'speakers': sorted(self.sp.atvs) if self.sp else []})
                ops.beat(PRESENCE_EVERY_S * 3, info={'away': True} if self.away.now else None)
            except Exception:
                log.exception('presence beat failed')
            await asyncio.sleep(PRESENCE_EVERY_S)

    def connect_failed(self, outage):
        """Reports a connect that reached no speaker; answers with the seconds to wait before the next."""
        was = self.away.now
        if self.fallback and self.away.check(hp.addresses(), networks()):
            if not was:
                log.warning("away from the HomePods' network; still trying every %d s", BACKOFF_MAX_S)
            outage.connected()   # back on their network, a failure is a new outage
            return BACKOFF_MAX_S
        wait, error = outage.failed()
        if error:
            log.exception('connecting to the HomePods keeps failing')
        else:
            log.warning('connecting to the HomePods failed, retrying', exc_info=True)
        return wait

    async def listen_without(self, missing, outage):
        """Listens to the speakers that answered and looks for the rest on the backoff a failed connect takes.
        Returns, to have every speaker connected again, once a missing one answers or a connection is lost: until
        then the speakers that work keep the connections they have."""
        while not self.lost.is_set():
            wait, error = outage.failed()
            (log.error if error else log.warning)(
                'listening without %s: it did not answer when connecting', ', '.join(sorted(missing)))
            try:
                await asyncio.wait_for(self.lost.wait(), wait)
            except asyncio.TimeoutError:
                try:
                    answered = {c.name for c in await hp.discover(self.loop, False)}
                except RuntimeError:   # none answered this look
                    continue
                if answered & missing:
                    return

    async def run(self):
        self.loop = asyncio.get_running_loop()
        self.loop.set_exception_handler(loop_exception)
        self.loop.create_task(self.presence())
        outage = Outage()
        while True:
            wait = BACKOFF_MIN_S
            try:
                self.lost.clear()
                await self.connect()
                self.away.now = False
                missing = hp.known() - set(self.sp.atvs)
                if missing:
                    for name, e in self.sp.failed.items():
                        log.info('%s failed to connect: %r', name, e)
                    await self.listen_without(missing, outage)
                    wait = BACKOFF_MIN_S
                else:
                    outage.connected()
                    await self.lost.wait()
            except Exception:
                wait = self.connect_failed(outage)
            if self.sp:
                self.sp.close()
                self.sp = None
            await asyncio.sleep(wait)


def main():
    machine = sys.argv[1] if len(sys.argv) > 1 else None
    if not machine:
        sys.exit('usage: listener.py <machine> [--fallback]')
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    ops.install(machine=machine, service='homepod-listener')
    logging.getLogger('pyatv.support.http').addFilter(LateReply())
    asyncio.run(Listener(machine, '--fallback' in sys.argv).run())


if __name__ == '__main__':
    main()
