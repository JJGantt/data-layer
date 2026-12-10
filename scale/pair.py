"""Bond the Pi with the Withings Body scale over Bluetooth Classic (one-time setup, or after a battery
change loses the bond). Run as root (BlueZ's management socket), while he holds the button under the
scale for 3 seconds: `sudo .venv/bin/python -I pair.py`. The scale may then show "Setup failed"; the bond
and the next weigh-in are what prove it worked. README § The Withings scale.
"""
import asyncio
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from withings_local.classic_pairing import ClassicPairingSession  # noqa: E402

CONFIG = os.environ.get("WITHINGS_SCALE_CONFIG", "/home/jaredgantt/.config/withings/scale.json")


async def main():
    cfg = json.load(open(CONFIG))
    mac = (cfg.get("bt_mac") or cfg["mac"]).upper()   # same rule as bridge.bt_address
    path = "/org/bluez/hci0/dev_" + mac.replace(":", "_")
    # BlueZ needs to have seen the scale before it can pair with it: scan while it is in setup mode.
    print("Scanning for the scale for up to 40 s; hold the button under it for 3 seconds now.")
    for _ in range(8):
        subprocess.run(["bluetoothctl", "--timeout", "5", "scan", "on"], capture_output=True)
        info = subprocess.run(["bluetoothctl", "info", mac], capture_output=True, text=True).stdout
        if "Device " in info and "not available" not in info:
            break
    else:
        sys.exit("The scale was never seen. Hold the button again and rerun.")
    ok = await ClassicPairingSession(path).pair()
    print("Paired." if ok else "Pairing did not complete.")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    asyncio.run(main())
