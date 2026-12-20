# ---------- OCI API key (Console → profile icon → My profile → API keys → Add API key) ----------
variable "tenancy_ocid" {
  type = string
}
variable "user_ocid" {
  type = string
}
variable "fingerprint" {
  type = string
}
variable "private_key_path" {
  type        = string
  description = "Path to the API private key .pem downloaded when you added the API key."
}

variable "region" {
  type        = string
  description = "Your HOME region (chosen at sign-up; Always Free resources only exist there), e.g. ap-mumbai-1 or ap-hyderabad-1."
}

variable "compartment_ocid" {
  type        = string
  default     = ""
  description = "Where the VM, network and bucket go. Empty = the root compartment (the tenancy)."
}

# ---------- VM ----------
variable "vm_shape" {
  type        = string
  default     = "VM.Standard.A1.Flex"
  description = "VM.Standard.A1.Flex (arm64, 2 OCPU / 12 GB, often 'Out of host capacity' on Free Tier) or VM.Standard.E2.1.Micro (x86_64, 1/8 OCPU / 1 GB, usually available)."
  validation {
    condition     = contains(["VM.Standard.A1.Flex", "VM.Standard.E2.1.Micro"], var.vm_shape)
    error_message = "Only the two Always Free shapes: VM.Standard.A1.Flex or VM.Standard.E2.1.Micro."
  }
}

# Always Free: Ampere A1 up to 2 OCPU + 12 GB in total (ignored for E2.1.Micro)
variable "ocpus" {
  type    = number
  default = 2
  validation {
    condition     = var.ocpus >= 1 && var.ocpus <= 2
    error_message = "Always Free covers at most 2 A1 OCPUs in total."
  }
}
variable "memory_gb" {
  type    = number
  default = 12
  validation {
    condition     = var.memory_gb >= 6 && var.memory_gb <= 12
    error_message = "Always Free covers at most 12 GB of A1 memory in total."
  }
}
variable "boot_volume_gb" {
  type        = number
  default     = 50
  description = "Always Free block storage is 200 GB in total (boot + block volumes)."
  validation {
    condition     = var.boot_volume_gb >= 50 && var.boot_volume_gb <= 100
    error_message = "Use 50-100 GB: enough for the bot, well inside the free 200 GB."
  }
}
variable "availability_domain_index" {
  type        = number
  default     = 0
  description = "Try 1 or 2 if you get 'Out of host capacity' (regions with one AD only have 0)."
}

# ---------- access ----------
variable "ssh_public_key_path" {
  type    = string
  default = "~/.ssh/id_ed25519.pub"
}
variable "ssh_source_cidr" {
  type        = string
  description = "Only this address range may SSH in: your public IP as x.x.x.x/32 (curl -4 ifconfig.me). Re-apply if it changes."
  validation {
    condition     = can(cidrhost(var.ssh_source_cidr, 0)) && var.ssh_source_cidr != "0.0.0.0/0"
    error_message = "Give your own IP as x.x.x.x/32, not 0.0.0.0/0. To open SSH to every address on purpose, set ssh_allow_anywhere = true."
  }
}
variable "ssh_allow_anywhere" {
  type        = bool
  default     = false
  description = "Open SSH (port 22) to every address, e.g. for a phone on mobile data. Login stays key-only (password login is off on the VM). When true, ssh_source_cidr is ignored."
}

# ---------- cost guardrails ----------
variable "budget_alert_email" {
  type        = string
  description = "Gets an email when ANY actual spend shows up (and when a charge is forecast)."
}
variable "budget_amount" {
  type        = number
  default     = 1
  description = "Monthly budget in your billing currency. With 1, the alert fires at the first 1% (0.01)."
}
variable "enable_quotas" {
  type        = bool
  default     = true
  description = "Hard quotas that block creating anything outside the Always Free set (see guardrails.tf)."
}

# ---------- backups ----------
variable "backup_url_expires" {
  type        = string
  default     = "2030-12-31T00:00:00Z"
  description = "Expiry of the pre-authenticated backup URL (RFC 3339). Re-apply with a later date before then."
}
