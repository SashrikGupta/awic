#!/usr/bin/env bash
# Ship the code (and optionally data/ + .env) to the Oracle VM and (re)start the bot.
#   scripts/deploy-oci.sh                 code only (keeps the VM's data/)
#   scripts/deploy-oci.sh --with-data     also copies your local data/ (WhatsApp login, db) and .env
#   scripts/deploy-oci.sh --build-on-vm   build the image on the VM even if it is small (no Docker here)
# The VM address comes from Terraform (infra/oci state), or from AWIC_VM_IP when this machine
# has no Terraform state:  AWIC_VM_IP=<VM_IP> scripts/deploy-oci.sh
# Needs: ssh access to ubuntu@<VM> (your key in the VM's ~/.ssh/authorized_keys).
set -euo pipefail
cd "$(dirname "$0")/.."
TF="${TERRAFORM:-terraform}"

WITH_DATA=0
BUILD_ON_VM=0
for arg in "$@"; do
  case "$arg" in
    --with-data) WITH_DATA=1 ;;
    --build-on-vm) BUILD_ON_VM=1 ;;
    *) echo "unknown option: $arg" >&2; exit 1 ;;
  esac
done

if [ -n "${AWIC_VM_IP:-}" ]; then
  IP="$AWIC_VM_IP"
  BACKUP_URL=""
else
  IP=$("$TF" -chdir=infra/oci output -raw public_ip)
  BACKUP_URL=$("$TF" -chdir=infra/oci output -raw backup_url)
fi
SSH=(ssh -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 "ubuntu@$IP")
HAVE_DOCKER=0
command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && HAVE_DOCKER=1

if [ "$WITH_DATA" = 1 ] && [ "$HAVE_DOCKER" = 1 ] && [ -n "$(docker compose ps -q 2>/dev/null)" ]; then
  echo "Stop the local bot first (docker compose down): one WhatsApp login cannot run in two places." >&2
  exit 1
fi
if [ "$WITH_DATA" = 1 ] && curl -fsS -m 2 http://localhost:3000/healthz >/dev/null 2>&1; then
  echo "A local bot is running on port 3000: stop it first (one WhatsApp login cannot run in two places)." >&2
  exit 1
fi

echo "→ Waiting for first-boot setup on $IP (Docker install, timers)"
"${SSH[@]}" 'cloud-init status --wait >/dev/null 2>&1 || true; command -v docker >/dev/null || { echo "docker missing: see /var/log/cloud-init-output.log" >&2; exit 1; }'

echo "→ Uploading code"
tar --exclude=./data --exclude=./.env --exclude=./node_modules --exclude=./.git \
    --exclude=./infra --exclude=./test --exclude=./.claude --exclude=./android -czf - . \
  | "${SSH[@]}" 'mkdir -p ~/awic && tar -xzf - -C ~/awic'

if [ "$WITH_DATA" = 1 ]; then
  echo "→ Uploading data/ and .env"
  FILES=(data)
  [ -f .env ] && FILES+=(.env)
  tar -czf - "${FILES[@]}" | "${SSH[@]}" 'tar -xzf - -C ~/awic'
fi

echo "→ VM settings: disk guard on (persisted in ~/awic/.env), backup URL (root-only)"
"${SSH[@]}" 'cd ~/awic && touch .env && sed -i "/^HOST_DISK_GUARD=/d" .env && echo HOST_DISK_GUARD=true >> .env'
if [ -n "$BACKUP_URL" ]; then
  printf "BACKUP_URL='%s'\n" "$BACKUP_URL" | "${SSH[@]}" 'sudo install -m 600 -o root -g root /dev/stdin /etc/awic/backup.env'
else
  echo "  (no Terraform state here: keeping the backup URL already on the VM)"
fi

REMOTE_ARCH=$("${SSH[@]}" 'uname -m')
REMOTE_MB=$("${SSH[@]}" "awk '/MemTotal/ {print int(\$2/1024)}' /proc/meminfo")
if [ "$REMOTE_MB" -lt 2048 ] && [ "$BUILD_ON_VM" = 0 ] && [ "$HAVE_DOCKER" = 0 ]; then
  echo "→ No Docker on this machine: building on the ${REMOTE_MB} MB VM instead (slow, ~10-20 min; it uses the VM's swap)"
  BUILD_ON_VM=1
fi
if [ "$REMOTE_MB" -lt 2048 ] && [ "$BUILD_ON_VM" = 0 ]; then
  # 1 GB micro VM: building there (npm + native better-sqlite3) would crawl or run out of
  # memory, so build here and ship the image. Needs the same CPU architecture.
  if [ "$REMOTE_ARCH" != "$(uname -m)" ]; then
    echo "VM is $REMOTE_ARCH with ${REMOTE_MB} MB RAM; this laptop is $(uname -m). Can't build here for it." >&2
    exit 1
  fi
  echo "→ Small VM (${REMOTE_MB} MB): building the image here and shipping it"
  docker compose build bot
  docker save awic:latest | gzip -1 | "${SSH[@]}" 'gunzip | sudo docker load'
  "${SSH[@]}" 'cd ~/awic && mkdir -p data && sudo chown -R 1000:1000 data && sudo docker compose up -d --no-build && sudo docker image prune -f >/dev/null'
else
  echo "→ Building ($REMOTE_ARCH, on the VM) and starting (the running bot keeps answering until the new image is ready)"
  "${SSH[@]}" 'cd ~/awic && mkdir -p data && sudo chown -R 1000:1000 data && sudo docker compose up -d --build && sudo docker image prune -f >/dev/null'
fi

echo "→ First backup"
"${SSH[@]}" 'sleep 20; sudo systemctl start awic-backup.service && cat /var/lib/awic/last-backup.json' \
  || echo "  backup did not run yet (check: ssh ubuntu@$IP sudo journalctl -u awic-backup)"

echo
echo "Done. Dashboard: ssh -N -L 3000:localhost:3000 ubuntu@$IP   then http://localhost:3000"
