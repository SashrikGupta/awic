variable "project_id" {
  type        = string
  description = "GCP project for the VM (billing linked). NOT the Gemini AI Studio project."
}

variable "region" {
  type    = string
  default = "us-central1"
  validation {
    condition     = contains(["us-west1", "us-central1", "us-east1"], var.region)
    error_message = "e2-micro is only free in us-west1, us-central1 or us-east1."
  }
}

variable "zone" {
  type    = string
  default = "us-central1-a"
  validation {
    condition     = can(regex("^(us-west1|us-central1|us-east1)-[a-f]$", var.zone))
    error_message = "Zone must be inside a free-tier region (us-west1, us-central1 or us-east1)."
  }
}

variable "ssh_source_ranges" {
  type        = list(string)
  default     = ["35.235.240.0/20"] # Google IAP TCP forwarding range
  description = "Who may reach port 22. Keep the IAP range."
}

variable "public_web" {
  type        = bool
  default     = false
  description = "Open ports 80/443 for the optional Caddy + DuckDNS profile."
}

variable "billing_account_id" {
  type        = string
  default     = ""
  description = "Billing account ID (XXXXXX-XXXXXX-XXXXXX). Empty = no budget alert."
}

variable "budget_amount_inr" {
  type    = number
  default = 100
}
