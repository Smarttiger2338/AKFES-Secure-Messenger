#!/usr/bin/env bash
set -euo pipefail

ROOT=/opt/akfes
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$ROOT/backups/$STAMP"
[[ ! -e "$DEST" && ! -L "$DEST" ]] || { echo "Backup destination already exists: $DEST" >&2; exit 1; }
install -d -o root -g root -m 0700 -- "$DEST"

cd "$ROOT/app/deploy/vultr-production"
set -a
source <(sed 's/\r$//' .env.production)
source <(sed 's/\r$//' "$ROOT/secrets/production.env")
source <(sed 's/\r$//' "$ROOT/app/release/docker-image-digests.env")
set +a

services_were_stopped=false
resume_services() {
  if [[ "$services_were_stopped" == true ]]; then
    docker compose up -d api grants auth >/dev/null || true
  fi
}
on_exit() {
  status=$?
  resume_services
  exit "$status"
}
trap on_exit EXIT

echo 'Stopping API and authentication writes for a consistent backup...'
docker compose stop auth api >/dev/null
services_were_stopped=true

docker compose exec -T db sh -ec '
  export PGPASSWORD="$POSTGRES_API_PASSWORD"
  exec pg_dump -U akfes_api -d akfes -Fc
' > "$DEST/postgres.dump"
[[ -s "$DEST/postgres.dump" ]] || { echo 'Database backup is empty.' >&2; exit 1; }
tar --numeric-owner --one-file-system -C "$ROOT/data" -czf "$DEST/encrypted-files.tar.gz" files
[[ -s "$DEST/encrypted-files.tar.gz" ]] || { echo 'Encrypted-file backup is empty.' >&2; exit 1; }
sha256sum "$DEST/postgres.dump" "$DEST/encrypted-files.tar.gz" > "$DEST/SHA256SUMS"
"$ROOT/app/deploy/vultr-production/verify-backup.sh" "$DEST"

resume_services
for attempt in $(seq 1 30); do
  if curl -fsS --max-time 3 http://127.0.0.1:18001/health/ready >/dev/null \
    && curl -fsS --max-time 3 http://127.0.0.1:18003/health/ready >/dev/null; then
    break
  fi
  if [[ "$attempt" -eq 30 ]]; then
    echo 'Backup succeeded, but a stopped service did not become ready.' >&2
    exit 1
  fi
  sleep 2
done
services_were_stopped=false

find "$ROOT/backups" -mindepth 1 -maxdepth 1 -type d -mtime +14 -print
echo "Backup created: $DEST"
echo 'The final find output is a dry-run list only; old backups are not deleted automatically.'
