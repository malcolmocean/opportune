#!/bin/bash
# Usage: deploy/deploy.sh <host-ip> [host-name]             e.g. deploy/deploy.sh 157.230.169.110 opportune.club
#        deploy/deploy.sh --staging <host-ip> [host-name]   e.g. deploy/deploy.sh --staging 157.230.169.110   (staging.opportune.club)
# Rsyncs this checkout to the box, installs deps, (re)starts the service, configures Caddy for HTTPS.
#
# Production: /opt/opportune, unit `opportune`, port 3400, the Caddyfile's first site.
# --staging:  a second node on the same box: /opt/opportune-staging, unit `opportune-staging`, port 3401, its own
#             database (data/ in its own directory), and the site file /etc/caddy/sites/staging.caddy. Its .env is
#             production's .env with deploy/staging.env on top, then .env.staging if there is one (deploy/staging-env.sh):
#             no Telegram polling, no push or WhatsApp. It never touches /opt/opportune or the `opportune` unit; Caddy
#             is reloaded (not restarted) and only when the new config is valid.
#             DNS first: an A record for the host name to the box (Cloudflare: DNS only, grey cloud), or Caddy gets no certificate.
set -eu
MODE=prod
if [ "${1:-}" = "--staging" ]; then MODE=staging; shift; fi
IP=${1:?ip}
cd "$(dirname "$0")/.."
ENV_FILE=${ENV_FILE:-.env}
# Deploy what is COMMITTED (git HEAD), never the working tree: agents edit files in parallel here. .env rides along separately.
STAGE=$(mktemp -d); trap 'rm -rf "$STAGE"' EXIT
git archive HEAD | tar -x -C "$STAGE"

if [ "$MODE" = staging ]; then
  HOST=${2:-staging.opportune.club}
  DIR=/opt/opportune-staging
  printf 'NODE_URL=https://%s\n' "$HOST" > "$STAGE/.node-url.env"
  # git HEAD's staging.env (what is deployed), then the local secret overrides, then the URL
  deploy/staging-env.sh "$ENV_FILE" "$STAGE/deploy/staging.env" $([ -f .env.staging ] && echo .env.staging) "$STAGE/.node-url.env" > "$STAGE/.env"
  rm "$STAGE/.node-url.env"
  PORT=$(sed -n 's/^PORT=//p' "$STAGE/.env")
  [ "$PORT" != 3400 ] && [ -n "$PORT" ] || { echo "staging must not use production's port (PORT=$PORT)" >&2; exit 1; }
  echo "deploying to STAGING $(git rev-parse --short HEAD): $(git log -1 --pretty=%s | cut -c1-60)"
  rsync -az --delete \
    --exclude node_modules --exclude 'data/' --exclude '.venv' --exclude '__pycache__' \
    "$STAGE/" root@$IP:$DIR/
  ssh root@$IP bash -s <<REMOTE
set -eu
cd $DIR
mkdir -p data
chown -R opportune:opportune $DIR
sudo -u opportune pnpm install --frozen-lockfile --prod=false >/dev/null
cp deploy/opportune-staging.service /etc/systemd/system/opportune-staging.service
systemctl daemon-reload
systemctl enable --now opportune-staging
systemctl restart opportune-staging
# Caddy: one more site, in a file of its own. Production's Caddyfile only gains the import line (a production deploy brings it too).
mkdir -p /etc/caddy/sites
printf '# written by deploy/deploy.sh --staging\n$HOST {\n\treverse_proxy localhost:$PORT\n\tencode gzip\n\theader X-Robots-Tag "noindex, nofollow"\n}\n' > /etc/caddy/sites/staging.caddy
grep -q '^import /etc/caddy/sites/' /etc/caddy/Caddyfile || printf '\nimport /etc/caddy/sites/*.caddy\n' >> /etc/caddy/Caddyfile
if OPPORTUNE_HOST="\$(sed -n 's/^OPPORTUNE_HOST=//p' /etc/caddy/env)" caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  systemctl reload caddy
else
  rm /etc/caddy/sites/staging.caddy
  echo "Caddy did not accept the staging site: took it out again, production is as it was. Run: caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile" >&2
  exit 1
fi
sleep 3
systemctl is-active opportune-staging caddy opportune
curl -fsS localhost:$PORT/api/health
echo
REMOTE
  echo "deployed → https://$HOST   (logs: ssh root@$IP journalctl -u opportune-staging -f)"
  exit 0
fi

HOST=${2:-$IP.sslip.io}; case "$HOST" in *sslip.io*) ;; *) HOST="$HOST, $IP.sslip.io";; esac
cp "$ENV_FILE" "$STAGE/.env"
echo "deploying $(git rev-parse --short HEAD): $(git log -1 --pretty=%s | cut -c1-60)"
rsync -az --delete \
  --exclude node_modules --exclude 'data/' --exclude '.venv' --exclude '__pycache__' \
  "$STAGE/" root@$IP:/opt/opportune/
ssh root@$IP bash -s <<REMOTE
set -eu
cd /opt/opportune
chown -R opportune:opportune /opt/opportune
sudo -u opportune pnpm install --frozen-lockfile --prod=false >/dev/null
[ -d sources/mapsSharing/.venv ] || sudo -u opportune sh sources/mapsSharing/setup.sh >/dev/null 2>&1 || true
cp deploy/opportune.service /etc/systemd/system/opportune.service
printf 'OPPORTUNE_HOST=$HOST\n' > /etc/caddy/env
mkdir -p /etc/caddy/sites
# the new Caddyfile goes in only when Caddy accepts it; else the old one stays and the site keeps running
cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.prev 2>/dev/null || true
cp deploy/Caddyfile /etc/caddy/Caddyfile
if ! OPPORTUNE_HOST='$HOST' caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  if [ -f /etc/caddy/Caddyfile.prev ]; then cp /etc/caddy/Caddyfile.prev /etc/caddy/Caddyfile; fi
  echo "Caddy did not accept deploy/Caddyfile: kept the Caddyfile that was there. Run: caddy validate --adapter caddyfile --config /opt/opportune/deploy/Caddyfile" >&2
fi
mkdir -p /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironmentFile=/etc/caddy/env\n' > /etc/systemd/system/caddy.service.d/env.conf
systemctl daemon-reload
systemctl enable --now opportune
systemctl restart opportune
systemctl restart caddy
sleep 2
systemctl is-active opportune caddy
REMOTE
echo "deployed → https://$HOST"
