output "public_ip" {
  value = oci_core_instance.awic.public_ip
}

output "ssh" {
  value = "ssh ubuntu@${oci_core_instance.awic.public_ip}"
}

output "dashboard_tunnel" {
  value = "ssh -N -L 3000:localhost:3000 ubuntu@${oci_core_instance.awic.public_ip}   # then open http://localhost:3000"
}

output "backup_url" {
  description = "Pre-authenticated read/write/list URL of the backup bucket (secret)."
  value       = "https://objectstorage.${var.region}.oraclecloud.com${oci_objectstorage_preauthrequest.backups.access_uri}"
  sensitive   = true
}

output "quota_policy" {
  value = var.enable_quotas ? "awic-always-free-only: ${length(local.quota_statements)} statements" : "quotas disabled"
}
