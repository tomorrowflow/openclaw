#!/usr/bin/env bash
# Nightly pg_dump of the SecObserve database, keeping the last 7.
set -euo pipefail
DIR="${SECOBSERVE_HOME:-$HOME/secobserve}"
cd "$DIR"
umask 077
mkdir -p backups
dump="backups/secobserve-$(date -u +%Y%m%d).dump"
docker compose --env-file .env -f compose.yaml exec -T postgres pg_dump -U secobserve -Fc secobserve >"$dump.tmp"
mv "$dump.tmp" "$dump"
# The dump is useless without SO_FIELD_ENCRYPTION_KEY, so .env is kept beside it.
cp .env backups/env
ls -1t backups/secobserve-*.dump | tail -n +8 | xargs -r rm --
