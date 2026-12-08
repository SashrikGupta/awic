#!/usr/bin/env bash
# Ship the code (and optionally data/ + .env) to the Oracle VM and (re)start the bot.
#   scripts/deploy-oci.sh              code only (keeps the VM's data/)
#   scripts/deploy-oci.sh --with-data  also copies your local data/ (WhatsApp login, db) and .env
# Needs: terraform applied in infra/oci, ssh key from terraform.tfvars loaded.
set -euo pipefail
cd "$(dirname "$0")/.."
TF="${TERRAFORM:-terraform}"
IP=$("$TF" -chdir=infra/oci output -raw public_ip)
BACKUP_URL=$("$TF" -chdir=infra/oci output -raw backup_url)
SSH=(ssh -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 "ubuntu@$IP")

if [[ "${1:-}" == "--with-data" ]] && [ -n "$(docker compose ps -q 2>/dev/null)" ]; then
  echo "Stop the local bot first (docker compose down): one WhatsApp login cannot run in two places." >&2
  exit 1
fi

echo "→ Waiting for first-boot setup on $IP (Docker install, timers)"
"${SSH[@]}" 'cloud-init status --wait >/dev/null 2>&1 || true; command -v docker >/dev/null || { echo "docker missing: see /var/log/cloud-init-output.log" >&2; exit 1; }'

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

echo "→ VM settings: disk guard on (persisted in ~/awic/.env), backup URL (root-only)"
"${SSH[@]}" 'cd ~/awic && touch .env && sed -i "/^HOST_DISK_GUARD=/d" .env && echo HOST_DISK_GUARD=true >> .env'
printf "BACKUP_URL='%s'\n" "$BACKUP_URL" | "${SSH[@]}" 'sudo install -m 600 -o root -g root /dev/stdin /etc/awic/backup.env'

echo "→ Building (arm64, on the VM) and starting"
"${SSH[@]}" 'cd ~/awic && mkdir -p data && sudo chown -R 1000:1000 data && sudo docker compose up -d --build && sudo docker image prune -f >/dev/null'

echo "→ First backup"
"${SSH[@]}" 'sleep 20; sudo systemctl start awic-backup.service && cat /var/lib/awic/last-backup.json' \
  || echo "  backup did not run yet (check: ssh ubuntu@$IP sudo journalctl -u awic-backup)"

echo
echo "Done. Dashboard: ssh -N -L 3000:localhost:3000 ubuntu@$IP   then http://localhost:3000"
