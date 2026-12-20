#!/usr/bin/env bash
# Restore the bot's state (database + WhatsApp login) from the Object Storage backups.
#   scripts/restore-oci.sh            newest backup
#   scripts/restore-oci.sh --list     show the backups
#   scripts/restore-oci.sh NAME       a specific one, e.g. awic-3-wed.tgz
#   scripts/restore-oci.sh --download only download the newest to ./awic-restore.tgz
#
# After a reclaimed/deleted VM:  cd infra/oci && terraform apply,
#   then scripts/deploy-oci.sh (code only), then this script.
# Without Terraform state on this machine, pass both: AWIC_VM_IP=… AWIC_BACKUP_URL=… scripts/restore-oci.sh
# (the backup URL is also on the VM:  ssh ubuntu@<VM> sudo cat /etc/awic/backup.env)
set -euo pipefail
cd "$(dirname "$0")/.."
TF="${TERRAFORM:-terraform}"
BACKUP_URL="${AWIC_BACKUP_URL:-$("$TF" -chdir=infra/oci output -raw backup_url)}"

LIST=$(curl -fsS "${BACKUP_URL}?fields=name,size,timeModified")
pick_newest() {
  python3 -c '
import json, re, sys
objs = [o for o in json.load(sys.stdin).get("objects", []) if re.fullmatch(r"awic-[1-7]-[a-z]{3}\.tgz", o["name"])]
if not objs: sys.exit("no backups found in the bucket")
print(max(objs, key=lambda o: o.get("timeModified", ""))["name"])'
}

case "${1:-}" in
  --list)
    echo "$LIST" | python3 -c 'import json,sys
for o in sorted(json.load(sys.stdin).get("objects", []), key=lambda o: o.get("timeModified", "")):
    print("%s  %8.1f MB  %s" % (o.get("timeModified", "?"), int(o.get("size", 0)) / 1048576, o["name"]))'
    exit 0 ;;
  --download)
    NAME=$(echo "$LIST" | pick_newest)
    curl -fsS -o awic-restore.tgz "${BACKUP_URL}${NAME}"
    echo "Downloaded $NAME to ./awic-restore.tgz"
    exit 0 ;;
  "") NAME=$(echo "$LIST" | pick_newest) ;;
  *) NAME="$1" ;;
esac

IP="${AWIC_VM_IP:-$("$TF" -chdir=infra/oci output -raw public_ip)}"
SSH=(ssh -o StrictHostKeyChecking=accept-new "ubuntu@$IP")
echo "→ Restoring $NAME to $IP"
read -r -p "This replaces the VM's database, WhatsApp login, reference library and stickers (the current ones are kept as data.before-restore-*). Continue? [y/N] " ok
[[ "$ok" == [yY] ]] || exit 1

curl -fsS "${BACKUP_URL}${NAME}" | "${SSH[@]}" '
set -euo pipefail
cd ~/awic
sudo docker compose stop bot </dev/null >/dev/null 2>&1 || true
STAMP=$(date +%Y%m%d-%H%M%S)
sudo mkdir -p "data.before-restore-$STAMP" </dev/null
sudo sh -c "mv data/awic.db* data/auth data/library data/stickers data.before-restore-$STAMP/ 2>/dev/null || true" </dev/null
sudo mkdir -p data </dev/null
sudo tar -xzf - -C data
sudo mv data/.backup/awic.db data/awic.db
sudo rm -rf data/.backup
sudo chown -R 1000:1000 data
sudo docker compose up -d
echo "restored; previous state kept in ~/awic/data.before-restore-$STAMP"
'
echo "Done. Check the dashboard: ssh -N -L 3000:localhost:3000 ubuntu@$IP"
