#!/bin/bash
# First-boot setup for the AWIC VM (Ubuntu 24.04 arm64 on OCI). Runs once as root via
# cloud-init; safe to run again by hand (sudo bash cloud-init.sh). Logs: /var/log/cloud-init-output.log
set -euo pipefail

timedatectl set-timezone Asia/Kolkata || true

# ---- swap on small VMs (E2.1.Micro has 1 GB): keeps apt/Docker/the OS from OOM-killing.
#      The bot container itself is capped with no swap (docker-compose memswap_limit).
MEM_MB=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$MEM_MB" -lt 2048 ] && ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  sysctl -w vm.swappiness=10 && echo 'vm.swappiness=10' > /etc/sysctl.d/60-awic-swap.conf
fi

# ---- small journal ----
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/awic.conf <<'EOF'
[Journal]
SystemMaxUse=200M
EOF
systemctl restart systemd-journald || true

# ---- OCI's Ubuntu images ship an iptables FORWARD "REJECT" rule that breaks Docker's
#      container networking; drop it (inbound is still SSH-only via the OCI security list
#      and the image's INPUT rules).
if [ -f /etc/iptables/rules.v4 ]; then
  sed -i '/-A FORWARD -j REJECT --reject-with icmp-host-prohibited/d' /etc/iptables/rules.v4
  iptables -D FORWARD -j REJECT --reject-with icmp-host-prohibited 2>/dev/null || true
fi

# ---- sshd also on 443: mobile networks often block outgoing port 22 (the phone app's ConnectBot
#      tunnel). The OCI security list opens 443 only when ssh_allow_anywhere = true. Login stays key-only.
printf '# AWIC: phone networks often block 22, so sshd also listens on 443\nPort 22\nPort 443\n' > /etc/ssh/sshd_config.d/10-awic-ports.conf
R22='-A INPUT -p tcp -m state --state NEW -m tcp --dport 22 -j ACCEPT'
R443='-A INPUT -p tcp -m state --state NEW -m tcp --dport 443 -j ACCEPT'
if [ -f /etc/iptables/rules.v4 ] && ! grep -qxF -- "$R443" /etc/iptables/rules.v4; then
  sed -i "\#^$R22\$#a $R443" /etc/iptables/rules.v4
  iptables -C INPUT -p tcp -m state --state NEW -m tcp --dport 443 -j ACCEPT 2>/dev/null ||
    iptables -I INPUT "$(iptables -S INPUT | grep -n -- '-j REJECT' | head -1 | cut -d: -f1 | awk '{print $1-1}')" -p tcp -m state --state NEW -m tcp --dport 443 -j ACCEPT
fi
sshd -t && { systemctl daemon-reload; systemctl restart ssh.socket 2>/dev/null || systemctl restart ssh; }

# ---- Docker Engine + Compose plugin (Docker's apt repo, arm64) ----
if ! command -v docker >/dev/null; then
  apt-get update
  apt-get install -y ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi
usermod -aG docker ubuntu || true

# every container's logs rotate by default
if [ ! -f /etc/docker/daemon.json ]; then
  cat > /etc/docker/daemon.json <<'EOF'
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }
EOF
  systemctl restart docker
fi

mkdir -p /etc/awic /var/lib/awic /home/ubuntu/awic
chown ubuntu:ubuntu /home/ubuntu/awic
chmod 700 /etc/awic

# ---- host disk guard: daily prune + hourly emergency prune above 50% ----
cat > /usr/local/bin/awic-prune <<'EOF'
#!/bin/sh
docker image prune -af --filter "until=72h" >/dev/null 2>&1
docker builder prune -af --filter "until=72h" >/dev/null 2>&1
apt-get clean
journalctl --vacuum-size=200M >/dev/null 2>&1
EOF
cat > /usr/local/bin/awic-disk-guard <<'EOF'
#!/bin/sh
USED=$(df --output=pcent / | tail -1 | tr -dc '0-9')
if [ "$USED" -gt 50 ]; then
  logger -t awic-disk-guard "disk at ${USED}%, pruning docker"
  docker system prune -af >/dev/null 2>&1
  docker builder prune -af >/dev/null 2>&1
  apt-get clean
  journalctl --vacuum-size=100M >/dev/null 2>&1
fi
EOF

# ---- nightly backup of data/ (db snapshot + WhatsApp login + reference library + stickers) to Object Storage ----
# /etc/awic/backup.env (root-only, written by scripts/deploy-oci.sh) holds BACKUP_URL.
cat > /usr/local/bin/awic-backup <<'EOF'
#!/bin/bash
set -euo pipefail
. /etc/awic/backup.env                     # BACKUP_URL=https://objectstorage.../o/
MAX_MB="${BACKUP_MAX_MB:-1500}"
APP=/home/ubuntu/awic
cd "$APP"
if [ -z "$(docker compose ps -q bot 2>/dev/null)" ]; then
  echo "bot container not running, nothing to back up" >&2; exit 1
fi
# consistent snapshot of the live SQLite db, taken inside the container
docker compose exec -T bot node --input-type=module -e "
import Database from 'better-sqlite3'
import fs from 'node:fs'
fs.mkdirSync('/app/data/.backup', { recursive: true })
const db = new Database('/app/data/awic.db', { readonly: true, fileMustExist: true })
await db.backup('/app/data/.backup/awic.db')
db.close()"
TMP=$(mktemp /tmp/awic-backup.XXXXXX.tgz)
trap 'rm -f "$TMP"; rm -rf "$APP/data/.backup"' EXIT
# WhatsApp rewrites auth/ constantly, which makes tar fail ("file changed as we read it"):
# archive a copy taken a moment earlier instead (same layout in the archive: auth/ at the top).
cp -a "$APP/data/auth" "$APP/data/.backup/auth"
# the per-chat reference library and the learned stickers (small files) go in too, when there are any
LIB=(); [ -d "$APP/data/library" ] && LIB=(library); [ -d "$APP/data/stickers" ] && LIB+=(stickers)
tar -czf "$TMP" -C "$APP/data" .backup/awic.db "${LIB[@]}" -C "$APP/data/.backup" auth
SIZE_MB=$(( $(stat -c %s "$TMP") / 1048576 ))
if [ "$SIZE_MB" -gt "$MAX_MB" ]; then
  echo "backup is ${SIZE_MB} MB (> ${MAX_MB} MB), not uploaded" >&2; exit 1
fi
NAME="awic-$(date +%u-%a | tr 'A-Z' 'a-z').tgz"   # 7 rotating slots: awic-1-mon.tgz ...
curl -fsS --retry 3 -X PUT -H 'Content-Type: application/gzip' --data-binary @"$TMP" "${BACKUP_URL}${NAME}" >/dev/null
echo "{\"ts\":\"$(date -Is)\",\"object\":\"$NAME\",\"mb\":$SIZE_MB}" > /var/lib/awic/last-backup.json
logger -t awic-backup "uploaded $NAME (${SIZE_MB} MB)"
EOF
chmod 755 /usr/local/bin/awic-prune /usr/local/bin/awic-disk-guard /usr/local/bin/awic-backup

# ---- systemd timers (no dependency on a cron daemon) ----
unit() { # name, description, exec, OnCalendar
  cat > "/etc/systemd/system/$1.service" <<EOF
[Unit]
Description=$2
After=docker.service
[Service]
Type=oneshot
ExecStart=$3
EOF
  cat > "/etc/systemd/system/$1.timer" <<EOF
[Unit]
Description=$2 (timer)
[Timer]
OnCalendar=$4
Persistent=true
RandomizedDelaySec=300
[Install]
WantedBy=timers.target
EOF
}
unit awic-prune      "AWIC: prune old Docker images, apt cache, journal" /usr/local/bin/awic-prune      "*-*-* 04:30:00"
unit awic-disk-guard "AWIC: emergency prune when the disk passes 50%"    /usr/local/bin/awic-disk-guard "hourly"
unit awic-backup     "AWIC: back up data/ to Object Storage"              /usr/local/bin/awic-backup     "*-*-* 03:15:00"
systemctl daemon-reload
systemctl enable --now awic-prune.timer awic-disk-guard.timer awic-backup.timer

echo "AWIC cloud-init done"
