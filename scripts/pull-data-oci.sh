#!/usr/bin/env bash
# Copy the live bot's state from the Oracle VM into this machine's data/ (cloud → local).
#   scripts/pull-data-oci.sh               database + reference library (no WhatsApp login)
#   scripts/pull-data-oci.sh --with-auth   also the WhatsApp login (data/auth): see the warning below
# The VM keeps running; the database is snapshotted live with SQLite's backup API.
# Your current local data/awic.db* and data/library are moved to data.before-pull-<time>/ first.
# The VM address comes from Terraform (infra/oci state), or from AWIC_VM_IP:
#   AWIC_VM_IP=<VM_IP> scripts/pull-data-oci.sh
#
# WARNING: the copied database has the same chats switched on and the same schedules. If you then
# run the bot locally AND link the same WhatsApp number, both copies answer and schedules fire
# twice. Locally, use the dashboard Playground only, link a different (test) number, or switch the
# chats off in the local dashboard. Never start a local bot with a pulled data/auth while the VM
# is running: one WhatsApp login cannot run in two places.
set -euo pipefail
cd "$(dirname "$0")/.."
TF="${TERRAFORM:-terraform}"

WITH_AUTH=0
for arg in "$@"; do
  case "$arg" in
    --with-auth) WITH_AUTH=1 ;;
    *) echo "unknown option: $arg" >&2; exit 1 ;;
  esac
done

IP="${AWIC_VM_IP:-$("$TF" -chdir=infra/oci output -raw public_ip)}"
SSH=(ssh -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 "ubuntu@$IP")

# A local bot holds data/awic.db open: replacing it underneath would corrupt what it writes next.
if curl -fsS -m 2 http://localhost:3000/healthz >/dev/null 2>&1; then
  echo "A local bot is running on port 3000: stop it first (Ctrl+C, or docker compose down)." >&2
  echo "(If that is your ssh tunnel to the VM, close the tunnel first.)" >&2
  exit 1
fi
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && [ -n "$(docker compose ps -q 2>/dev/null)" ]; then
  echo "The local Docker bot is running: docker compose down first." >&2
  exit 1
fi

echo "→ Snapshotting the database on $IP"
"${SSH[@]}" "WITH_AUTH=$WITH_AUTH bash -s" <<'REMOTE'
set -euo pipefail
cd ~/awic
if [ -z "$(sudo docker compose ps -q bot 2>/dev/null)" ]; then
  echo "the bot container is not running on the VM" >&2; exit 1
fi
sudo rm -rf data/.pull
sudo docker compose exec -T bot node --input-type=module -e "
import Database from 'better-sqlite3'
import fs from 'node:fs'
fs.mkdirSync('/app/data/.pull', { recursive: true })
const db = new Database('/app/data/awic.db', { readonly: true, fileMustExist: true })
await db.backup('/app/data/.pull/awic.db')
db.close()" </dev/null
[ -d data/library ] && sudo cp -a data/library data/.pull/library
# WhatsApp rewrites auth/ constantly: copy it first so tar does not see it change
[ "$WITH_AUTH" = 1 ] && sudo cp -a data/auth data/.pull/auth
true
REMOTE

STAMP=$(date +%Y%m%d-%H%M%S)
TMP=$(mktemp -d)
cleanup() { rm -rf "$TMP"; "${SSH[@]}" 'sudo rm -rf ~/awic/data/.pull' >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "→ Downloading"
"${SSH[@]}" 'sudo tar -czf - -C ~/awic/data/.pull .' | tar -xzf - -C "$TMP"
[ -s "$TMP/awic.db" ] || { echo "download failed: no database in the archive" >&2; exit 1; }

mkdir -p data
KEEP="data.before-pull-$STAMP"
mkdir -p "$KEEP"
moved=0
for f in data/awic.db data/awic.db-wal data/awic.db-shm data/library; do
  [ -e "$f" ] && { mv "$f" "$KEEP/"; moved=1; }
done
if [ "$WITH_AUTH" = 1 ] && [ -e data/auth ]; then mv data/auth "$KEEP/"; moved=1; fi
[ "$moved" = 1 ] || rmdir "$KEEP"

mv "$TMP/awic.db" data/awic.db
[ -d "$TMP/library" ] && mv "$TMP/library" data/library
[ "$WITH_AUTH" = 1 ] && [ -d "$TMP/auth" ] && mv "$TMP/auth" data/auth

echo "✓ Pulled into data/ ($(du -sh data/awic.db | cut -f1) database$([ -d data/library ] && echo ', library')$([ "$WITH_AUTH" = 1 ] && echo ', WhatsApp login'))"
[ "$moved" = 1 ] && echo "  your previous local copy is in $KEEP/"
cat <<'NOTE'

Before running the bot locally on this copy: it has the VM's chats switched on and its schedules.
  • Playground only: fine (it never sends to WhatsApp).
  • Linking WhatsApp locally: use a different (test) number, or switch the chats off on the local
    dashboard first. The VM keeps answering on the real number either way.
NOTE
if [ "$WITH_AUTH" = 1 ]; then
  echo "  • You pulled the WhatsApp login: do NOT start the bot locally while the VM bot is running."
fi
