# ---------------------------------------------------------------------------
# Project APIs
# ---------------------------------------------------------------------------

resource "google_project_service" "apis" {
  for_each = toset([
    "compute.googleapis.com",
    "iam.googleapis.com",
    "iap.googleapis.com",
    "run.googleapis.com",
    "artifactregistry.googleapis.com",
    "cloudbuild.googleapis.com",
    "secretmanager.googleapis.com",
    "logging.googleapis.com",
  ])

  service            = each.value
  disable_on_destroy = false
}

# ---------------------------------------------------------------------------
# Dedicated VPC + Subnet (shared by GPU VM, TURN VM, and Cloud Run Direct VPC)
# ---------------------------------------------------------------------------

resource "google_compute_network" "vpc" {
  name                    = "${var.name_prefix}-vpc"
  auto_create_subnetworks = false

  depends_on = [google_project_service.apis]
}

resource "google_compute_subnetwork" "subnet" {
  name                     = "${var.name_prefix}-${var.region}"
  region                   = var.region
  network                  = google_compute_network.vpc.id
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true
}

resource "google_compute_subnetwork" "extra" {
  for_each = var.extra_subnets

  name                     = "${var.name_prefix}-${each.key}"
  region                   = each.key
  network                  = google_compute_network.vpc.id
  ip_cidr_range            = each.value
  private_ip_google_access = true
}

locals {
  tag_wilbur = "${var.name_prefix}-wilbur"
  tag_turn   = "${var.name_prefix}-turn"
  tag_gpu    = "${var.name_prefix}-gpu"

  # Google IAP TCP-forwarding range for SSH/RDP without public admin ports.
  iap_range = "35.235.240.0/20"

  subnets_by_region = merge(
    { (var.region) = google_compute_subnetwork.subnet.id },
    { for r, s in google_compute_subnetwork.extra : r => s.id },
  )

  all_subnet_cidrs = distinct(concat([var.subnet_cidr], values(var.extra_subnets)))

  effective_webrtc_source_ranges = var.allow_public_access ? ["0.0.0.0/0"] : var.webrtc_source_ranges
  # Lazy-created GPU VMs use ephemeral public IPs (unknown at terraform apply time) and must reach
  # Coturn's public IP for STUN (srflx discovery) and TURN relay (protected by ephemeral HMAC auth).
  # When webrtc_source_ranges is empty ([]) or GPU VMs have no external IP, viewers relay through Coturn.
  effective_turn_source_ranges = (var.allow_public_access || var.lazy_create_gpu_vms || var.gpu_no_external_ip || length(var.webrtc_source_ranges) == 0) ? ["0.0.0.0/0"] : var.webrtc_source_ranges
}

# ---------------------------------------------------------------------------
# Firewall Rules (strictly scoped by VM role)
# ---------------------------------------------------------------------------

# Internal VPC traffic across all regional subnets (Cloud Run Direct VPC Egress -> GPU VM bridge :8890, ICMP).
resource "google_compute_firewall" "internal" {
  name      = "${var.name_prefix}-allow-internal"
  network   = google_compute_network.vpc.name
  direction = "INGRESS"

  allow {
    protocol = "tcp"
  }
  allow {
    protocol = "udp"
  }
  allow {
    protocol = "icmp"
  }

  source_ranges = local.all_subnet_cidrs
}

# Admin RDP to GPU VM through IAP (always on).
resource "google_compute_firewall" "iap_rdp_gpu" {
  name      = "${var.name_prefix}-allow-iap-rdp-gpu"
  network   = google_compute_network.vpc.name
  direction = "INGRESS"

  allow {
    protocol = "tcp"
    ports    = ["3389"]
  }

  source_ranges = [local.iap_range]
  target_tags   = [local.tag_gpu]
}

# Admin SSH to Coturn VM through IAP.
resource "google_compute_firewall" "iap_ssh_turn" {
  count = var.enable_turn ? 1 : 0

  name      = "${var.name_prefix}-allow-iap-ssh-turn"
  network   = google_compute_network.vpc.name
  direction = "INGRESS"

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = [local.iap_range]
  target_tags   = [local.tag_turn]
}

# Optional direct RDP to GPU VM from admin_cidrs (only when GPU VMs have external IPs).
resource "google_compute_firewall" "direct_admin_gpu" {
  count = !var.gpu_no_external_ip && length(var.admin_cidrs) > 0 ? 1 : 0

  name      = "${var.name_prefix}-allow-direct-rdp-gpu"
  network   = google_compute_network.vpc.name
  direction = "INGRESS"

  allow {
    protocol = "tcp"
    ports    = ["3389"]
  }

  source_ranges = var.admin_cidrs
  target_tags   = [local.tag_gpu]
}

# Optional direct SSH to TURN VM from admin_cidrs.
resource "google_compute_firewall" "direct_admin_turn" {
  count = var.enable_turn && length(var.admin_cidrs) > 0 ? 1 : 0

  name      = "${var.name_prefix}-allow-direct-ssh-turn"
  network   = google_compute_network.vpc.name
  direction = "INGRESS"

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = var.admin_cidrs
  target_tags   = [local.tag_turn]
}

# STUN/TURN control port on Coturn VM (viewer CIDRs + all GPU pool VM public IPs for STUN/TURN).
resource "google_compute_firewall" "turn" {
  count = var.enable_turn ? 1 : 0

  name      = "${var.name_prefix}-allow-turn"
  network   = google_compute_network.vpc.name
  direction = "INGRESS"

  allow {
    protocol = "udp"
    ports    = ["3478"]
  }
  allow {
    protocol = "tcp"
    ports    = ["3478"]
  }

  source_ranges = distinct(concat(
    local.effective_turn_source_ranges,
    local.all_subnet_cidrs,
    [for ip in google_compute_address.gpu_pool_public : "${ip.address}/32"],
  ))
  target_tags = [local.tag_turn]
}

# Relayed WebRTC media ports on Coturn VM (viewer CIDRs + all GPU pool VM public IPs).
resource "google_compute_firewall" "turn_relay" {
  count = var.enable_turn ? 1 : 0

  name      = "${var.name_prefix}-allow-turn-relay"
  network   = google_compute_network.vpc.name
  direction = "INGRESS"

  allow {
    protocol = "udp"
    ports    = ["${var.turn_relay_min_port}-${var.turn_relay_max_port}"]
  }

  source_ranges = distinct(concat(
    local.effective_turn_source_ranges,
    local.all_subnet_cidrs,
    [for ip in google_compute_address.gpu_pool_public : "${ip.address}/32"],
  ))
  target_tags = [local.tag_turn]
}

# Direct WebRTC media (UDP) between viewer browsers / Coturn relay and Unreal app on the GPU VM
# (skipped when gpu_no_external_ip = true because Coturn relays strictly over internal VPC traffic).
resource "google_compute_firewall" "webrtc_gpu" {
  count = var.gpu_no_external_ip ? 0 : 1

  name      = "${var.name_prefix}-allow-webrtc-gpu"
  network   = google_compute_network.vpc.name
  direction = "INGRESS"

  allow {
    protocol = "udp"
    ports    = ["1024-65535"]
  }

  source_ranges = distinct(concat(
    local.effective_webrtc_source_ranges,
    var.enable_turn ? ["${google_compute_address.turn_public[0].address}/32"] : [],
  ))
  target_tags = [local.tag_gpu]

  lifecycle {
    precondition {
      condition     = length(local.effective_webrtc_source_ranges) > 0 || var.enable_turn
      error_message = "Specify at least one CIDR in webrtc_source_ranges or set enable_turn = true so GPU VMs have a valid WebRTC media path."
    }
  }
}
