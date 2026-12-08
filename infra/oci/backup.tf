# Nightly backups of the bot's state (WhatsApp login + database: keys, prompts, per-chat
# settings, history) to an Object Storage bucket, so a reclaimed or deleted VM can be
# rebuilt without re-scanning the QR. Always Free: 20 GB of Object Storage; backups use
# 7 rotating objects (one per weekday) of a few MB to a few hundred MB each, and the
# quota in guardrails.tf caps the tenancy at 15 GB regardless.

data "oci_objectstorage_namespace" "ns" {
  compartment_id = var.tenancy_ocid
}

resource "oci_objectstorage_bucket" "backups" {
  compartment_id = local.compartment
  namespace      = data.oci_objectstorage_namespace.ns.namespace
  name           = "awic-backups"
  access_type    = "NoPublicAccess"
  storage_tier   = "Standard"
  versioning     = "Disabled" # versions would keep every overwritten backup and grow without bound
}

# A pre-authenticated URL that can upload, download and list objects in this bucket only.
# It is a secret: it goes to the VM (root-only file) and to your laptop's restore script.
resource "oci_objectstorage_preauthrequest" "backups" {
  namespace             = data.oci_objectstorage_namespace.ns.namespace
  bucket                = oci_objectstorage_bucket.backups.name
  name                  = "awic-backup-rw"
  access_type           = "AnyObjectReadWrite"
  bucket_listing_action = "ListObjects"
  time_expires          = var.backup_url_expires

  # The provider does not read bucket_listing_action back from OCI, so without this every
  # apply would replace the URL and silently break the copy on the VM.
  lifecycle {
    ignore_changes = [bucket_listing_action]
  }
}
