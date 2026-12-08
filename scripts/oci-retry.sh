#!/usr/bin/env bash
# Oracle often answers "Out of host capacity" for Always Free A1 VMs (for vm_shape = A1). This retries
# `terraform apply` until the VM is created, alternating 2 OCPU/12 GB and 1 OCPU/6 GB.
# The size that worked is written to terraform.tfvars, so later applies keep it.
#   scripts/oci-retry.sh                 every 3 min, up to 8 h
#   INTERVAL=300 MAX_HOURS=24 scripts/oci-retry.sh
set -uo pipefail
cd "$(dirname "$0")/../infra/oci"
TF="${TERRAFORM:-terraform}"
INTERVAL="${INTERVAL:-180}"
END=$(( $(date +%s) + ${MAX_HOURS:-8} * 3600 ))
SIZES=("2 12" "1 6")
n=0
while [ "$(date +%s)" -lt "$END" ]; do
  read -r CPU MEM <<<"${SIZES[$(( n % 2 ))]}"
  n=$(( n + 1 ))
  OUT=$("$TF" apply -input=false -no-color -auto-approve -var "ocpus=$CPU" -var "memory_gb=$MEM" 2>&1)
  if grep -q 'Apply complete' <<<"$OUT" && [ -n "$("$TF" output -raw public_ip 2>/dev/null)" ]; then
    sed -i '/^ocpus *=/d; /^memory_gb *=/d' terraform.tfvars
    printf 'ocpus     = %s\nmemory_gb = %s\n' "$CPU" "$MEM" >> terraform.tfvars
    echo "$(date '+%F %T') attempt $n: VM created with $CPU OCPU / $MEM GB, IP $("$TF" output -raw public_ip)"
    exit 0
  fi
  # only a capacity shortage (or throttling) is worth retrying; quota/auth/config errors are not
  REASON=$(grep -m1 -oE 'Out of host capacity|TooManyRequests' <<<"$OUT")
  echo "$(date '+%F %T') attempt $n ($CPU/$MEM): ${REASON:-error}"
  if [ -z "$REASON" ]; then
    echo "$OUT" | grep -A3 -m1 'Error:' >&2
    exit 1
  fi
  sleep "$INTERVAL"
done
echo "gave up after ${MAX_HOURS:-8} h" >&2
exit 1
