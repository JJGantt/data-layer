#!/usr/bin/env python3
"""The HomePods, over Apple's Media Remote protocol (pyatv). One request per run.

    homepods.py '<json args>'   ->  prints {"ok": true, "text": ...} or {"ok": false, "error": ...}

Playing music never streams from this machine: `play` sends the HomePod the same "play these Apple Music
tracks" command an iPhone sends when it hands music over (SetPlaybackQueue with an iTunesStoreTracklist
queue), and the HomePod fetches and plays them itself. README § The HomePods.
"""
import asyncio
import json
import os
import plistlib
import random
import sys
import uuid

import pyatv
from pyatv.const import DeviceState, RepeatState, ShuffleState
from pyatv.protocols.mrp import messages, protobuf as pb

CACHE = os.path.expanduser('~/.cache/homepods.json')
SCAN_S = 3
RETRY_S = (2, 4, 8)
# MRSystemAppPlaybackQueue type 3 is iTunesStoreTracklist; the keys are what MediaRemote's
# MRSystemAppPlaybackQueueCreateExternalRepresentation writes for one (PQst the store ids, PQip "play now").
QUEUE_TYPE_STORE_TRACKLIST = 3
VERIFY_S = 15
ACK_S = 5  # pyatv's default wait for a command's answer


def queue_blob(ids, shuffle=False, play_now=True):
    # PQts is the shuffle mode (MRP ShuffleMode: 0 unknown, 1 off, 3 songs).
    return plistlib.dumps({'PQty': QUEUE_TYPE_STORE_TRACKLIST, 'PQst': [str(i) for i in ids], 'PQip': play_now,
                           'PQts': 3 if shuffle else 0, 'PQtr': 0, 'PQri': 0}, fmt=plistlib.FMT_BINARY)


def is_homepod(conf):
    return conf.device_info.model.name.startswith('HomePod')


async def discover(loop, full):
    """Every HomePod on the network. The addresses are cached, because a unicast probe of known
    addresses takes about 0.1 s and a multicast scan takes the whole SCAN_S; a full scan runs when the
    cache is empty, misses a speaker it knew, or `full` asks for one (a speaker named that the cache
    does not know), which is how a new HomePod is found."""
    cached = _cache()
    probed = []
    if cached and not full:
        probed = [c for c in await pyatv.scan(loop, hosts=list(cached.values()), timeout=SCAN_S) if is_homepod(c)]
        if {c.name for c in probed} >= set(cached):
            return probed
    confs = combined(probed, [c for c in await pyatv.scan(loop, timeout=SCAN_S) if is_homepod(c)])
    # A HomePod's own reconnect takes several seconds, so before giving up re-probe the known addresses
    # (unicast, which crosses a router that drops multicast) a few times over about 14 s.
    for wait in RETRY_S if cached and not confs else ():
        await asyncio.sleep(wait)
        confs = [c for c in await pyatv.scan(loop, hosts=list(cached.values()), timeout=SCAN_S) if is_homepod(c)]
        if confs:
            break
    if not confs:
        raise RuntimeError('no HomePod answered on the network')
    # Merged, never replaced: a speaker that missed one scan (a HomePod's own reconnect takes a few
    # seconds) stays known, so the next probe still looks for it instead of settling for the rest.
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    with open(CACHE, 'w') as f:
        json.dump(merged(cached, confs), f)
    return confs


def combined(probed, scanned):
    """The speakers a probe of cached addresses found plus those a multicast scan found, the scan's
    answer winning for a speaker both found. The probe's are kept because multicast does not cross every
    network (a router that isolates its Wi-Fi clients drops it), so a scan can come back empty while a
    speaker the probe reached is answering: one speaker mid-reconnect must not hide the other."""
    return list({**{c.name: c for c in probed}, **{c.name: c for c in scanned}}.values())


def merged(cached, confs):
    """The address cache after a scan: every speaker known before, at the address it answered from now."""
    return {**cached, **{c.name: str(c.address) for c in confs}}


def _cache():
    try:
        with open(CACHE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def known():
    """The names of every HomePod the cache knows."""
    return set(_cache())


def addresses():
    """The address each HomePod the cache knows last answered from."""
    return list(_cache().values())


class Speakers:
    """Open connections to every HomePod, so group membership can be read from all sides."""

    def __init__(self, loop, confs):
        self.loop, self.confs, self.atvs, self.failed = loop, {c.name: c for c in confs}, {}, {}

    async def open(self, partial=False):
        """Connect to every speaker. With `partial`, a speaker whose connect fails is left out (its error
        kept in `self.failed`) and only every speaker failing raises: a speaker that answers the probe and
        then fails to connect must not keep the listener off the others."""
        async def one(name, conf):
            self.atvs[name] = await pyatv.connect(conf, self.loop)
        names = list(self.confs)
        results = await asyncio.gather(*(one(n, self.confs[n]) for n in names), return_exceptions=partial)
        self.failed = {n: r for n, r in zip(names, results or []) if isinstance(r, BaseException)}
        if self.failed and not self.atvs:
            raise next(iter(self.failed.values()))
        await asyncio.sleep(1.0)  # the device pushes its now-playing and group state just after connecting

    def close(self):
        for a in self.atvs.values():
            a.close()

    def uid(self, name):
        return self.confs[name].device_info.output_device_id

    def names(self, wanted):
        if not wanted:
            # The full-size HomePod first, so it leads a group of every speaker: the leader fetches the
            # stream and relays it to the rest, and alphabetical order would hand that to the mini.
            return sorted(self.confs, key=lambda n: (self.confs[n].device_info.model.name != 'HomePod', n))
        out = []
        for w in wanted:
            if w not in self.confs:
                raise RuntimeError(f'no HomePod named {w!r}; there are: {", ".join(sorted(self.confs))}')
            out.append(w)
        return out

    def outputs(self, name):
        return [d.identifier for d in self.atvs[name].audio.output_devices]

    def leader_of(self, name):
        """The HomePod whose playback this one is part of: itself, or the one whose group includes it."""
        uid = self.uid(name)
        for other in self.atvs:
            if other != name and uid in self.outputs(other) and len(self.outputs(other)) > 1:
                return other
        return name

    def members(self, leader):
        by_uid = {self.uid(n): n for n in self.confs}
        got = [by_uid[u] for u in self.outputs(leader) if u in by_uid]
        return got or [leader]

    def receiving(self, name):
        """Whether this HomePod says it is taking an AirPlay stream, as of connecting."""
        return bool(mrp(self.atvs[name]).protocol.device_info.inner().isAirplayActive)

    async def describe(self, name):
        atv = self.atvs[name]
        leader = self.leader_of(name)
        vol = atv.audio.volume
        line = f'{name}: volume {round(vol) if vol is not None else "?"}'
        p = await atv.metadata.playing()
        state = p.device_state.name.lower() if p.device_state else 'idle'
        if leader != name:
            # A follower is described by its OWN now-playing, not the leader's claim that it is grouped:
            # a speaker can stay in the leader's group list while playing nothing.
            lp = await self.atvs[leader].metadata.playing()
            if lp.device_state == DeviceState.Playing and not following(p, lp):
                return line + (f', NOT PLAYING although grouped with {leader} ({state}'
                               f'{", no AirPlay stream" if not self.receiving(name) else ""})')
            return line + f', {state} along with {leader}'
        line += f', {state}'
        if p.title:
            line += f': {p.title}' + (f' — {p.artist}' if p.artist else '') + (f' [{p.album}]' if p.album else '')
            if p.position is not None and p.total_time:
                line += f' ({p.position}/{p.total_time}s)'
            if p.shuffle not in (None, ShuffleState.Off):
                line += ', shuffle on'
            if p.repeat not in (None, RepeatState.Off):
                line += ', repeat ' + ('one' if p.repeat == RepeatState.Track else 'all')
        app = atv.metadata.app
        if app and app.identifier and app.identifier != 'com.apple.Music':
            line += f' (from {app.identifier})'
        group = self.members(name)
        if len(group) > 1:
            line += f'; grouped with {", ".join(g for g in group if g != name)}'
        return line


def following(p, lp):
    """Whether a follower's own now-playing shows it playing the leader's song."""
    return p.device_state == DeviceState.Playing and p.itunes_store_identifier == lp.itunes_store_identifier


async def set_group(sp, names):
    """Make names[0] lead a group of exactly `names`, taking each out of any other group first."""
    leader = names[0]
    for other in sp.atvs:
        if other in names:
            continue
        stolen = [sp.uid(n) for n in names if sp.uid(n) in sp.outputs(other)]
        if stolen and len(sp.outputs(other)) > 1:
            await sp.atvs[other].audio.remove_output_devices(*stolen)
    if set(sp.outputs(leader)) != {sp.uid(n) for n in names}:
        await sp.atvs[leader].audio.set_output_devices(*[sp.uid(n) for n in names])


def mrp(atv):
    """pyatv's MRP remote-control object, which owns the protocol connection the queue is sent on."""
    stack, seen = [atv], set()
    while stack:
        o = stack.pop()
        if id(o) in seen:
            continue
        seen.add(id(o))
        if type(o).__name__ == 'MrpRemoteControl':
            return o
        vals = o if isinstance(o, (list, tuple)) else list(o.values()) if isinstance(o, dict) else \
            list(vars(o).values()) if hasattr(o, '__dict__') else []
        stack.extend(v for v in vals if isinstance(v, (list, tuple, dict)) or hasattr(v, '__dict__'))
    raise RuntimeError('this pyatv has no MRP remote control for the HomePod')


LEVELS = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'levels.json')


def levels():
    with open(LEVELS) as f:
        return json.load(f)


def targets(names, value=None, level=None, exact=False):
    """The volume each speaker is set to. `level` (a preset) or `value` is the overall level, which
    each speaker scales by its ratio in levels.json, since the rooms need different settings to sound
    balanced; `exact` sets `value` on each named speaker as it is. None when nothing was asked for."""
    cfg = levels()
    if level is not None:
        if level not in cfg['presets']:
            raise RuntimeError(f'no volume level {level!r}; there are: {", ".join(cfg["presets"])}')
        value = cfg['presets'][level]
    if value is None:
        return None
    ratio = {} if exact else cfg['ratio']
    return {n: round(max(0.0, min(100.0, float(value) * ratio.get(n, 1.0)))) for n in names}


async def set_volume(sp, volumes):
    """Each speaker's own volume, through its own connection (in a group, the leader's volume is its
    own speaker's, not the group's)."""
    for n, v in volumes.items():
        await sp.atvs[n].audio.set_volume(float(v))


async def wait_following(sp, name, leader):
    lp = await sp.atvs[leader].metadata.playing()
    for _ in range(VERIFY_S * 4):
        if following(await sp.atvs[name].metadata.playing(), lp):
            return True
        await asyncio.sleep(0.25)
    return False


async def check_members(sp, names, leader):
    """Every speaker in the group is playing the leader's song by its OWN now-playing. One that is not
    is taken out of the group and added back once; still silent after that is a failure."""
    missing = []
    for n in names:
        if n == leader or await wait_following(sp, n, leader):
            continue
        await sp.atvs[leader].audio.remove_output_devices(sp.uid(n))
        await sp.atvs[leader].audio.add_output_devices(sp.uid(n))
        if not await wait_following(sp, n, leader):
            p = await sp.atvs[n].metadata.playing()
            missing.append(f'{n} ({p.device_state.name.lower() if p.device_state else "idle"})')
    if missing:
        raise RuntimeError(f'{leader} is playing but {", ".join(missing)} did not play along, '
                           f'even after being re-added to the group')


async def play(sp, names, ids, shuffle, repeat, volumes):
    if not ids:
        raise RuntimeError('play needs song_ids (catalog ids)')
    if shuffle:
        # The HomePod starts a shuffled queue on the same track every time, so the order is drawn here.
        ids = random.sample(list(ids), len(ids))
    if volumes is None:
        # Nothing asked for: music already playing on these speakers keeps its volume, and music
        # starting from silence starts at the default level rather than wherever it was last left.
        states = [(await sp.atvs[sp.leader_of(n)].metadata.playing()).device_state for n in names]
        if DeviceState.Playing not in states:
            volumes = targets(names, level=levels()['default'])
    if volumes:
        # Before the queue, so the music starts at that level instead of jumping from the last one.
        await set_volume(sp, volumes)
    # A HomePod can stop taking new queues while still obeying transport commands (one wedged on a stalled
    # stream answered every SetPlaybackQueue as accepted and kept its old song), so a leader that does not
    # start the queue hands the lead to the next speaker rather than failing the whole request.
    stuck, slow = [], []
    for leader in names:
        order = [leader] + [n for n in names if n != leader]
        await set_group(sp, order)
        started, acked = await start_queue(sp, leader, ids, shuffle)
        if not acked:
            slow.append(leader)
        if started:
            break
        p = await sp.atvs[leader].metadata.playing()
        stuck.append(f'{leader} {"accepted" if acked else "did not answer"} the queue and did not start it within {VERIFY_S}s '
                     f'(now {p.device_state.name if p.device_state else "idle"}: {p.title or "nothing"})')
    else:
        raise RuntimeError('; '.join(stuck))
    names = order
    rc_iface = sp.atvs[leader].remote_control
    if shuffle is not None:
        await rc_iface.set_shuffle(ShuffleState.Songs if shuffle else ShuffleState.Off)
    if repeat is not None:
        await rc_iface.set_repeat(REPEAT[repeat])
    await check_members(sp, names, leader)
    out = '\n'.join([await sp.describe(n) for n in names])
    if stuck:
        # Played, but only by routing around a speaker: the caller reports this as an error.
        out += '\n' + STUCK_PREFIX + '; '.join(stuck) + f'; {leader} leads instead'
    if slow:
        # Played, but a HomePod answered the queue command late: the caller counts it as an occurrence.
        out += '\n' + SLOW_PREFIX + f'{", ".join(slow)} did not answer the queue within {ACK_S}s'
    return out


async def group(sp, names):
    """names[0] leads a group of `names`. A follower takes several seconds to pick up the leader's stream,
    so when the leader is playing, each member is waited on (and re-added once) until it plays along, as
    `play` does; describing it straight away reports a speaker still joining as not playing."""
    await set_group(sp, names)
    leader = names[0]
    if (await sp.atvs[leader].metadata.playing()).device_state == DeviceState.Playing:
        await check_members(sp, names, leader)
    else:
        await asyncio.sleep(1.0)
    return '\n'.join([await sp.describe(n) for n in names])


STUCK_PREFIX = 'LEADER STUCK: '
SLOW_PREFIX = 'SLOW ACK: '


async def start_queue(sp, leader, ids, shuffle):
    """Send the queue to `leader` and wait for its now-playing (pushed to this connection) to show one of
    these tracks actually playing: the command's answer only says the HomePod accepted it. Answers
    (started, acked). A HomePod can answer the command after ACK_S and still start the queue (Living Room
    started it seconds after the timeout), so a missing answer is not a failure: the playing song decides."""
    rc = mrp(sp.atvs[leader])
    msg = messages.command(pb.CommandInfo_pb2.SetPlaybackQueue, systemAppPlaybackQueueData=queue_blob(ids, bool(shuffle)))
    msg.inner().playerPath.client.bundleIdentifier = 'com.apple.Music'
    try:
        resp = (await rc.protocol.send_and_receive(msg, timeout=ACK_S)).inner()
    except asyncio.TimeoutError:
        resp = None
    if resp is not None and resp.sendError != pb.SendError.NoError:
        raise RuntimeError(f'the HomePod refused the queue: {pb.SendError.Enum.Name(resp.sendError)}')
    want = {str(i) for i in ids}
    for _ in range(VERIFY_S * 4):
        p = await sp.atvs[leader].metadata.playing()
        if p.device_state == DeviceState.Playing and str(p.itunes_store_identifier) in want:
            return True, resp is not None
        await asyncio.sleep(0.25)
    return False, resp is not None


NOTHING_QUEUED = 'Nothing is queued to add to.'
ALREADY_QUEUED = 'Already queued: '
# A page's answer takes the HomePod about 30 ms an item to build, and over twice that with artwork, which is
# why none is asked for. Small pages keep each answer far inside READ_S even while it is busy (a song
# changing, a queue it has just been given).
QUEUE_PAGE = 25
READ_S = 10
ADD_VERIFY_S = 15


class QueueReadTimeout(RuntimeError):
    pass


async def read_queue(rc):
    """The leader's queue as it stands, from the song playing on: [(content item id, catalog id)]. The
    request needs an identifier of its own, or the HomePod never answers it."""
    out = []
    while True:
        msg = messages.create(pb.PLAYBACK_QUEUE_REQUEST_MESSAGE, identifier=str(uuid.uuid4()).upper())
        r = msg.inner()
        r.location, r.length, r.includeMetadata, r.artworkWidth, r.artworkHeight = len(out), QUEUE_PAGE, True, 0, 0
        try:
            items = (await rc.protocol.send_and_receive(msg, timeout=READ_S)).inner().playbackQueue.contentItems
        except asyncio.TimeoutError:
            raise QueueReadTimeout(f'reading the queue got no answer in {READ_S}s (at item {len(out)})') from None
        out += [(c.identifier, str(c.metadata.iTunesStoreIdentifier)) for c in items]
        if len(items) < QUEUE_PAGE:
            return out


def placed(queue, want, where):
    """Whether `want` sits in `queue` (catalog ids, the song playing first) where it was put: `next` straight
    after the song playing, or already playing if the song changed meanwhile; `end` as the last songs."""
    n = len(want)
    if where == 'end':
        return queue[-n:] == want
    return any(queue[i:i + n - k] == want[k:] for k in range(n) for i in (0, 1))


def already(queue, want, where):
    """Whether an add of `want` has already been done: all of them still waiting where they go (`next`
    straight after the song playing, `end` last), or for `next`, the first of them playing and the rest
    after it. What makes a retried add, after one whose answer was lost, a no-op instead of a second copy."""
    n = len(want)
    if where == 'end':
        return queue[-n:] == want
    return queue[1:1 + n] == want or (n > 1 and queue[:n] == want)


async def add(sp, names, ids, where):
    """Put songs into the queue playing on the group of names[0] without interrupting it: `next` straight
    after the song playing (insertion position 0, Apple's Play Next), `end` after the queue's last song
    (position 0 anchored on that song's content item). Position 1 is Apple's Play Later, which lands after
    earlier Play Next songs but still ahead of the rest of the queue, and 3, though advertised, is refused.
    Answers once a read of the queue shows the songs where they were put. Songs already sitting there are
    not inserted again, so the add can be retried whatever happened to the last attempt."""
    if not ids:
        raise RuntimeError('add needs song_ids (catalog ids)')
    if where not in ('next', 'end'):
        raise RuntimeError('add needs `where`: next or end')
    leader = sp.leader_of(names[0])
    p = await sp.atvs[leader].metadata.playing()
    if p.device_state not in (DeviceState.Playing, DeviceState.Paused) or not p.title:
        return NOTHING_QUEUED   # not a failure: the caller plays the songs as a new queue instead
    rc = mrp(sp.atvs[leader])
    try:
        before = await read_queue(rc)
    except QueueReadTimeout:
        before = await read_queue(rc)   # nothing has been sent yet, so asking again is free
    want = [str(i) for i in ids]
    if already([c for _, c in before], want, where):
        return f'{ALREADY_QUEUED}{len(want)} song(s) were already {"next" if where == "next" else "at the end of the queue"} ' \
               f'on {leader}; nothing added. {len(before) - 1} still to come.\n' + await sp.describe(leader)
    opts = {'systemAppPlaybackQueueData': queue_blob(ids, play_now=False), 'playbackQueueInsertionPosition': 0}
    if where == 'end':
        opts['insertAfterContentItemID'] = before[-1][0]
    msg = messages.command(pb.CommandInfo_pb2.InsertIntoPlaybackQueue, **opts)
    msg.inner().playerPath.client.bundleIdentifier = 'com.apple.Music'
    try:
        resp = (await rc.protocol.send_and_receive(msg, timeout=ACK_S)).inner()
    except asyncio.TimeoutError:
        resp = None   # like the queue's answer to a play, it can come late: the queue read decides
    if resp is not None and (resp.sendError != pb.SendError.NoError or resp.handlerReturnStatus):
        raise RuntimeError(f'{leader} refused the songs: {pb.SendError.Enum.Name(resp.sendError)}, status {resp.handlerReturnStatus}')
    deadline = asyncio.get_event_loop().time() + ADD_VERIFY_S
    while asyncio.get_event_loop().time() < deadline:
        await asyncio.sleep(0.5)
        try:
            now = [c for _, c in await read_queue(rc)]
        except QueueReadTimeout:
            continue   # a read can go unanswered while the song changes; the next one is asked
        if placed(now, want, where):
            return f'Added {len(want)} song(s) {"to play next" if where == "next" else "to the end of the queue"} ' \
                   f'on {leader}; {len(now) - 1} still to come.\n' + await sp.describe(leader) + \
                   ('' if resp is not None else f'\n{SLOW_PREFIX}{leader} did not answer the insert within {ACK_S}s')
    if resp is None:
        raise RuntimeError(f'{leader} gave no answer to the insert command and its queue does not show the songs '
                           f'within {ADD_VERIFY_S}s; adding them again will not queue them twice')
    raise RuntimeError(f'{leader} accepted the songs but its queue does not show them {where} within {ADD_VERIFY_S}s')


REPEAT = {'off': RepeatState.Off, 'one': RepeatState.Track, 'all': RepeatState.All}
SETTLE_S = 6


async def transport(atv, op, args):
    rc = atv.remote_control
    before = await atv.metadata.playing()
    if op == 'pause':
        await rc.pause()
        done = lambda p: p.device_state in (DeviceState.Paused, DeviceState.Idle, DeviceState.Stopped)
    elif op == 'resume':
        await rc.play()
        done = lambda p: p.device_state == DeviceState.Playing
    elif op in ('next', 'previous'):
        await (rc.next() if op == 'next' else rc.previous())
        # previous restarts the song when it is a few seconds in, so either a new song or a rewind counts.
        done = lambda p: p.itunes_store_identifier != before.itunes_store_identifier or \
            (op == 'previous' and (p.position or 0) < (before.position or 0))
    elif op == 'shuffle':
        want = ShuffleState.Songs if args.get('on') else ShuffleState.Off
        await rc.set_shuffle(want)
        done = lambda p: (p.shuffle != ShuffleState.Off) == bool(args.get('on'))
    elif op == 'repeat':
        mode = REPEAT[args.get('mode', 'off')]
        await rc.set_repeat(mode)
        done = lambda p: p.repeat == mode
    elif op == 'seek':
        target = int(args.get('value') or 0)
        await rc.set_position(target)
        done = lambda p: p.position is not None and abs(p.position - target) <= 5
    else:
        raise RuntimeError(f'unknown op {op}')
    for _ in range(SETTLE_S * 4):
        if done(await atv.metadata.playing()):
            return
        await asyncio.sleep(0.25)
    p = await atv.metadata.playing()
    raise RuntimeError(f'{op} was sent but did not take effect within {SETTLE_S}s '
                       f'(now {p.device_state.name if p.device_state else "idle"}: {p.title or "nothing"})')


async def run(args):
    op = args.get('op')
    loop = asyncio.get_event_loop()
    confs = await discover(loop, full=False)
    if not {c.name for c in confs} >= set(args.get('speakers') or []):
        confs = await discover(loop, full=True)  # a speaker asked for by name that the cache does not know
    sp = Speakers(loop, confs)
    await sp.open()
    try:
        names = sp.names(args.get('speakers') or [])
        if op == 'status':
            return '\n'.join([await sp.describe(n) for n in names])
        if op == 'play':
            return await play(sp, names, args.get('song_ids') or [], args.get('shuffle'), args.get('repeat'),
                              targets(names, args.get('value'), args.get('level'), args.get('exact')))
        if op == 'add':
            return await add(sp, names, args.get('song_ids') or [], args.get('where') or 'end')
        if op == 'group':
            return await group(sp, names)
        if op == 'ungroup':
            for n in names:
                lead = sp.leader_of(n)
                if lead != n:
                    await sp.atvs[lead].audio.remove_output_devices(sp.uid(n))
                elif len(sp.members(n)) > 1:
                    await sp.atvs[n].audio.set_output_devices(sp.uid(n))
            await asyncio.sleep(1.0)
            return '\n'.join([await sp.describe(n) for n in sorted(sp.confs)])
        if op == 'volume':
            volumes = targets(names, args.get('value'), args.get('level'), args.get('exact'))
            if volumes:
                await set_volume(sp, volumes)
                await asyncio.sleep(0.5)
            return '\n'.join([await sp.describe(n) for n in names])
        # Transport commands go to the HomePod leading each named speaker's group, once per group, and
        # answer only once that HomePod's own state shows the change.
        leaders = list(dict.fromkeys(sp.leader_of(n) for n in names))
        for lead in leaders:
            await transport(sp.atvs[lead], op, args)
        return '\n'.join([await sp.describe(n) for n in leaders])
    finally:
        sp.close()


def where(e):
    """' at <function>:<line>' of the deepest frame in this file, so a bare timeout says which step waited."""
    tb, found = e.__traceback__, ''
    while tb:
        if tb.tb_frame.f_code.co_filename == __file__:
            found = f' at {tb.tb_frame.f_code.co_name}:{tb.tb_lineno}'
        tb = tb.tb_next
    return found


def main():
    args = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {'op': 'status'}
    try:
        out = {'ok': True, 'text': asyncio.run(run(args))}
    except Exception as e:  # the caller reports it; this process only says what failed
        out = {'ok': False, 'error': f'{type(e).__name__}: {e}' if str(e) else f'{type(e).__name__} (the HomePod did not answer in time){where(e)}'}
    print(json.dumps(out))


if __name__ == '__main__':
    main()
