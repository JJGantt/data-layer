#!/bin/sh
# The Python environment homepods.py runs in, on each machine that answers home requests (the Pi, the Mac).
# The versions are pinned: with newer dependencies pyatv 0.17.0 fails every HomePod connection with
# "Failed to set up remote control channel".
set -e
cd "$(dirname "$0")"
python3 -m venv .venv
.venv/bin/pip install -q -r requirements.txt
