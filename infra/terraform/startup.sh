#!/bin/bash
# Runs as root on every boot of the VM; must stay idempotent.
set -euo pipefail

# 1 GB swap: npm ci / image builds need more than 1 GB RAM. The bot container itself
# is capped at 512 MB with no swap (docker-compose.yml), so swap only serves builds.
if [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
swapon /swapfile 2>/dev/null || true
sysctl -qw vm.swappiness=10

# Keep the system journal small
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/awic.conf <<'EOF'
[Journal]
SystemMaxUse=200M
EOF
systemctl restart systemd-journald || true

# Docker Engine + Compose plugin from Docker's apt repository
if ! command -v docker >/dev/null; then
  apt-get update
  apt-get install -y ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi

# Docker daemon: rotate all container logs by default
if [ ! -f /etc/docker/daemon.json ]; then
  cat > /etc/docker/daemon.json <<'EOF'
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }
EOF
  systemctl restart docker
fi

# Disk guard (host side): daily prune of old images / build cache and apt cache,
# plus an hourly emergency prune if the disk passes 50%.
cat > /etc/cron.daily/awic-prune <<'EOF'
#!/bin/sh
docker image prune -af --filter "until=72h" >/dev/null 2>&1
docker builder prune -af --filter "until=72h" >/dev/null 2>&1
apt-get clean
journalctl --vacuum-size=200M >/dev/null 2>&1
EOF
chmod +x /etc/cron.daily/awic-prune

cat > /etc/cron.hourly/awic-disk-guard <<'EOF'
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
chmod +x /etc/cron.hourly/awic-disk-guard
