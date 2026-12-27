#!/usr/bin/env bash
# The daily database backup (README § Backups), run under ops-job on both machines:
#   backup.sh [dir]             the MacBook: make today's dump if none is made, then even out the copies with the Pi
#   backup.sh --fallback [dir]  the Pi, later: make it if the MacBook has not
#
# launchd starts jobs with PATH=/usr/bin:/bin:/usr/sbin:/sbin, which does not contain node. Widened here
# rather than in the plist so any caller gets the same behaviour.
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
cd "$(dirname "$0")" || exit 1
# Only the SUPABASE_* lines, taken literally. Sourcing the whole .env as shell runs part of any value
# with a space in it as a command (MAPS_PRIVATE_KEY is an unquoted PEM: "PRIVATE: command not found").
ENV_FILE="${DATA_LAYER_ENV:-.env}"
if [ -f "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in SUPABASE_*=*) export "$line" ;; esac
  done < "$ENV_FILE"
fi
FALLBACK=""; [ "${1:-}" = --fallback ] && { FALLBACK=--fallback; shift; }
DEST="${1:-$HOME/supabase-backups}"
ME="${BACKUP_AS:-$([ "$(uname)" = Darwin ] && echo mac || echo pi)}"
command -v node >/dev/null || { echo "node not found on PATH: $PATH" >&2; exit 127; }
echo "--- $(date '+%Y-%m-%d %H:%M:%S') $ME"
# A dark wake ends in a minute or two unless something holds it.
KEEP_AWAKE=(); command -v caffeinate >/dev/null && KEEP_AWAKE=(caffeinate -is)
${KEEP_AWAKE[@]+"${KEEP_AWAKE[@]}"} node db-backup/day.mjs "$DEST" --as "$ME" ${FALLBACK:+$FALLBACK}; made=$?
[ -n "$FALLBACK" ] && exit "$made"

# The copies are evened out even when today's dump failed: the Pi may hold one this Mac missed. The Mac cannot always
# reach the Pi, and that does not fail the backup: an occurrence, and an error from the third day in a row.
OPS="${OPS:-$HOME/repos/health/responder/bin/ops}"
MISSES="$DEST/.mirror-failures"
${KEEP_AWAKE[@]+"${KEEP_AWAKE[@]}"} node db-backup/copies.mjs "$DEST" "${BACKUP_PEER:-pi}" "${BACKUP_PEER_DIR:-supabase-backups}"; even=$?
if [ "$even" -eq 0 ]; then rm -f "$MISSES"
elif [ "$even" -eq 75 ]; then
  today=$(date +%F); grep -qx "$today" "$MISSES" 2>/dev/null || echo "$today" >> "$MISSES"
  n=$(wc -l < "$MISSES" | tr -d ' ')
  if [ "$n" -ge 3 ]; then
    "$OPS" error supabase-backup "the database backups have not been copied between the Mac and the Pi for days" "$n days: the Pi cannot be reached"
  else
    "$OPS" occurrence supabase-backup "the database backups were not copied between the Mac and the Pi"
  fi || echo "and reporting that to the ops responder failed" >&2
else exit "$even"; fi
exit "$made"
