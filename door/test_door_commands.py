"""Which door_commands rows the commander sends to the lock (only the ones the hub signed), and which its backstop reports
as missed by realtime.

Run: door/.venv/bin/python -m unittest discover -s door -p 'test_*.py'
"""
import asyncio
import base64
import json
import os
import sys
import time
import unittest
from datetime import datetime, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import aiohttp  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat  # noqa: E402

import commander  # noqa: E402
import hubsig  # noqa: E402

KEY = Ed25519PrivateKey.generate()
PUB = base64.urlsafe_b64encode(KEY.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)).decode().rstrip("=")


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def token(table="door_commands", want="unlocked", at=None, key=KEY):
    """A token in the hub's format (status-hub lib/rowsign.js)."""
    body = ".".join([table, "v1", want, str(int((time.time() if at is None else at) * 1000)), b64(os.urandom(12))])
    return f"{body}.{b64(key.sign(body.encode()))}"


class Verify(unittest.TestCase):
    def check(self, tok, want="unlocked"):
        return hubsig.verify(tok, "door_commands", [want], public_key=PUB)

    def test_the_hubs_token_for_this_command_passes(self):
        self.assertIsNone(self.check(token()))

    def test_no_token_is_unsigned(self):
        self.assertEqual(self.check(None), "unsigned")
        self.assertEqual(self.check(""), "unsigned")

    def test_a_token_for_another_command_or_table_fails(self):
        self.assertEqual(self.check(token(want="locked")), "token is for another command")
        self.assertEqual(self.check(token(table="screen_shares")), "token is for another table")

    def test_a_token_signed_by_another_key_fails(self):
        self.assertEqual(self.check(token(key=Ed25519PrivateKey.generate())), "bad signature")

    def test_an_edited_token_fails(self):
        t = token(want="locked").replace(".locked.", ".unlocked.")
        self.assertEqual(self.check(t), "bad signature")

    def test_an_old_token_fails(self):
        self.assertEqual(self.check(token(at=time.time() - 120)), "token is stale")

    def test_garbage_fails(self):
        self.assertEqual(self.check("a.b.c"), "malformed token")
        self.assertEqual(self.check("door_commands.v1.unlocked.notatime.n.s"), "malformed token")


class Handle(unittest.TestCase):
    def setUp(self):
        self.orig = hubsig.HUB_PUBLIC_KEY
        hubsig.verify.__defaults__ = (PUB, None)
        self.c = commander.Commander("test", {"dev": object(), "adv": object(), "heard": time.monotonic()})
        self.c.key = ("id", "key")
        self.claimed = []

        async def claim(_session, row_id):
            self.claimed.append(row_id)
            return False   # stop before the lock is touched
        self.c.claim = claim

    def tearDown(self):
        hubsig.verify.__defaults__ = (self.orig, None)

    def run_handle(self, row):
        asyncio.run(self.c.handle(None, row))

    def test_a_signed_row_is_claimed(self):
        self.run_handle({"id": 1, "want": "unlocked", "token": token()})
        self.assertEqual(self.claimed, [1])

    def test_an_unsigned_row_is_never_claimed_and_is_reported_once(self):
        with self.assertLogs("door.cmd", "ERROR") as logs:
            self.run_handle({"id": 2, "want": "unlocked"})
            self.run_handle({"id": 2, "want": "unlocked"})
        self.assertEqual(self.claimed, [])
        self.assertEqual(len(logs.records), 1)
        self.assertIn("refused door command 2", logs.output[0])

    def test_a_row_whose_want_differs_from_its_token_is_never_claimed(self):
        with self.assertLogs("door.cmd", "ERROR"):
            self.run_handle({"id": 3, "want": "unlocked", "token": token(want="locked")})
        self.assertEqual(self.claimed, [])


class Rows:
    """A stand-in session: every read answers with `rows`."""
    def __init__(self, rows):
        self.rows = rows

    def get(self, *_a, **_k):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    def raise_for_status(self):
        pass

    async def json(self):
        return self.rows


class Backstop(unittest.TestCase):
    """Which rows count as ones realtime should have delivered."""
    NOW = 1_797_960_000.0

    def setUp(self):
        self.now = self.NOW
        for p in (mock.patch.object(commander.time, "time", lambda: self.now),
                  mock.patch.dict(os.environ, {"SUPABASE_KEY": "k"})):
            p.start()
            self.addCleanup(p.stop)
        self.c = commander.Commander("test", {})

    def row(self, i, at):
        return {"id": i, "at": datetime.fromtimestamp(at, timezone.utc).isoformat(), "claimed_by": "mac"}

    def back(self, *rows):
        asyncio.run(self.c.backstop(Rows(list(rows))))

    def test_rows_from_while_the_machine_was_off_are_not_reported(self):
        self.now = self.NOW - 8 * 86400       # the clock at boot, before the network set it
        self.c = commander.Commander("test", {})
        self.now = self.NOW
        self.c.joined()
        self.now += 60
        with self.assertNoLogs("door.cmd", "ERROR"):
            self.back(self.row(51, self.NOW - 3 * 86400), self.row(65, self.NOW - 5))

    def test_a_row_realtime_missed_after_the_join_is_reported_once(self):
        self.c.joined()
        self.now += 60
        with self.assertLogs("door.cmd", "ERROR") as logs:
            self.back(self.row(66, self.NOW + 20))
            self.now += 5
            self.back(self.row(66, self.NOW + 20))
        self.assertEqual(len(logs.records), 1)

    def test_a_row_from_while_the_socket_was_down_is_an_occurrence_and_one_after_the_rejoin_an_error(self):
        self.c.joined()
        self.now += 60
        self.back()
        self.now += 300
        self.c.joined()
        self.now += 60
        with self.assertLogs("door.cmd", "WARNING") as logs:
            self.back(self.row(67, self.NOW + 200), self.row(70, self.NOW + 380))
        self.assertEqual([(r.levelname, r.args[0]) for r in logs.records], [("WARNING", 67), ("ERROR", 70)])

    def test_a_delivered_row_is_not_reported(self):
        self.c.joined()
        self.c.delivered[68] = self.NOW + 20
        self.now += 60
        with self.assertNoLogs("door.cmd", "ERROR"):
            self.back(self.row(68, self.NOW + 20))

    def test_only_a_miss_on_a_live_socket_says_the_subscription_is_deaf(self):
        self.c.joined()
        self.now += 60
        with self.assertLogs("door.cmd", "ERROR"):
            self.assertTrue(asyncio.run(self.c.backstop(Rows([self.row(75, self.NOW + 20)]))))
        self.assertFalse(asyncio.run(self.c.backstop(Rows([]))))


class Server:
    """A stand-in realtime socket. `answer(topic)` is what a join gets after its `ok`: a system status, or None."""
    close_code = None

    def __init__(self, answer=lambda _t: "ok"):
        self.answer, self.sent, self.q = answer, [], asyncio.Queue()

    def push(self, topic, event, payload):
        self.q.put_nowait(mock.Mock(type=aiohttp.WSMsgType.TEXT, data=json.dumps({"topic": topic, "event": event, "payload": payload})))

    def insert(self, topic, row_id):
        self.push(topic, "postgres_changes", {"data": {"record": {"id": row_id, "want": "unlocked"}}})

    async def send_json(self, m):
        self.sent.append((m["event"], m["topic"]))
        if m["event"] == "phx_join":
            self.push(m["topic"], "phx_reply", {"status": "ok"})
            if status := self.answer(m["topic"]):
                self.push(m["topic"], "system", {"status": status, "extension": "postgres_changes", "message": "m"})
        elif m["event"] == "phx_leave":
            self.push(m["topic"], "phx_close", {})

    async def receive(self):
        return await self.q.get()


class Listen(unittest.TestCase):
    """What keeps the subscription alive, against a server that answers as the real one was measured to."""
    FAST = dict(TICK_S=0.01, HEARTBEAT_S=9, JOIN_S=0.1, SILENT_S=9, RENEW_FIRST_S=0.05, RENEW_S=0.05, BACKSTOP_S=9)
    rows = ()

    def setUp(self):
        p = mock.patch.dict(os.environ, {"SUPABASE_KEY": "k"})
        p.start()
        self.addCleanup(p.stop)

    def go(self, server, seconds=0.5, during=None, **consts):
        """Runs listen() for a while; answers with the exception it ended on, or None when still listening."""
        self.c = commander.Commander("test", {})
        self.handled = []

        async def handle(_s, row):
            self.handled.append(row["id"])
        self.c.handle = handle

        async def main():
            if during:
                asyncio.get_running_loop().call_later(0.02, during, self.c)
            try:
                await asyncio.wait_for(self.c.listen(Rows(self.rows), server), seconds)
            except asyncio.TimeoutError:
                return None
            except ConnectionError as e:
                return e
        with mock.patch.multiple(commander, **{**self.FAST, **consts}):
            return asyncio.run(main())

    def test_the_subscription_is_renewed_and_the_old_one_left_only_after_the_new_one_is_confirmed(self):
        s = Server()
        self.assertIsNone(self.go(s))
        a, b = "realtime:door-commands-1", "realtime:door-commands-2"
        self.assertEqual(s.sent[:3], [("phx_join", a), ("phx_join", b), ("phx_leave", a)])

    def test_a_renewal_the_server_never_confirms_ends_the_socket_with_the_old_one_still_joined(self):
        s = Server(lambda t: "ok" if t.endswith("-1") else None)
        self.assertIn("not confirmed", str(self.go(s)))
        self.assertNotIn("phx_leave", [e for e, _ in s.sent])

    def test_a_refused_subscription_ends_the_socket_though_its_join_was_ok(self):
        self.assertIn("ended by the server", str(self.go(Server(lambda _t: "error"))))
        self.assertIsNone(self.c.topic)

    def test_the_server_ending_the_live_subscription_ends_the_socket(self):
        for event in ("phx_error", "phx_close"):
            s = Server()
            self.assertIn("ended by the server", str(self.go(s, during=lambda c, s=s, e=event: s.push(c.topic, e, {}), RENEW_FIRST_S=9)))

    def test_a_silent_socket_ends(self):
        self.assertIn("silent", str(self.go(Server(), SILENT_S=0.1, RENEW_FIRST_S=9)))

    def test_a_row_heard_on_both_subscriptions_is_handled_once(self):
        s = Server()
        self.go(s, during=lambda c: (s.insert(c.topic, 80), s.insert(c.topic, 80)), RENEW_FIRST_S=9)
        self.assertEqual(self.handled, [80])

    def test_a_missed_row_ends_the_socket(self):
        self.rows = [{"id": 75, "at": datetime.fromtimestamp(time.time(), timezone.utc).isoformat(), "claimed_by": "mac"}]
        with self.assertLogs("door.cmd", "ERROR"):
            e = self.go(Server(), BACKSTOP_S=0.05, GRACE_S=0, RENEW_FIRST_S=9)
        self.assertIn("deaf", str(e))

    def test_a_refused_handshake_is_logged_without_its_url(self):
        info = mock.Mock(real_url="wss://x/websocket?apikey=sb_secret_x")
        e = aiohttp.WSServerHandshakeError(info, (), status=403, message="Invalid response status")
        self.assertEqual(commander._why(e), "handshake refused with 403")


if __name__ == "__main__":
    unittest.main()
