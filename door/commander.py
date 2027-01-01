"""Lock and unlock the front door over Bluetooth (README § The front door; status-hub docs/DOOR.md §
Bluetooth commands).

The hub writes a door_commands row (data-layer 00226). This hears the INSERT over Supabase realtime,
claims the row (claimed_by set only where it is null, so one machine acts), sends the command to the
lock with pySwitchbot using the advertisement the listener last heard, and writes ok / ms / error. A
row it cannot act on (no key, no recent advertisement) is left unclaimed, so the hub's cloud fallback
takes it. Every machine running the listener runs this; whichever claims first acts.

A row is acted on only when its `token` was signed by the hub (hubsig.py); an unsigned or forged row
is reported and left alone.

The key is ~/.config/switchbot/lock-key.json ({mac, key_id, encryption_key}), written once by
door/fetch-lock-key.py. Without it this does nothing and says so once.

Realtime can go deaf while looking connected, so a slow backstop (BACKSTOP_S) checks the outcome: every
row inserted since its last pass that is older than GRACE_S and that realtime never delivered here is
reported, whoever ended up claiming it: as an error when the socket looked connected, and as an occurrence
(WARNING) when it was known to be down, since a machine that was asleep or offline cannot be sent anything
and another path carries the command. A row younger than GRACE_S is not judged, because realtime's
normal delay can put the backstop's read ahead of the frame. Rows from before this process first heard
realtime are not judged either: a machine that was off, or offline at boot, was never sent them. Unclaimed rows of the last RECENT_S
seconds are also acted on, since the hub only waits briefly (CLAIM_MS) before the cloud.

A subscription can vanish on the server while the socket stays up, and nothing says so. So it is joined anew
every RENEW_S (and RENEW_FIRST_S after connecting), the old one left only once the new one is confirmed, and a
missed row reconnects at once. The join's own `ok` proves nothing: only the `system` message that follows says
whether the subscription exists.
"""
import asyncio
import json
import logging
import os
import pathlib
import time
from datetime import datetime

import aiohttp
from switchbot import parse_advertisement_data
from switchbot.devices.lock import SwitchbotLockUltra

import hubsig

log = logging.getLogger("door.cmd")


def _short_reply_is_occurrence(record):
    """pySwitchbot refreshes the lock in a background task after an advert's sequence bumps, and logs a
    failed refresh at ERROR unless it was a BLE timeout or drop. A short status reply (the lock answered
    with nothing while a command held the link) fails its parser with IndexError instead: the same
    dropped exchange, healed by the next advert. Nothing here reads that refresh, so it is counted as an
    occurrence (WARNING, which ops_report files as one) rather than raised."""
    if record.levelno >= logging.ERROR and record.exc_info and isinstance(record.exc_info[1], IndexError):
        record.levelno, record.levelname = logging.WARNING, "WARNING"
    return True


logging.getLogger("switchbot.helpers").addFilter(_short_reply_is_occurrence)
KEY_FILE = pathlib.Path.home() / ".config/switchbot/lock-key.json"
FRESH_S = 30          # an advertisement older than this means the lock is out of range of this machine
COMMAND_TIMEOUT_S = 12
BACKSTOP_S = 60
RECENT_S = 10         # the backstop only takes rows this young: older ones the hub has already sent by cloud
GRACE_S = 3           # a row younger than this may still be on its way over realtime
TICK_S = 5
HEARTBEAT_S = 25
JOIN_S = 15           # a subscription the server has not confirmed in this long is given up on
SILENT_S = 70         # every heartbeat is answered, so a socket quieter than this is dead
RENEW_FIRST_S = 60    # a server that is restarting deletes the subscriptions of whoever rejoins while it starts
RENEW_S = 300


def _why(e):
    """An exception for the log. aiohttp prints a refused handshake with its URL, and that holds the key."""
    if isinstance(e, aiohttp.WSServerHandshakeError):
        return f"handshake refused with {e.status}"
    return str(e) or type(e).__name__


def _rest():
    url = os.environ.get("SUPABASE_URL", "https://felyggqjjhltwokdfhop.supabase.co").rstrip("/")
    key = os.environ["SUPABASE_KEY"]
    return url, {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}


class Commander:
    def __init__(self, machine, last):
        self.machine = machine
        self.last = last          # the listener's dict: "dev" and "adv" are the lock's latest advertisement
        self.key = None
        self.lock = asyncio.Lock()
        self.delivered = {}       # row id -> time.time() realtime delivered it
        self.reported = set()     # row ids already reported as missed
        self.refused = set()      # row ids already reported as not signed by the hub
        self.heard_at = None      # when realtime last sent anything
        self.down = []            # (from, to) of the times the socket was down, judged by the backstop
        self.topic = None         # the confirmed subscription, None while there is none
        self.topics = 0           # how many have been asked for: each gets its own name
        self.confirmed_at = None  # when the current one was confirmed
        self.checked_to = None    # rows inserted before this have been judged; None until realtime is first joined

    def load_key(self):
        try:
            k = json.loads(KEY_FILE.read_text())
            self.key = (k["key_id"], k["encryption_key"])
            return True
        except FileNotFoundError:
            log.warning("no Bluetooth key at %s: front-door commands from this machine are off until door/fetch-lock-key.py runs", KEY_FILE)
        except Exception as e:  # noqa: BLE001
            log.error("Bluetooth key at %s unreadable: %s", KEY_FILE, e)
        return False

    async def claim(self, session, row_id):
        url, h = _rest()
        q = f"{url}/rest/v1/door_commands?id=eq.{row_id}&claimed_by=is.null"
        body = {"claimed_by": self.machine, "claimed_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
        async with session.patch(q, headers={**h, "Prefer": "return=representation"}, json=body) as r:
            r.raise_for_status()
            return bool(await r.json())

    async def finish(self, session, row_id, ok, ms, error=None):
        url, h = _rest()
        body = {"ok": ok, "ms": ms, "error": error, "done_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
        async with session.patch(f"{url}/rest/v1/door_commands?id=eq.{row_id}", headers={**h, "Prefer": "return=minimal"}, json=body) as r:
            r.raise_for_status()

    def ready(self):
        dev, adv, heard = self.last.get("dev"), self.last.get("adv"), self.last.get("heard", 0)
        return self.key and dev is not None and adv is not None and time.monotonic() - heard < FRESH_S

    async def handle(self, session, row):
        if row.get("claimed_by"):
            return
        # Only the hub writes door_commands; anything else holding the service key could too, so a row
        # it did not sign is never sent to the lock, and is reported (hubsig.py).
        why = hubsig.verify(row.get("token"), "door_commands", [row.get("want")])
        if why:
            if row["id"] not in self.refused:
                self.refused.add(row["id"])
                log.error("refused door command %s (%s): %s", row["id"], row.get("want"), why)
            return
        if not self.ready():
            return
        try:
            if not await self.claim(session, row["id"]):
                return
        except Exception as e:  # noqa: BLE001
            log.error("claiming door command %s failed: %s", row["id"], e)
            return
        t0 = time.monotonic()
        want = row["want"]
        try:
            async with self.lock:
                parsed = parse_advertisement_data(self.last["dev"], self.last["adv"])
                device = SwitchbotLockUltra(self.last["dev"], self.key[0], self.key[1])
                if parsed:
                    device.update_from_advertisement(parsed)
                act = device.lock if want == "locked" else device.unlock
                ok = await asyncio.wait_for(act(), COMMAND_TIMEOUT_S)
            ms = int((time.monotonic() - t0) * 1000)
            await self.finish(session, row["id"], bool(ok), ms, None if ok else "lock refused the command")
            log.info("command %s %s (%s): %s in %d ms", row["id"], want, row.get("reason"), "ok" if ok else "refused", ms)
        except Exception as e:  # noqa: BLE001
            ms = int((time.monotonic() - t0) * 1000)
            log.warning("command %s %s over Bluetooth failed after %d ms: %s", row["id"], want, ms, e)
            try:
                await self.finish(session, row["id"], False, ms, f"{type(e).__name__}: {e}"[:300])
            except Exception as e2:  # noqa: BLE001
                log.error("recording a failed door command failed: %s", e2)

    def joined(self):
        """Realtime is up. The first time, rows are judged from here on; a later join keeps the point judged to, so a
        row missed while the socket was down is still reported."""
        if self.checked_to is None:
            self.checked_to = time.time()
        elif self.heard_at is not None:
            self.down.append((self.heard_at, time.time()))
        self.heard_at = time.time()

    async def backstop(self, session):
        """Judges the rows since the last pass. True when realtime left one out while it looked connected."""
        missed = False
        url, h = _rest()
        now = time.time()
        since = min(self.checked_to - 1, now - RECENT_S)
        q = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(since))   # "Z": a "+" in a query string reads as a space
        async with session.get(f"{url}/rest/v1/door_commands?at=gte.{q}&select=*", headers=h) as r:
            r.raise_for_status()
            rows = await r.json()
        judged_to = now - GRACE_S
        for row in rows:
            at = datetime.fromisoformat(row["at"]).timestamp()
            if self.checked_to - 1 <= at <= judged_to and row["id"] not in self.delivered and row["id"] not in self.reported:
                self.reported.add(row["id"])
                if any(a <= at <= b for a, b in self.down):
                    log.warning("door command %s came while realtime was down", row["id"])
                else:
                    missed = True
                    log.error("backstop found door command %s that realtime never delivered", row["id"])
                    # On its own line, so the error's fingerprint stays one.
                    log.info("missed %s: sent %.0fs ago, subscription %s confirmed %.0fs ago, socket last heard %.0fs ago",
                             row["id"], now - at, self.topic, now - (self.confirmed_at or now), now - (self.heard_at or now))
            if not row.get("claimed_by") and now - at < RECENT_S:
                await self.handle(session, row)
        self.checked_to = judged_to
        self.down = [(a, b) for a, b in self.down if b >= judged_to - 1]
        for i in [i for i, t in self.delivered.items() if t < now - 3600]:
            del self.delivered[i]
        self.reported = {i for i in self.reported if i in {r["id"] for r in rows}}
        return missed

    async def listen(self, session, ws):
        """One socket's life: subscribes, renews, hears. Returns only by raising."""
        pending, asked_at = None, 0.0    # the subscription waiting to be confirmed
        start = time.monotonic()
        spoke, next_beat, next_back, next_join = start, start + HEARTBEAT_S, start + BACKSTOP_S, start
        ref = 0

        async def send(topic, event, payload):
            nonlocal ref
            ref += 1
            await ws.send_json({"topic": topic, "event": event, "payload": payload, "ref": str(ref)})

        while True:
            now = time.monotonic()
            if pending is None and now >= next_join:
                self.topics += 1
                pending, asked_at = f"realtime:door-commands-{self.topics}", now
                await send(pending, "phx_join", {"config": {"postgres_changes": [
                    {"event": "INSERT", "schema": "public", "table": "door_commands"}]}})
            try:
                msg = await asyncio.wait_for(ws.receive(), TICK_S)
            except asyncio.TimeoutError:
                msg = None
            now = time.monotonic()
            if msg is not None:
                spoke = now
            elif now - spoke > SILENT_S:
                raise ConnectionError("realtime socket silent")
            if pending and msg is None and now - asked_at > JOIN_S:
                raise ConnectionError("realtime subscription not confirmed")
            if now >= next_beat:
                await send("phoenix", "heartbeat", {})
                next_beat = now + HEARTBEAT_S
            if now >= next_back and self.checked_to is not None:
                next_back = now + BACKSTOP_S
                try:
                    missed = await self.backstop(session)
                except Exception as e:  # noqa: BLE001
                    missed = False
                    log.warning("door command backstop read failed: %s", e)
                if missed:
                    raise ConnectionError("realtime subscription deaf")
            if msg is None:
                continue
            # A server close arrives as CLOSE (data is the int close code) or
            # CLOSING/CLOSED; all are one event and share one message.
            if msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSING, aiohttp.WSMsgType.CLOSED):
                # The code and reason go on their own line so the drop's message (its
                # fingerprint and watch) stays the same whatever the server sent.
                log.info("realtime close: %s code %s reason %r", msg.type.name, ws.close_code, msg.extra)
                raise ConnectionError("realtime socket CLOSED")
            if msg.type == aiohttp.WSMsgType.ERROR:
                raise ConnectionError("realtime socket ERROR")
            if msg.type != aiohttp.WSMsgType.TEXT:
                continue
            if self.topic:
                self.heard_at = time.time()
            d = json.loads(msg.data)
            topic, event, payload = d.get("topic"), d.get("event"), d.get("payload") or {}
            if event == "postgres_changes":
                rec = (payload.get("data") or {}).get("record")
                # Two subscriptions overlap while one is renewed, so a row can come twice.
                if rec and rec["id"] not in self.delivered:
                    self.delivered[rec["id"]] = time.time()
                    asyncio.create_task(self.handle(session, rec))
            elif topic is None or topic not in (pending, self.topic):
                continue    # a heartbeat's answer, or a subscription already left
            elif event in ("phx_error", "phx_close") or payload.get("status") == "error":
                log.info("realtime subscription ended: %s", msg.data[:500])
                raise ConnectionError("realtime subscription ended by the server")
            elif event == "system" and payload.get("extension") == "postgres_changes" and topic == pending:
                old, self.topic, pending = self.topic, pending, None
                self.confirmed_at = time.time()
                if old:
                    next_join = now + RENEW_S
                    await send(old, "phx_leave", {})
                else:
                    next_join = now + RENEW_FIRST_S
                    self.joined()
                    log.info("listening for door commands as %s", self.machine)

    async def run(self):
        """Never returns. Reconnects with backoff."""
        if not self.load_key():
            while True:
                await asyncio.sleep(3600)
                if KEY_FILE.exists() and self.load_key():
                    break
        url, _ = _rest()
        ws_url = url.replace("https://", "wss://") + f"/realtime/v1/websocket?apikey={os.environ['SUPABASE_KEY']}&vsn=1.0.0"
        delay = 2
        async with aiohttp.ClientSession() as session:
            while True:
                try:
                    async with session.ws_connect(ws_url, heartbeat=None) as ws:
                        await self.listen(session, ws)
                except Exception as e:  # noqa: BLE001
                    if self.topic:
                        delay = 2    # it had worked, so this is a new failure
                    self.topic = None
                    log.warning("door command socket dropped (%s); reconnecting in %ds", _why(e), delay)
                    await asyncio.sleep(delay)
                    delay = min(delay * 2, 120)
