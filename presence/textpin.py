"""Text-message half of PIN unlock (status-hub docs/DOOR.md § PIN by text or email).

Every incoming text whose whole body is 4-12 digits is handed to the hub (POST /api/door/pin), which
holds the PINs, decides, logs and acts. Nothing else is sent anywhere: an ordinary message never
leaves the Mac.

Only the Mac can do this, because only the Mac has chat.db; email is the path that needs nothing but
Fly. Runs through messages-mcp's bin/fda-launch, whose Full Disk Access grant opens chat.db, with the
messages-mcp venv (it has chatdb). Woken by a kqueue write watch on chat.db-wal (FSEvents misses
appends there; jaredbot.py says how that was measured), with a one-minute backstop that also beats.

The ROWID cursor lives in ~/Library/Application Support/textpin/state.json. A first start begins at
the newest message, so installing this acts on nothing already received. A message the hub could not
take stops the cursor there and is retried on the next wake, so a hub outage delays a PIN rather than
dropping it.
"""

import json
import os
import pathlib
import re
import select
import sys
import time
import urllib.request

sys.path.insert(0, os.environ.get("CHATDB", str(pathlib.Path.home() / "repos/chatdb")))
import chatdb  # noqa: E402
import ops_report as ops  # noqa: E402

HOME = pathlib.Path.home()
WAL = HOME / "Library/Messages/chat.db-wal"
STATE = HOME / "Library/Application Support/textpin/state.json"
HUB = os.environ.get("HUB_URL", "https://jared-status-hub.fly.dev")
BACKSTOP_S = 60
DIGITS = re.compile(r"^\d{4,12}$")
# A PIN text is acted on only this soon after it was sent. Messages can write an old message into
# chat.db again under a new ROWID and guid (an iCloud re-sync did, replaying two PIN texts from two
# days earlier, and both unlocked the door), so neither the cursor nor the hub's guid dedupe stops it.
MAX_AGE_S = 300
APPLE_EPOCH = 978307200
O_EVTONLY = 0x8000


def log(line):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), line, flush=True)


def log_error(line):
    log(line)
    ops.report(line)


def hub_token():
    for line in (HOME / "repos/status-hub/.env").read_text().splitlines():
        if line.startswith("HUB_TOKEN="):
            return line.split("=", 1)[1].strip()
    raise RuntimeError("HUB_TOKEN not in ~/repos/status-hub/.env")


def load():
    try:
        return json.loads(STATE.read_text())["last"]
    except FileNotFoundError:
        return None


def save(last):
    STATE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps({"last": last}))
    tmp.replace(STATE)


def newest():
    row = chatdb.query_one("select max(ROWID) from message")
    return row[0] or 0


def post(guid, sender, text):
    body = json.dumps({"source": "imessage", "message_id": guid, "sender": sender, "text": text}).encode()
    req = urllib.request.Request(f"{HUB}/api/door/pin", data=body, method="POST",
                                 headers={"Content-Type": "application/json", "X-Hub-Token": hub_token()})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read() or b"{}").get("outcome")


def check(last):
    """Hand over every new PIN-shaped text; the cursor after the last one handled."""
    rows = chatdb.query(
        """select m.ROWID, m.guid, m.text, m.attributedBody, h.id, m.date
             from message m left join handle h on h.ROWID = m.handle_id
            where m.ROWID > ? and m.is_from_me = 0
            order by m.ROWID""", (last,))
    for rowid, guid, text, attributed, sender, date in rows:
        body = (chatdb.body(text, attributed) or "").strip()
        sent = (date or 0) / 1e9 + APPLE_EPOCH
        if DIGITS.match(body) and time.time() - sent > MAX_AGE_S:
            log_error(f"text {rowid} from {sender} is a PIN-shaped text sent "
                      f"{time.strftime('%Y-%m-%d %H:%M', time.localtime(sent))}, only now in chat.db: not acted on")
        elif DIGITS.match(body):
            try:
                outcome = post(guid, sender, body)
            except Exception as exc:  # noqa: BLE001
                log_error(f"handing text {rowid} to the hub failed, will retry: {type(exc).__name__}: {exc}")
                return last
            log(f"text {rowid} from {sender}: {outcome}")
        last = rowid
    return last


def watch(kq):
    try:
        fd = os.open(WAL, os.O_RDONLY | O_EVTONLY)
    except FileNotFoundError:
        return None
    kq.control([select.kevent(fd, filter=select.KQ_FILTER_VNODE, flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR,
                              fflags=select.KQ_NOTE_WRITE | select.KQ_NOTE_EXTEND
                              | select.KQ_NOTE_DELETE | select.KQ_NOTE_RENAME)], 0)
    return fd


def main():
    ops.install(machine="mac", service="textpin")
    last = load()
    if last is None:
        last = newest()
        save(last)
        log(f"first start; acting on nothing before message {last}")
    kq = select.kqueue()
    fd = watch(kq)
    log(f"watching texts after message {last}")
    while True:
        try:
            moved = check(last)
            if moved != last:
                last = moved
                save(last)
        except Exception as exc:  # noqa: BLE001
            log_error(f"reading chat.db failed: {type(exc).__name__}: {exc}")
        if fd is None:
            fd = watch(kq)
            if fd is None:
                time.sleep(BACKSTOP_S)
                ops.beat(BACKSTOP_S * 2)
                continue
        events = kq.control(None, 64, BACKSTOP_S)
        ops.beat(BACKSTOP_S * 2)
        if any(e.fflags & (select.KQ_NOTE_DELETE | select.KQ_NOTE_RENAME) for e in events):
            os.close(fd)
            fd = watch(kq)


if __name__ == "__main__":
    main()
