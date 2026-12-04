#!/usr/bin/env bash
# Installs or updates SecObserve on this host (zotac2080) from ~/secobserve.
# Safe to re-run: secrets are generated once, the derived lines of .env and
# the compose stack converge, serve routes are re-applied. Prints no secret.
set -euo pipefail

DIR="${SECOBSERVE_HOME:-$HOME/secobserve}"
VERSION="1.67.0"
cd "$DIR"
umask 077

host="$(tailscale status --self --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"

if [ ! -f .env ]; then
  python3 -c '
import base64, os, secrets
print(f"SO_ADMIN_PASSWORD={secrets.token_urlsafe(24)}")
print(f"SO_DATABASE_PASSWORD={secrets.token_urlsafe(24)}")
print(f"SO_DJANGO_SECRET_KEY={secrets.token_urlsafe(64)}")
print(f"SO_FIELD_ENCRYPTION_KEY={base64.urlsafe_b64encode(os.urandom(32)).decode()}")
' > .env
  echo "wrote $DIR/.env (secrets generated)"
fi
sed -i -E '/^SO_(VERSION|HOSTNAME|PUBLIC_URL|PUBLIC_API_URL)=/d' .env
printf 'SO_VERSION=%s\nSO_HOSTNAME=%s\nSO_PUBLIC_URL=https://%s:10443\nSO_PUBLIC_API_URL=https://%s:10444\n' \
  "$VERSION" "$host" "$host" "$host" >> .env
chmod 600 .env

mkdir -p tokens backups
docker compose --env-file .env -f compose.yaml up -d --remove-orphans

sudo -n tailscale serve --bg --https=10443 http://127.0.0.1:18300 >/dev/null
sudo -n tailscale serve --bg --https=10444 http://127.0.0.1:18301 >/dev/null

sudo -n install -m 644 systemd/secobserve-*.service systemd/secobserve-*.timer /etc/systemd/system/
sudo -n systemctl daemon-reload
sudo -n systemctl enable --now secobserve-scan.timer secobserve-audit.timer secobserve-backup.timer >/dev/null

for _ in $(seq 1 60); do
  if curl -fs -o /dev/null http://127.0.0.1:18301/api/status/health/; then
    echo "SecObserve $VERSION is up: https://$host:10443 (API https://$host:10444)"
    exit 0
  fi
  sleep 5
done
echo "backend did not become healthy; see: docker compose -f $DIR/compose.yaml logs backend" >&2
exit 1
