# One Always Free VM (Ubuntu 24.04) in a small public subnet: either an Ampere A1
# (arm64, up to 2 OCPU / 12 GB; scarce on Free Tier accounts) or an AMD E2.1.Micro
# (x86_64, 1/8 OCPU / 1 GB; usually available). Pick with vm_shape.
# Inbound: SSH from your IP only. The dashboard is reached through an SSH tunnel.
# Everything here is in Oracle's Always Free set (VCN, internet gateway, public IP on
# the VM, the VM itself, boot volume within 200 GB).

locals {
  compartment = var.compartment_ocid != "" ? var.compartment_ocid : var.tenancy_ocid
  is_a1       = var.vm_shape == "VM.Standard.A1.Flex"
}

data "oci_identity_availability_domains" "ads" {
  compartment_id = var.tenancy_ocid
}

# Newest Canonical Ubuntu 24.04 build for the shape (aarch64 for A1, x86_64 for micro).
# Only read at create time: lifecycle.ignore_changes below stops a new image from ever
# replacing the VM.
data "oci_core_images" "ubuntu" {
  compartment_id           = local.compartment
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = var.vm_shape
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
  filter {
    name   = "display_name"
    values = [local.is_a1 ? ".*aarch64.*" : "^Canonical-Ubuntu-24\\.04-\\d{4}\\..*"]
    regex  = true
  }
}

resource "oci_core_vcn" "awic" {
  compartment_id = local.compartment
  cidr_blocks    = ["10.0.0.0/16"]
  display_name   = "awic-vcn"
  dns_label      = "awic"
}

resource "oci_core_internet_gateway" "awic" {
  compartment_id = local.compartment
  vcn_id         = oci_core_vcn.awic.id
  display_name   = "awic-igw"
  enabled        = true
}

resource "oci_core_route_table" "awic" {
  compartment_id = local.compartment
  vcn_id         = oci_core_vcn.awic.id
  display_name   = "awic-rt"
  route_rules {
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
    network_entity_id = oci_core_internet_gateway.awic.id
  }
}

resource "oci_core_security_list" "awic" {
  compartment_id = local.compartment
  vcn_id         = oci_core_vcn.awic.id
  display_name   = "awic-sl"

  egress_security_rules {
    destination = "0.0.0.0/0"
    protocol    = "all"
  }

  ingress_security_rules {
    description = var.ssh_allow_anywhere ? "SSH from anywhere (key-only login)" : "SSH from the owner only"
    protocol    = "6" # TCP
    source      = var.ssh_allow_anywhere ? "0.0.0.0/0" : var.ssh_source_cidr
    tcp_options {
      min = 22
      max = 22
    }
  }

  # mobile networks often block outgoing port 22: sshd also listens on 443 (only with ssh_allow_anywhere)
  dynamic "ingress_security_rules" {
    for_each = var.ssh_allow_anywhere ? [443] : []
    content {
      description = "SSH on 443 for networks that block 22 (key-only login)"
      protocol    = "6" # TCP
      source      = "0.0.0.0/0"
      tcp_options {
        min = ingress_security_rules.value
        max = ingress_security_rules.value
      }
    }
  }

  ingress_security_rules {
    description = "Path MTU discovery"
    protocol    = "1" # ICMP
    source      = "0.0.0.0/0"
    icmp_options {
      type = 3
      code = 4
    }
  }
}

resource "oci_core_subnet" "awic" {
  compartment_id             = local.compartment
  vcn_id                     = oci_core_vcn.awic.id
  cidr_block                 = "10.0.1.0/24"
  display_name               = "awic-subnet"
  dns_label                  = "bot"
  route_table_id             = oci_core_route_table.awic.id
  security_list_ids          = [oci_core_security_list.awic.id]
  prohibit_public_ip_on_vnic = false
}

resource "oci_core_instance" "awic" {
  compartment_id      = local.compartment
  availability_domain = data.oci_identity_availability_domains.ads.availability_domains[var.availability_domain_index].name
  display_name        = "awic"
  shape               = var.vm_shape

  # A1 is a flexible shape (size chosen here); E2.1.Micro has a fixed size.
  dynamic "shape_config" {
    for_each = local.is_a1 ? [1] : []
    content {
      ocpus         = var.ocpus
      memory_in_gbs = var.memory_gb
    }
  }

  source_details {
    source_type             = "image"
    source_id               = data.oci_core_images.ubuntu.images[0].id
    boot_volume_size_in_gbs = var.boot_volume_gb
  }

  create_vnic_details {
    subnet_id        = oci_core_subnet.awic.id
    assign_public_ip = true # an ephemeral public IP on an Always Free VM is free
    hostname_label   = "awic"
  }

  metadata = {
    ssh_authorized_keys = trimspace(file(pathexpand(var.ssh_public_key_path)))
    user_data           = base64encode(file("${path.module}/cloud-init.sh"))
  }

  # Deleting the VM also deletes its boot volume, so nothing is left behind to bill.
  preserve_boot_volume = false

  lifecycle {
    # A newer Ubuntu image or an edited cloud-init must never replace (wipe) the running VM.
    ignore_changes = [source_details[0].source_id, metadata]
  }
}
