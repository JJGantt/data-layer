"""Which door_commands rows the commander sends to the lock: only the ones the hub signed.

Run: door/.venv/bin/python -m unittest discover -s door -p 'test_*.py'
"""
import asyncio
import base64
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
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


if __name__ == "__main__":
    unittest.main()
