#!/usr/bin/env bash
# Make the day's cloud copy if nobody has (README § The uploaded files' backups). Run under ops-job:
#   run-cloud.sh             on Fly, every hour, so a copy that failed is tried again within the hour
#   run-cloud.sh --fallback  on the MacBook, three hours after a copy falls due: finding it still to be made means Fly
#                            did not make it, which is reported, and it makes the copy itself
set -uo pipefail
cd "$(dirname "$0")" || exit 1
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
# On Fly the settings are the app's secrets. Elsewhere: two files, read literally, never as shell.
load() { while IFS= read -r line || [ -n "$line" ]; do case "$line" in $2) export "$line" ;; esac; done < "$1"; }
if [ -z "${FLY_APP_NAME:-}" ]; then
  load "${DATA_LAYER_ENV:-../.env}" 'SUPABASE_*=*'
  load "${STORAGE_CLOUD_ENV:-$HOME/.config/storage-backup/cloud.env}" '[A-Z]*=*'
fi
last=$(node due.mjs 10:00); rc=$?
echo "$last"
[ "$rc" -eq 3 ] && exit 0
[ "$rc" -eq 0 ] || exit "$rc"
if [ "${1:-}" = --fallback ]; then
  "${OPS:-$HOME/repos/health/responder/bin/ops}" error storage-cloud-backup "the MacBook is making today's cloud copy of the uploaded files: Fly did not" "$last" ||
    echo "and reporting that to the ops responder failed" >&2
fi
exec node backup.mjs cloud
