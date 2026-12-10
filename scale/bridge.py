"""The Withings Body scale, read over Bluetooth on the Pi: every weigh-in lands in weight_log.

After a weigh-in the scale (Body, WBS06, in Bluetooth mode) opens a Bluetooth Classic RFCOMM connection
to the host it is bonded with. BlueZ hands the socket over through the Profile1 registered by
withings_local/rfcomm.py; the WPP session proves both sides know the scale's key (`kl`) and reads every
measurement the scale holds. Weights are written with source 'withings' and an external_id of
scale-user-time, so the readings the scale sends again on each connection (no SYNC_OK is sent, so it keeps
them) land once. Readings taken before `since` in the config are never written.

The protocol code in withings_local/ is vendored from github.com/pierosavi/withings-local (MIT, commit in
withings_local/UPSTREAM). Config: ~/.config/withings/scale.json (fetch_kl.py writes it, pair.py bonds).
README § The Withings scale.
"""
import asyncio
import json
import logging
import os
import sys
import time
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ops_report as ops  # noqa: E402
from withings_local.rfcomm import Wbs06RfcommServer  # noqa: E402
from withings_local.withings_wpp.client import RfcommWppSession, read_measurements  # noqa: E402

CONFIG = os.path.expanduser(os.environ.get("WITHINGS_SCALE_CONFIG", "~/.config/withings/scale.json"))
TZ = ZoneInfo(os.environ.get("TZ_NAME", "America/New_York"))
MACHINE = os.environ.get("OPS_MACHINE", "pi")
APP_VERSION = 8050004          # WBS06 requires this APP_PROBE version over Classic (upstream coordinator.py)
AUTH_TIMEOUT = 15.0
SESSION_TIMEOUT = 90.0
BEAT_S = 300
KG_TO_LB = 2.20462262185

log = logging.getLogger("withings-scale")


def load_env():
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".env")
    if os.path.exists(p):
        for line in open(p):
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


def rows_for(groups, since, users=None):
    """Measure groups -> weight_log rows. Skips groups with no weight, older than `since` (epoch s), or
    unattributed (user 0, the scale could not tell whose weight it was) — those come back separately so
    they are reported rather than lost. `users` restricts to these Withings user ids when given."""
    rows, unattributed = [], []
    for g in groups:
        kg = g.value("weight")
        if kg is None:
            continue
        ts = g.time.timestamp()
        if ts < since:
            continue
        local = datetime.fromtimestamp(ts, TZ).strftime("%Y-%m-%dT%H:%M:%S")
        row = {"date": local[:10], "weight_lbs": round(kg * KG_TO_LB, 1), "logged_at": local,
               "source": "withings", "external_id": f"wbs06:{g.user_id}:{int(ts)}"}
        if not g.user_id:
            unattributed.append(row)
        elif users is None or g.user_id in users:
            rows.append(row)
    return rows, unattributed


def insert(rows):
    """Upsert on external_id, ignoring ones already there; returns the rows actually inserted."""
    url = os.environ.get("SUPABASE_URL", "https://felyggqjjhltwokdfhop.supabase.co") + "/rest/v1/weight_log?on_conflict=external_id"
    key = os.environ["SUPABASE_KEY"]
    req = urllib.request.Request(url, json.dumps(rows).encode(), method="POST", headers={
        "apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json",
        "Prefer": "resolution=ignore-duplicates,return=representation"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)


def bt_address(cfg):
    """The scale's Bluetooth address. Withings reports the scale's Wi-Fi MAC; the Bluetooth address can differ
    (the Body here answers at that MAC + 1), so `bt_mac`, when set, wins."""
    return (cfg.get("bt_mac") or cfg["mac"]).upper()


async def main():
    load_env()
    # Before ops.install: it adds a root handler, after which basicConfig does nothing and INFO lines are lost.
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    ops.install(machine=MACHINE, service="withings-scale")
    cfg = json.load(open(CONFIG))
    mac, kl = bt_address(cfg), cfg["kl"]
    since = float(cfg["since"])
    users = set(cfg["users"]) if cfg.get("users") else None

    async def handle(sock):
        t0 = time.monotonic()
        session = RfcommWppSession(sock, sync_ok=False)
        try:
            async with asyncio.timeout(SESSION_TIMEOUT):
                result = await read_measurements(None, kl, session, app_version=APP_VERSION,
                                                 authentication_timeout=AUTH_TIMEOUT)
        except TimeoutError:
            # The scale connected and the read never finished: the weigh-in it was carrying is not stored.
            log.error("scale session timed out (sent %d bytes, received %d)", session.tx_bytes, session.rx_bytes)
            return
        finally:
            await session.close()
        if not result.authenticated:
            log.info("scale connected without authenticating (a button press, not a weigh-in)")
            return
        if not result.scale_verified:
            log.error("a device at the scale's address failed the key challenge; its readings were ignored")
            return
        rows, unattributed = rows_for(result.groups, since, users)
        for u in unattributed:
            log.warning("unattributed %s lb reading at %s not logged (the scale could not tell whose it was)",
                        u["weight_lbs"], u["logged_at"])
        inserted = insert(rows) if rows else []
        for r in inserted:
            log.info("logged %s lb at %s (#%s)", r["weight_lbs"], r["logged_at"], r["id"])
        log.info("sync: %d group(s) on the scale, %d new, battery %s, %.1fs",
                 len(result.groups), len(inserted), result.battery, time.monotonic() - t0)
        if result.battery is not None and result.battery <= 15:
            log.warning("scale battery at %s%%", result.battery)

    server = Wbs06RfcommServer()
    server.add(mac, handle)
    await server.start()
    log.info("listening for the scale %s…%s", mac[:2], mac[-2:])
    while True:
        ops.beat(BEAT_S * 2)
        await asyncio.sleep(BEAT_S)


if __name__ == "__main__":
    asyncio.run(main())
