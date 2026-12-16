#!/usr/bin/env bash
# PostgreSQL custom-format backup; optional API report and rclone offsite copy.
# Required: DATABASE_URL, BACKUP_DIR. Optional: API_URL, BACKUP_REPORT_TOKEN,
# RCLONE_REMOTE. Run with bash; pg_dump must match or exceed server major version.
set -euo pipefail
: "${DATABASE_URL:?DATABASE_URL is required}"
: "${BACKUP_DIR:?BACKUP_DIR is required}"
umask 077
mkdir -p -- "$BACKUP_DIR"
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
FILE="$BACKUP_DIR/academicall-$(date -u +%Y%m%d-%H%M%S)-$$.dump"
json_escape() {
  local text="$1"
  text=${text//\\/\\\\}; text=${text//\"/\\\"}
  text=${text//$'\n'/\\n}; text=${text//$'\r'/\\r}; text=${text//$'\t'/\\t}
  printf '%s' "$text"
}
report() {
  if [ -z "${API_URL:-}" ] || [ -z "${BACKUP_REPORT_TOKEN:-}" ]; then return; fi
  curl -fsS -X POST "${API_URL%/}/admin/backups/report" \
    -H "Authorization: Bearer $BACKUP_REPORT_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"status\":\"$1\",\"sizeBytes\":$2,\"location\":\"$(json_escape "$3")\",\"note\":\"$(json_escape "$4")\",\"startedAt\":\"$STARTED\"}" >/dev/null 2>&1 || true
}
# Never echo the connection URL or raw pg_dump errors into reports.
if ! pg_dump --dbname="$DATABASE_URL" --format=custom --no-owner --file "$FILE" 2>/dev/null; then
  rm -f -- "$FILE"
  report failed 0 "" 'pg_dump failed; check database connectivity and client version'
  echo 'Backup failed (pg_dump).' >&2
  exit 1
fi
SIZE=$(stat -c %s "$FILE")
LOC="$FILE"
if [ -n "${RCLONE_REMOTE:-}" ]; then
  if ! rclone copy "$FILE" "$RCLONE_REMOTE" >/dev/null 2>&1; then
    report failed "$SIZE" "$FILE" 'Offsite copy failed; local dump retained'
    echo 'Offsite copy failed; local dump retained.' >&2
    exit 1
  fi
  LOC="$RCLONE_REMOTE/$(basename "$FILE")"
fi
# Keep the newest 14 files, safely handling spaces in BACKUP_DIR.
shopt -s nullglob
DUMPS=("$BACKUP_DIR"/academicall-*.dump)
if ((${#DUMPS[@]})); then
  mapfile -d '' -t DUMPS < <(printf '%s\0' "${DUMPS[@]}" | sort -zr)
fi
for ((i=14; i<${#DUMPS[@]}; i++)); do rm -f -- "${DUMPS[i]}"; done
report ok "$SIZE" "$LOC" ''
echo 'Backup completed.'
