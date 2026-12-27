#!/usr/bin/env bash
# Back up every Supabase table to ~/supabase-backups, then mirror that directory to the Pi.
#
# launchd starts jobs with PATH=/usr/bin:/bin:/usr/sbin:/sbin, which does not contain node — the
# agent failed with "exec: node: not found" while the same script ran fine by hand. Widen it here
# rather than in the plist so any caller gets the same behaviour.
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
cd "$(dirname "$0")" || exit 1
# Only the SUPABASE_* lines, taken literally. Sourcing the whole .env as shell runs part of any value
# with a space in it as a command (MAPS_PRIVATE_KEY is an unquoted PEM: "PRIVATE: command not found").
if [ -f .env ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in SUPABASE_*=*) export "$line" ;; esac
  done < .env
fi
DEST="${1:-$HOME/supabase-backups}"

command -v node >/dev/null || { echo "node not found on PATH: $PATH" >&2; exit 127; }
node backup.mjs "$DEST" || exit $?

# Second copy on the Pi. Mirroring the directory rather than sending one file means the Pi inherits
# the same retention for free, so the two never drift apart.
#
# The Mac cannot always reach the Pi, and a backup that succeeded locally is not a failed backup, so the
# exit stays 0. A mirror that did not run is still reported to the ops responder: an occurrence for one
# night, an error from the third night in a row, when the Pi's copy is stale enough to matter.
OPS="$HOME/repos/health/responder/bin/ops"
MISSES="$DEST/.mirror-failures"
if rsync -az --delete --exclude 'backup.log' --exclude '.*' \
      -e 'ssh -o ConnectTimeout=10 -o BatchMode=yes' \
      "$DEST/" pi:supabase-backups/ 2>/dev/null; then
  echo "mirrored to pi:~/supabase-backups"
  rm -f "$MISSES"
else
  n=$(( $(cat "$MISSES" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$MISSES"
  echo "pi mirror FAILED, $n night(s) running (local copy is fine; Pi copy is now stale)" >&2
  if [ "$n" -ge 3 ]; then
    "$OPS" error supabase-backup "the backup mirror to the Pi has failed $n nights running; the Pi's copy is stale"
  else
    "$OPS" occurrence supabase-backup "the backup mirror to the Pi failed; the Pi's copy is stale"
  fi || echo "and reporting that to the ops responder failed" >&2
fi
