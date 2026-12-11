# ---------------------------------------------------------------------------
# Minimal Coturn STUN/TURN Relay VM (Container-Optimized OS)
#
# Because Cloud Run only handles TCP HTTP/WebSocket traffic, WebRTC UDP relay
# (STUN/TURN :3478 + UDP relay range) runs on a tiny dedicated COS VM.
# Uses ephemeral HMAC-SHA1 credentials (--use-auth-secret) fetched from Secret
# Manager at boot, matching Wilbur's --turn_secret_file in Cloud Run.
# ---------------------------------------------------------------------------

locals {
  turn_realm = "pixelstreaming"
}

resource "google_compute_address" "turn_public" {
  count = var.enable_turn ? 1 : 0

  name   = "${var.name_prefix}-turn-public-ip"
  region = var.region

  depends_on = [google_project_service.apis]
}

resource "google_service_account" "turn" {
  count = var.enable_turn ? 1 : 0

  account_id   = "${var.name_prefix}-turn"
  display_name = "Pixel Streaming Coturn Relay VM"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "turn_log_writer" {
  count = var.enable_turn ? 1 : 0

  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.turn[0].email}"
}

resource "google_secret_manager_secret_iam_member" "turn_secret_accessor" {
  count = var.enable_turn ? 1 : 0

  secret_id = google_secret_manager_secret.turn_secret.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.turn[0].email}"
}

resource "google_compute_instance" "turn" {
  count = var.enable_turn ? 1 : 0

  name         = "${var.name_prefix}-turn"
  zone         = var.zone
  machine_type = var.turn_machine_type
  tags         = [local.tag_turn]
  labels       = var.labels

  boot_disk {
    initialize_params {
      image = "cos-cloud/cos-stable"
      size  = 15
      type  = "pd-balanced"
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  network_interface {
    subnetwork = google_compute_subnetwork.subnet.id

    access_config {
      nat_ip = google_compute_address.turn_public[0].address
    }
  }

  metadata = {
    startup-script = templatefile("${path.module}/scripts/turn-startup.sh.tftpl", {
      coturn_image        = var.coturn_image
      turn_realm          = local.turn_realm
      turn_secret_ref     = "projects/${var.project_id}/secrets/${google_secret_manager_secret.turn_secret.secret_id}/versions/latest"
      relay_min_port      = var.turn_relay_min_port
      relay_max_port      = var.turn_relay_max_port
      allowed_peer_ranges = [for c in local.all_subnet_cidrs : "${cidrhost(c, 0)}-${cidrhost(c, -1)}"]
    })
    google-logging-enabled = "true"
    enable-oslogin         = "TRUE"
  }

  service_account {
    email  = google_service_account.turn[0].email
    scopes = ["cloud-platform"]
  }

  allow_stopping_for_update = true

  depends_on = [
    google_project_iam_member.turn_log_writer,
    google_secret_manager_secret_iam_member.turn_secret_accessor,
    google_secret_manager_secret_version.turn_secret,
  ]
}

# ---------------------------------------------------------------------------
# Optional Additional Regional Coturn STUN/TURN Relay VMs
# ---------------------------------------------------------------------------

resource "google_compute_address" "turn_extra_public" {
  for_each = var.enable_turn ? var.extra_turn_zones : {}

  name   = "${var.name_prefix}-turn-${each.key}-public-ip"
  region = each.key

  depends_on = [google_project_service.apis]
}

resource "google_compute_instance" "turn_extra" {
  for_each = var.enable_turn ? var.extra_turn_zones : {}

  name         = "${var.name_prefix}-turn-${each.key}"
  zone         = each.value
  machine_type = var.turn_machine_type
  tags         = [local.tag_turn]
  labels       = var.labels

  boot_disk {
    initialize_params {
      image = "cos-cloud/cos-stable"
      size  = 15
      type  = "pd-balanced"
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  network_interface {
    subnetwork = local.subnets_by_region[each.key]

    access_config {
      nat_ip = google_compute_address.turn_extra_public[each.key].address
    }
  }

  metadata = {
    startup-script = templatefile("${path.module}/scripts/turn-startup.sh.tftpl", {
      coturn_image        = var.coturn_image
      turn_realm          = local.turn_realm
      turn_secret_ref     = "projects/${var.project_id}/secrets/${google_secret_manager_secret.turn_secret.secret_id}/versions/latest"
      relay_min_port      = var.turn_relay_min_port
      relay_max_port      = var.turn_relay_max_port
      allowed_peer_ranges = [for c in local.all_subnet_cidrs : "${cidrhost(c, 0)}-${cidrhost(c, -1)}"]
    })
    google-logging-enabled = "true"
    enable-oslogin         = "TRUE"
  }

  service_account {
    email  = google_service_account.turn[0].email
    scopes = ["cloud-platform"]
  }

  allow_stopping_for_update = true

  depends_on = [
    google_project_iam_member.turn_log_writer,
    google_secret_manager_secret_iam_member.turn_secret_accessor,
    google_secret_manager_secret_version.turn_secret,
  ]
}

locals {
  turn_endpoints = var.enable_turn ? merge(
    {
      (var.region) = {
        region      = var.region
        zone        = var.zone
        vmName      = google_compute_instance.turn[0].name
        machineType = var.turn_machine_type
        publicIp    = google_compute_address.turn_public[0].address
        internalIp  = google_compute_instance.turn[0].network_interface[0].network_ip
        port        = 3478
        primary     = true
      }
    },
    {
      for r, z in var.extra_turn_zones : r => {
        region      = r
        zone        = z
        vmName      = google_compute_instance.turn_extra[r].name
        machineType = var.turn_machine_type
        publicIp    = google_compute_address.turn_extra_public[r].address
        internalIp  = google_compute_instance.turn_extra[r].network_interface[0].network_ip
        port        = 3478
        primary     = false
      }
    }
  ) : {}
}
