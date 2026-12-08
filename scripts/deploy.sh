#!/usr/bin/env bash
# Ship code (and optionally data/ + .env) to the VM and (re)start the bot.
# usage: ZONE=us-central1-a scripts/deploy.sh [--with-data]
set -euo pipefail
cd "$(dirname "$0")/.."
ZONE="${ZONE:-us-central1-a}"
SSH=(gcloud compute ssh awic --zone "$ZONE" --tunnel-through-iap --)

if [[ "${1:-}" == "--with-data" ]]; then
  if [ -n "$(docker compose ps -q 2>/dev/null)" ]; then
    echo "Stop the local bot first (docker compose down): one WhatsApp login cannot run twice." >&2
    exit 1
  fi
fi

echo "→ Uploading code"
tar --exclude=./data --exclude=./.env --exclude=./node_modules --exclude=./.git \
    --exclude=./infra --exclude=./test --exclude=./.claude -czf - . \
  | "${SSH[@]}" 'mkdir -p ~/awic && tar -xzf - -C ~/awic'

if [[ "${1:-}" == "--with-data" ]]; then
  echo "→ Uploading data/ and .env"
  FILES=(data)
  [ -f .env ] && FILES+=(.env)
  tar -czf - "${FILES[@]}" | "${SSH[@]}" 'tar -xzf - -C ~/awic'
fi

echo "→ Building and starting"
"${SSH[@]}" 'cd ~/awic && mkdir -p data && sudo chown -R 1000:1000 data && sudo HOST_DISK_GUARD=true docker compose up -d --build && sudo docker image prune -f >/dev/null'
echo "Done. Web page: gcloud compute ssh awic --zone $ZONE --tunnel-through-iap -- -N -L 3000:localhost:3000"
