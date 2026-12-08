# Cost guardrails for a Pay As You Go account.
#
# 1. QUOTAS are hard limits: OCI refuses to create anything above them, whether from
#    Terraform, the CLI or the Console. They allow exactly the Always Free compute and
#    storage this project uses, and zero for the rest of those families. In one policy
#    the order matters: a later "set" re-allows what an earlier "zero" removed.
#    Compute and block-storage quotas count per availability domain; India regions
#    (Mumbai, Hyderabad) have a single AD, so these are also the regional totals there.
#
# 2. The BUDGET only alerts (OCI budgets cannot stop spending). With amount 1 the first
#    rule fires as soon as actual spend reaches 1% of it (0.01 in your billing currency).
#    Budgets are evaluated about once a day.

locals {
  # Fixed at the largest size this project allows (variables.tf: ocpus <= 2, memory_gb <= 12),
  # not at the VM's current size: a quota that follows the VM races the launch whenever the
  # size changes (the quota update lands after the launch and the launch gets QuotaExceeded).
  quota_ocpus     = 2
  quota_memory_gb = 12

  quota_statements = [
    # compute: only Ampere A1, at most 2 OCPU / 12 GB (Always Free allows up to 4 / 24)
    "zero compute-core quotas in tenancy",
    # A1 is checked both per availability domain (*-count) and per region (*-regional-count);
    # the "zero" lines clear both, so both must be set again or every launch is refused.
    "set compute-core quota standard-a1-core-count to ${local.quota_ocpus} in tenancy",
    "set compute-core quota standard-a1-core-regional-count to ${local.quota_ocpus} in tenancy",
    # AMD E2.1.Micro: one VM (Always Free allows two; the bot needs one)
    "set compute-core quota standard-e2-micro-core-count to 1 in tenancy",
    "zero compute-memory quotas in tenancy",
    "set compute-memory quota standard-a1-memory-count to ${local.quota_memory_gb} in tenancy",
    "set compute-memory quota standard-a1-memory-regional-count to ${local.quota_memory_gb} in tenancy",
    # block storage: boot volume(s) within the free 200 GB; no volume backups at all
    # (backups beyond 5 are billed; this project backs up to Object Storage instead)
    "zero block-storage quotas in tenancy",
    "set block-storage quota total-storage-gb to 200 in tenancy",
    # object storage: well under the free 20 GB (backups use a few hundred MB at most)
    "set object-storage quota storage-bytes to 15000000000 in tenancy",
    # no reserved public IPs (the VM's ephemeral public IP is free and not affected)
    "zero vcn quota reserved-public-ip-count in tenancy",
  ]
}

resource "oci_limits_quota" "always_free_only" {
  count          = var.enable_quotas ? 1 : 0
  compartment_id = var.tenancy_ocid
  name           = "awic-always-free-only"
  description    = "AWIC: allow only Always Free compute/storage so a Pay As You Go account is never billed by accident."
  statements     = local.quota_statements
}

resource "oci_budget_budget" "awic" {
  compartment_id = var.tenancy_ocid
  amount         = var.budget_amount
  reset_period   = "MONTHLY"
  target_type    = "COMPARTMENT"
  targets        = [var.tenancy_ocid]
  display_name   = "awic-any-spend"
  description    = "Alerts on any actual or forecast spend (everything should be Always Free)."
}

resource "oci_budget_alert_rule" "any_actual_spend" {
  budget_id      = oci_budget_budget.awic.id
  type           = "ACTUAL"
  threshold_type = "PERCENTAGE"
  threshold      = 1
  recipients     = var.budget_alert_email
  display_name   = "awic-actual-spend"
  message        = "AWIC: Oracle Cloud shows real spend this month. Everything should be Always Free: check Billing → Cost analysis now."
}

resource "oci_budget_alert_rule" "forecast_spend" {
  budget_id      = oci_budget_budget.awic.id
  type           = "FORECAST"
  threshold_type = "PERCENTAGE"
  threshold      = 100
  recipients     = var.budget_alert_email
  display_name   = "awic-forecast-spend"
  message        = "AWIC: Oracle Cloud forecasts a charge this month. Check Billing → Cost analysis."
}
