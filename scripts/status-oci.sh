#!/usr/bin/env bash
# One-screen health check of the bot on the Oracle VM (read-only: changes nothing).
#   scripts/status-oci.sh            summary
#   scripts/status-oci.sh --logs     also the last 100 log lines
# The VM address comes from Terraform (infra/oci state), or from AWIC_VM_IP:
#   AWIC_VM_IP=<VM_IP> scripts/status-oci.sh
set -euo pipefail
cd "$(dirname "$0")/.."
TF="${TERRAFORM:-terraform}"
LOGS=0
[ "${1:-}" = "--logs" ] && LOGS=1

IP="${AWIC_VM_IP:-$("$TF" -chdir=infra/oci output -raw public_ip)}"
ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 "ubuntu@$IP" "LOGS=$LOGS bash -s" <<'REMOTE'
cd ~/awic 2>/dev/null || { echo "~/awic missing: the bot was never deployed here"; exit 1; }
h() { printf '\n== %s ==\n' "$1"; }

h "VM"
echo "$(hostname)  up $(uptime -p | sed 's/^up //')  load $(cut -d' ' -f1-3 /proc/loadavg)"
free -h | awk 'NR==1 || /Mem|Swap/'
df -h / | awk 'NR==2 {print "disk /: " $3 " used of " $2 " (" $5 ")"}'

h "Bot container"
sudo docker compose ps --format '{{.Name}}  {{.Status}}' 2>/dev/null || echo "docker compose not available"
if curl -fsS -m 5 http://localhost:3000/healthz >/dev/null 2>&1; then echo "healthz: OK"; else echo "healthz: FAILING"; fi
sudo docker stats --no-stream --format 'memory {{.MemUsage}}  cpu {{.CPUPerc}}' $(sudo docker compose ps -q bot 2>/dev/null) 2>/dev/null

h "Today (IST) in the database"
sudo docker compose exec -T bot node --input-type=module -e "
import Database from 'better-sqlite3'
const db = new Database('/app/data/awic.db', { readonly: true, fileMustExist: true })
const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())
const has = (t) => db.prepare(\"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?\").get(t)
if (has('ai_calls')) {
  const rows = db.prepare(\"SELECT kind, status, COUNT(*) n FROM ai_calls WHERE day=? GROUP BY kind, status ORDER BY kind\").all(day)
  if (!rows.length) console.log('no AI calls yet today')
  for (const r of rows) console.log(('  ' + r.kind).padEnd(14) + String(r.status).padEnd(10) + r.n)
}
if (has('settings')) {
  const down = db.prepare(\"SELECT value FROM settings WHERE key='_agent_down'\").get()
  console.log('agent (@server_room): ' + (down && down.value === '1' ? 'SPUN DOWN' : 'up'))
}
db.close()" </dev/null 2>&1 | grep -v '^$' || echo "(could not read the database)"

h "Last backup"
cat /var/lib/awic/last-backup.json 2>/dev/null || echo "none recorded yet"
echo

h "Timers"
systemctl list-timers 'awic-*' --no-pager 2>/dev/null | head -n 5

h "Recent warnings and errors (last 2 h)"
sudo docker compose logs --since 2h bot 2>/dev/null | grep -Ei '"level":(40|50|60)|error|warn' | tail -n 15 || true
[ "$(sudo docker compose logs --since 2h bot 2>/dev/null | grep -Eci '"level":(40|50|60)|error|warn')" = 0 ] && echo "none"

if [ "$LOGS" = 1 ]; then
  h "Last 100 log lines"
  sudo docker compose logs --tail 100 bot
fi
REMOTE
