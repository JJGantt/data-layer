"""The front door over Bluetooth (README § The front door).

The SwitchBot Lock Ultra advertises its state continuously: lock status, door open/closed (the frame
magnet) and battery are in its manufacturer data in the clear, no key needed. This listens passively,
and on each changed advertisement calls the Supabase function door_report() (migrations 00208, 00209), which
decides whether anything changed and writes door_events / device_status. Any number of machines near
the door can run this at once; the function's lock and the advert sequence byte make them write once.

Manufacturer data (company 2409), as pySwitchbot's process_lock2 reads the Lock Ultra:
  [0:6] MAC   [6] sequence (bumps on a change)   [7] bit7 calibrated, bits 6-3 status
  [8] bit4 door open   [9] bits 6-0 battery %
Status: 0 locked, 1 unlocked, 2 locking, 3 unlocking, 4/5 jammed (locking/unlocking blocked),
6/7 partly locked (EU only). The moving states are not recorded; the settled one after them is.
"""
import asyncio
import json
import logging
import os
import socket
import sys
import time
import urllib.request

import ops_report as ops
from bleak import BleakScanner

# Run with -I (the plist), which leaves this directory off sys.path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from commander import Commander  # noqa: E402

LOCK_MAC = os.environ.get("DOOR_LOCK_MAC", "b0:e9:fe:e7:2f:47").lower()
MACHINE = os.environ.get("OPS_MACHINE") or ("mac" if os.uname().sysname == "Darwin" else "pi")
# Measured: the lock advertises every second or two. This long without one means the radio, the lock's
# battery, or this machine's Bluetooth is not working.
SILENT_S = 300
BEAT_S = 60
BLUEZ = sys.platform == "linux"
RADIO_RESTART = ("sudo", "-n", "systemctl", "restart", "bluetooth")
RADIO_RESTART_S = 30   # the restart takes under a second; a stuck one must not hold the listener
RADIO_SETTLE_S = 3     # before the first scan on the new bluetoothd
SLEPT_S = 2   # more sleep than this between two looks is a sleep; less is clock adjustment

log = logging.getLogger("door")
STATUS = {0: "locked", 1: "unlocked", 4: "jammed", 5: "jammed"}


def load_env():
    for p in (os.path.join(os.path.dirname(__file__), "..", ".env"),):
        try:
            for line in open(p):
                t = line.strip()
                if t and not t.startswith("#") and "=" in t:
                    k, v = t.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip())
        except FileNotFoundError:
            pass


def parse(m: bytes):
    """The lock's state from its manufacturer data, or None for a moving or unknown status."""
    if len(m) < 12:
        return None
    status = (m[7] & 0b01111000) >> 3
    return {
        "seq": m[6],
        "lock": STATUS.get(status),
        "status": status,
        "door": "opened" if m[8] & 0b00010000 else "closed",
        "battery": m[9] & 0b01111111,
        "calibrated": bool(m[7] & 0b10000000),
    }


def report(s, raw_hex):
    url = os.environ.get("SUPABASE_URL", "https://felyggqjjhltwokdfhop.supabase.co") + "/rest/v1/rpc/door_report"
    key = os.environ["SUPABASE_KEY"]
    body = json.dumps({"p_source": "ble", "p_lock": s["lock"], "p_door": s["door"], "p_seq": s["seq"], "p_battery": s["battery"],
                       "p_machine": MACHINE, "p_raw": {"mfr": raw_hex, "status": s["status"], "host": socket.gethostname()}}).encode()
    req = urllib.request.Request(url, body, method="POST", headers={
        "apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)


def slept():
    """Seconds this machine has spent asleep since boot. time.monotonic() stops during sleep on both systems;
    CLOCK_BOOTTIME (Linux) and CLOCK_MONOTONIC (macOS) do not."""
    return time.clock_gettime(getattr(time, "CLOCK_BOOTTIME", time.CLOCK_MONOTONIC)) - time.monotonic()


def silence(gap, scan_age, others_gap, awake):
    """What a lock unheard for `gap` s means, to a scan running `scan_age` s whose last advert from any
    device was `others_gap` s ago, on a machine awake without a break for `awake` s: (state, restart).

    state: None, the lock is heard; "deaf", nothing at all is heard, so the radio, the grant or the scan is
    broken; "away", other devices are heard and the lock is not, so it is out of range (the Mac taken out of
    the house) or its battery is dead; "unknown", not judged yet.
    Only a scan started since the lock was last heard is judged, once it has run BEAT_S: a CoreBluetooth scan
    can come back from a sleep or hibernation deaf, and a new one hears the lock within seconds. So a scan is
    restarted once it has itself run SILENT_S without the lock, at most every SILENT_S while that lasts.
    Hearing nothing counts as deaf only in a scan that has run BEAT_S with no sleep in it: a sleeping Mac wakes
    for seconds at a time and hears nothing in them, and a scan carried through a sleep can stay deaf after it.
    Such a scan is replaced once the machine has been awake BEAT_S, and the new one is judged.
    On BlueZ the scan's Pattern lets only the lock through, so the Pi, which never moves, is never "away"."""
    if gap <= SILENT_S:
        return None, False
    restart = scan_age > SILENT_S
    if scan_age > gap or scan_age < BEAT_S:
        return "unknown", restart
    if others_gap <= BEAT_S:
        return "away", restart
    if awake < scan_age:
        return "unknown", restart or awake >= BEAT_S
    return "deaf", restart


def radio_stalled(last, why):
    """Whether a silent scan is to be answered by restarting bluetoothd: on BlueZ, once until the lock is heard
    again. The Pi's controller can stop delivering anything while BlueZ still says it is discovering, and then no
    new scan helps. Only a silence that outlives that restart is reported as an error."""
    if not BLUEZ or last["radio"]:
        return False
    last["radio"] = "stalled"
    log.warning("Bluetooth radio stalled (%s); restarting bluetoothd", why)
    return True


async def restart_radio():
    """Restart bluetoothd, with no scan of ours open. A failure is an error; the next scan is tried regardless."""
    try:
        p = await asyncio.create_subprocess_exec(*RADIO_RESTART, stdout=asyncio.subprocess.DEVNULL,
                                                 stderr=asyncio.subprocess.PIPE)
        try:
            _, err = await asyncio.wait_for(p.communicate(), RADIO_RESTART_S)
        except asyncio.TimeoutError:
            p.kill()
            raise RuntimeError(f"no answer in {RADIO_RESTART_S}s") from None
        if p.returncode:
            raise RuntimeError(err.decode(errors="replace").strip() or f"exit {p.returncode}")
    except Exception as e:
        log.error("could not restart bluetoothd: %s", e)
        return
    await asyncio.sleep(RADIO_SETTLE_S)


async def listen(q, last):
    """Scan until the scanner fails (raises) or the scan is to be replaced (returns); adverts go on `q`."""
    def cb(device, adv):
        last["any"] = time.monotonic()
        m = adv.manufacturer_data.get(2409)
        if not m or m[:6].hex(":") != LOCK_MAC:
            return
        last["heard"] = time.monotonic()
        last["dev"], last["adv"] = device, adv   # what commander.py connects with
        key = m[6:10]
        if key != last["key"]:
            last["key"] = key
            q.put_nowait(bytes(m))

    # BlueZ only: without a Pattern every BLE device in range becomes a D-Bus object whose RSSI changes are
    # broadcast system-wide, which kept bluetoothd, dbus, wireplumber and upowerd busy enough to heat the
    # fanless Pi past 80°C. The lock is the one device this needs. CoreBluetooth ignores the argument.
    async with BleakScanner(cb, bluez={"filters": {"Pattern": LOCK_MAC.upper()}}):
        log.info("listening for %s", LOCK_MAC)
        started = awake_since = time.monotonic()
        asleep = slept()
        while True:
            try:
                m = await asyncio.wait_for(q.get(), timeout=BEAT_S)
            except asyncio.TimeoutError:
                m = None
            now = time.monotonic()
            if slept() - asleep > SLEPT_S:
                awake_since = now
            asleep = slept()
            gap = now - last["heard"]
            state, restart = silence(gap, now - started, now - last["any"], now - awake_since)
            if state == "deaf" and radio_stalled(last, f"no advertisement from the front door lock for {int(gap)}s"):
                return
            if state == "unknown":
                state = last["lost"]   # what the scan before this one found, until this one is judged
            elif state != last["lost"]:
                if state == "deaf":
                    log.error("no advertisement from the front door lock for %ds", int(gap))
                elif state == "away":
                    log.warning("front door lock out of range: other Bluetooth devices heard, the lock not for %ds", int(gap))
                else:
                    log.info("front door lock heard again")
                last["lost"] = state
            elif state is None and last["radio"]:
                log.info("front door lock heard again after bluetoothd was restarted")
            elif state is None and last["restarted"]:
                log.warning("front door lock heard again only after the Bluetooth scan was restarted")
            if state is None:
                last["restarted"], last["radio"] = False, None
            # The beat says this listener works. The hub offers door commands to a beating listener unless
            # the beat says it is out of range (status-hub lib/doorcmd.js listenerReady).
            if gap <= SILENT_S:
                ops.beat(BEAT_S * 2)
            elif state == "away":
                ops.beat(BEAT_S * 2, info={"out_of_range": True})
            if restart:
                log.info("restarting the Bluetooth scan after %ds without the lock", int(gap))
                last["restarted"] = True
                return
            if m is None:
                continue
            s = parse(m)
            if not s or not s["lock"]:
                log.info("advert %s (moving or unknown status), not recorded", m.hex())
                continue
            try:
                rows = report(s, m.hex())
                log.info("seq %d %s door %s battery %d%% -> %s", s["seq"], s["lock"], s["door"], s["battery"],
                         [r["event"] for r in rows] or "no change")
            except Exception:
                log.exception("door_report failed")
                last["key"] = None  # retry on the next advert


async def scan_forever(q, last):
    # Bluetooth off, or not granted to this process ("Bluetooth device is turned off" is also what
    # CoreBluetooth answers when the grant is missing): reported once per outage, retried with backoff
    # up to ten minutes, never a crash loop.
    delay, down_reported = 5, False
    while True:
        started = time.monotonic()
        try:
            await listen(q, last)
        except Exception as e:
            # A stalled radio can refuse the scan that replaces a silent one, or fail to close the silent one.
            if last["radio"] == "stalled" or (last["restarted"] and radio_stalled(last, f"a new scan failed: {e}")):
                await restart_radio()
                last["radio"] = "restarted"
                continue
            if time.monotonic() - started > 120:
                delay, down_reported = 5, False   # it ran; this is a new outage
            if not down_reported:
                log.error("Bluetooth scanning failed: %s; retrying with backoff", e)
                down_reported = True
            else:
                log.info("Bluetooth still unavailable (%s); next try in %ds", e, delay)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 600)
        else:
            if last["radio"] == "stalled":
                await restart_radio()
                last["radio"] = "restarted"


async def main():
    load_env()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    ops.install(machine=MACHINE, service="door-listener")
    q: asyncio.Queue = asyncio.Queue()
    last = {"key": None, "heard": time.monotonic(), "any": time.monotonic(), "lost": None, "restarted": False, "radio": None}
    # Bluetooth lock / unlock commands from the hub, sharing this scanner's view of the lock.
    commander = asyncio.create_task(Commander(MACHINE, last).run())
    commander.add_done_callback(lambda t: t.cancelled() or (t.exception() and log.error("door commander stopped: %s", t.exception())))
    await scan_forever(q, last)


if __name__ == "__main__":
    asyncio.run(main())
