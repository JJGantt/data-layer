"""Lock and unlock the front door over Bluetooth (README § The front door; status-hub docs/DOOR.md §
Bluetooth commands).

The hub writes a door_commands row (data-layer 00226). This hears the INSERT over Supabase realtime,
claims the row (claimed_by set only where it is null, so one machine acts), sends the command to the
lock with pySwitchbot using the advertisement the listener last heard, and writes ok / ms / error. A
row it cannot act on (no key, no recent advertisement) is left unclaimed, so the hub's cloud fallback
takes it. Every machine running the listener runs this; whichever claims first acts.

The key is ~/.config/switchbot/lock-key.json ({mac, key_id, encryption_key}), written once by
door/fetch-lock-key.py. Without it this does nothing and says so once.

Realtime can go deaf while looking connected, so a slow backstop (BACKSTOP_S) reads unclaimed rows of
the last few seconds and reports any it finds, since the hub only waits briefly before the cloud.
"""
import asyncio
import json
import logging
import os
import pathlib
import time

import aiohttp
from switchbot import parse_advertisement_data
from switchbot.devices.lock import SwitchbotLockUltra

log = logging.getLogger("door.cmd")
KEY_FILE = pathlib.Path.home() / ".config/switchbot/lock-key.json"
FRESH_S = 30          # an advertisement older than this means the lock is out of range of this machine
COMMAND_TIMEOUT_S = 12
BACKSTOP_S = 60
PRESENCE_S = 5       # how often a ready listener says so in worker_presence (door-<machine>); the hub
                     # sends straight through the cloud when no listener has said so in the last 12 s
RECENT_S = 10         # the backstop only takes rows this young: older ones the hub has already sent by cloud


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
        if row.get("claimed_by") or not self.ready():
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

    async def present(self, session):
        url, h = _rest()
        body = {"worker": f"door-{self.machine}", "last_seen": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "info": {}}
        async with session.post(f"{url}/rest/v1/worker_presence?on_conflict=worker",
                                headers={**h, "Prefer": "resolution=merge-duplicates,return=minimal"}, json=body) as r:
            r.raise_for_status()

    async def backstop(self, session):
        url, h = _rest()
        since = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - RECENT_S))   # "Z": a "+" in a query string reads as a space
        async with session.get(f"{url}/rest/v1/door_commands?claimed_by=is.null&at=gte.{since}&select=*", headers=h) as r:
            r.raise_for_status()
            rows = await r.json()
        for row in rows:
            log.error("backstop found door command %s that realtime never delivered", row["id"])
            await self.handle(session, row)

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
                        await ws.send_json({"topic": "realtime:door-commands", "event": "phx_join", "ref": "1", "payload": {
                            "config": {"postgres_changes": [{"event": "INSERT", "schema": "public", "table": "door_commands"}]}}})
                        log.info("listening for door commands as %s", self.machine)
                        delay, ref, next_beat, next_back, next_here = 2, 1, time.monotonic() + 25, time.monotonic() + BACKSTOP_S, 0
                        while True:
                            try:
                                msg = await asyncio.wait_for(ws.receive(), 1)
                            except asyncio.TimeoutError:
                                msg = None
                            now = time.monotonic()
                            if now >= next_beat:
                                ref += 1
                                await ws.send_json({"topic": "phoenix", "event": "heartbeat", "payload": {}, "ref": str(ref)})
                                next_beat = now + 25
                            if now >= next_here and self.ready():
                                next_here = now + PRESENCE_S
                                try:
                                    await self.present(session)
                                except Exception as e:  # noqa: BLE001
                                    log.warning("writing door listener presence failed: %s", e)
                            if now >= next_back:
                                next_back = now + BACKSTOP_S
                                try:
                                    await self.backstop(session)
                                except Exception as e:  # noqa: BLE001
                                    log.warning("door command backstop read failed: %s", e)
                            if msg is None:
                                continue
                            if msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                                raise ConnectionError(f"realtime socket {msg.type.name}")
                            d = json.loads(msg.data)
                            if d.get("event") == "postgres_changes":
                                rec = ((d.get("payload") or {}).get("data") or {}).get("record")
                                if rec:
                                    asyncio.create_task(self.handle(session, rec))
                except Exception as e:  # noqa: BLE001
                    log.warning("door command socket dropped (%s); reconnecting in %ds", e, delay)
                    await asyncio.sleep(delay)
                    delay = min(delay * 2, 120)
