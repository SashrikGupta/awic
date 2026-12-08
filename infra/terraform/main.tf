# Free-tier guardrails are fixed here on purpose (not variables):
# e2-micro, 30 GB pd-standard, Debian 12, one instance, no GPU, no service account.

data "google_project" "this" {}

resource "google_project_service" "compute" {
  service            = "compute.googleapis.com"
  disable_on_destroy = false
}

resource "google_project_service" "iap" {
  service            = "iap.googleapis.com" # for `gcloud compute ssh --tunnel-through-iap`
  disable_on_destroy = false
}

resource "google_compute_instance" "awic" {
  name         = "awic"
  machine_type = "e2-micro"
  zone         = var.zone
  tags         = ["awic"]
  labels       = { app = "awic" }

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 30
      type  = "pd-standard"
    }
  }

  network_interface {
    network = "default"
    access_config {} # ephemeral external IP, needed for outbound traffic
  }

  scheduling {
    preemptible       = false
    automatic_restart = true
  }

  shielded_instance_config {
    enable_secure_boot = true
  }

  metadata = {
    enable-oslogin = "TRUE"
  }

  metadata_startup_script   = file("${path.module}/startup.sh")
  allow_stopping_for_update = true
  depends_on                = [google_project_service.compute]
}

resource "google_compute_firewall" "ssh_iap" {
  name          = "awic-allow-ssh-iap"
  network       = "default"
  source_ranges = var.ssh_source_ranges
  target_tags   = ["awic"]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
  depends_on = [google_project_service.compute]
}

resource "google_compute_firewall" "web" {
  count         = var.public_web ? 1 : 0
  name          = "awic-allow-web"
  network       = "default"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["awic"]
  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
  depends_on = [google_project_service.compute]
}

resource "google_project_service" "budgets" {
  count              = var.billing_account_id == "" ? 0 : 1
  service            = "billingbudgets.googleapis.com"
  disable_on_destroy = false
}

resource "google_billing_budget" "awic" {
  count           = var.billing_account_id == "" ? 0 : 1
  billing_account = var.billing_account_id
  display_name    = "awic-free-tier-guard"

  budget_filter {
    projects               = ["projects/${data.google_project.this.number}"]
    credit_types_treatment = "INCLUDE_SPECIFIED_CREDITS"
    credit_types           = ["FREE_TIER"] # count the free-tier credit, not trial credit
  }

  amount {
    specified_amount {
      currency_code = "INR" # must match the billing account currency
      units         = tostring(var.budget_amount_inr)
    }
  }

  threshold_rules { threshold_percent = 0.5 }
  threshold_rules { threshold_percent = 1.0 }

  depends_on = [google_project_service.budgets]
}
