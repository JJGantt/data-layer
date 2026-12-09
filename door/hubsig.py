"""Check that a command row was written by the status hub (status-hub lib/rowsign.js, docs/HUB-INTERNALS.md §
Signed command rows).

The Supabase service key lets anything that holds it insert a door_commands row, so the commander acts only
on a row whose `token` the hub signed with HUB_SIGNING_KEY, a secret no machine but the hub holds. The token
is `<table>.v1.<field>....<epoch ms>.<nonce>.<signature>`; it must name this table and the row's own
fields, be no older than MAX_AGE_S by this machine's clock, and carry a valid Ed25519 signature. The table
holds tokens unique (migration 00313), so a captured token cannot be replayed into a second row.

HUB_PUBLIC_KEY is the public half of HUB_SIGNING_KEY. Rotating that secret means replacing it here.
"""
import base64
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

HUB_PUBLIC_KEY = "aDWiIQMeNCUiCkqINVpkCum50X5EGY_o3fpWOt5cYDI"
MAX_AGE_S = 60


def _b64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def verify(token, table: str, fields: list, public_key: str = HUB_PUBLIC_KEY, now: float | None = None) -> str | None:
    """None when the token is the hub's for this table and these fields; otherwise why it is not."""
    parts = str(token or "").split(".")
    if len(parts) != len(fields) + 5:
        return "unsigned" if not token else "malformed token"
    sig = parts.pop()
    if parts[0] != table or parts[1] != "v1":
        return "token is for another table"
    if [str(f) for f in fields] != parts[2:2 + len(fields)]:
        return "token is for another command"
    try:
        at = int(parts[2 + len(fields)]) / 1000
    except ValueError:
        return "malformed token"
    if abs((time.time() if now is None else now) - at) > MAX_AGE_S:
        return "token is stale"
    try:
        Ed25519PublicKey.from_public_bytes(_b64(public_key)).verify(_b64(sig), ".".join(parts).encode())
    except (InvalidSignature, ValueError):
        return "bad signature"
    return None
