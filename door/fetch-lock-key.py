"""Fetch the Lock Ultra's Bluetooth key once (README § The front door, commands).

Bluetooth commands need the lock's key id and encryption key, which SwitchBot hands out only to the
account that owns the lock, through its app login (the open-API token is refused). This asks for the
account password in this Terminal (never echoed, never stored), fetches the key with pySwitchbot,
and saves only {key_id, encryption_key, mac} to ~/.config/switchbot/lock-key.json (chmod 600).
Run it on each machine that sends commands, or copy that file to it.
"""
import asyncio
import getpass
import json
import os
import pathlib
import sys

import aiohttp
from switchbot.devices.lock import SwitchbotLock

MAC = os.environ.get("DOOR_LOCK_MAC", "b0:e9:fe:e7:2f:47")
OUT = pathlib.Path.home() / ".config/switchbot/lock-key.json"


async def main():
    email = input("SwitchBot account email: ").strip()
    password = getpass.getpass("SwitchBot account password: ")
    async with aiohttp.ClientSession() as s:
        r = await SwitchbotLock.async_retrieve_encryption_key(s, MAC, email, password)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(OUT.parent, 0o700)
    OUT.write_text(json.dumps({"mac": MAC, "key_id": r["key_id"], "encryption_key": r["encryption_key"]}))
    os.chmod(OUT, 0o600)
    print(f"saved to {OUT}. You can close this window.")


try:
    asyncio.run(main())
except Exception as e:  # noqa: BLE001
    print(f"FAILED: {type(e).__name__}: {e}")
    sys.exit(1)
