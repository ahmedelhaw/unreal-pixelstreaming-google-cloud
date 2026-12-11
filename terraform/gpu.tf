# ---------------------------------------------------------------------------
# Heterogeneous Multi-Region GPU VM Pools — GCE G4 (RTX PRO 6000 / vGPU) & G2 (L4)
#
# Every boot: scripts/windows-bootstrap.ps1 runs as LocalSystem:
#   1. Verifies/installs the NVIDIA vWS/GRID or vGPU driver (pinned official script)
#   2. Installs Visual C++ 2015-2022 + DirectX End-User runtimes
#   3. Starts the private-VPC Streamer Bridge (:8890 <-> local Unreal :8888)
#      authenticated with the shared Secret Manager token
#   4. Syncs/downloads the pool's default Unreal build from var.unreal_builds_bucket
#      and keeps it running with `-PixelStreamingID=<game_id>--<node_key>`
# ---------------------------------------------------------------------------

locals {
  gpu_machine_specs = {
    # G4 Fractional vGPU — built-in RTX PRO 6000 vGPU + built-in vWS license (do NOT attach guest_accelerator)
    "g4-standard-6"  = { count = 1, attach_accelerator = false, family = "g4", accel_std = "built-in-vgpu-vws", accel_vws = "built-in-vgpu-vws", default_disk_type = "hyperdisk-balanced", gpu_label = "RTX PRO 6000 (1/8 vGPU)" }
    "g4-standard-12" = { count = 1, attach_accelerator = false, family = "g4", accel_std = "built-in-vgpu-vws", accel_vws = "built-in-vgpu-vws", default_disk_type = "hyperdisk-balanced", gpu_label = "RTX PRO 6000 (1/4 vGPU)" }

    # G4 Full-Card — NVIDIA RTX PRO 6000 Blackwell (96 GB VRAM/GPU); requires hyperdisk-balanced + gVNIC
    "g4-standard-48"  = { count = 1, attach_accelerator = true, family = "g4", accel_std = "nvidia-rtx-pro-6000", accel_vws = "nvidia-rtx-pro-6000-vws", default_disk_type = "hyperdisk-balanced", gpu_label = "RTX PRO 6000" }
    "g4-standard-96"  = { count = 2, attach_accelerator = true, family = "g4", accel_std = "nvidia-rtx-pro-6000", accel_vws = "nvidia-rtx-pro-6000-vws", default_disk_type = "hyperdisk-balanced", gpu_label = "2x RTX PRO 6000" }
    "g4-standard-192" = { count = 4, attach_accelerator = true, family = "g4", accel_std = "nvidia-rtx-pro-6000", accel_vws = "nvidia-rtx-pro-6000-vws", default_disk_type = "hyperdisk-balanced", gpu_label = "4x RTX PRO 6000" }
    "g4-standard-384" = { count = 8, attach_accelerator = true, family = "g4", accel_std = "nvidia-rtx-pro-6000", accel_vws = "nvidia-rtx-pro-6000-vws", default_disk_type = "hyperdisk-balanced", gpu_label = "8x RTX PRO 6000" }

    # G2 — NVIDIA L4 Ada Lovelace (24 GB VRAM/GPU); supports pd-ssd / pd-balanced + gVNIC
    "g2-standard-4"  = { count = 1, attach_accelerator = true, family = "g2", accel_std = "nvidia-l4", accel_vws = "nvidia-l4-vws", default_disk_type = "pd-ssd", gpu_label = "NVIDIA L4" }
    "g2-standard-8"  = { count = 1, attach_accelerator = true, family = "g2", accel_std = "nvidia-l4", accel_vws = "nvidia-l4-vws", default_disk_type = "pd-ssd", gpu_label = "NVIDIA L4" }
    "g2-standard-12" = { count = 1, attach_accelerator = true, family = "g2", accel_std = "nvidia-l4", accel_vws = "nvidia-l4-vws", default_disk_type = "pd-ssd", gpu_label = "NVIDIA L4" }
    "g2-standard-16" = { count = 1, attach_accelerator = true, family = "g2", accel_std = "nvidia-l4", accel_vws = "nvidia-l4-vws", default_disk_type = "pd-ssd", gpu_label = "NVIDIA L4" }
    "g2-standard-24" = { count = 2, attach_accelerator = true, family = "g2", accel_std = "nvidia-l4", accel_vws = "nvidia-l4-vws", default_disk_type = "pd-ssd", gpu_label = "2x NVIDIA L4" }
    "g2-standard-32" = { count = 1, attach_accelerator = true, family = "g2", accel_std = "nvidia-l4", accel_vws = "nvidia-l4-vws", default_disk_type = "pd-ssd", gpu_label = "NVIDIA L4" }
    "g2-standard-48" = { count = 4, attach_accelerator = true, family = "g2", accel_std = "nvidia-l4", accel_vws = "nvidia-l4-vws", default_disk_type = "pd-ssd", gpu_label = "4x NVIDIA L4" }
    "g2-standard-96" = { count = 8, attach_accelerator = true, family = "g2", accel_std = "nvidia-l4", accel_vws = "nvidia-l4-vws", default_disk_type = "pd-ssd", gpu_label = "8x NVIDIA L4" }
  }

  default_games = [for g in var.games : g if g.default]
  default_game  = length(local.default_games) > 0 ? local.default_games[0] : var.games[0]
  games_by_id   = { for g in var.games : g.id => g }

  # Fall back to a single "g4" pool if var.gpu_pools is empty (backwards compatible).
  effective_gpu_pools = length(var.gpu_pools) > 0 ? var.gpu_pools : {
    g4 = {
      display_name   = "G4 · RTX PRO 6000"
      machine_type   = var.gpu_machine_type
      zone           = var.zone
      count          = 1
      vws            = var.gpu_vws
      boot_disk_gb   = var.windows_boot_disk_gb
      boot_disk_type = "hyperdisk-balanced"
      desired_status = var.gpu_vm_desired_status
      default_game   = local.default_game.id
    }
  }
}

locals {
  resolved_pool_machine_types = {
    for pool_name, pool in local.effective_gpu_pools : pool_name => pool.machine_type
  }

  # Flatten pools into per-VM node descriptors (key = "<pool>-<index>", e.g. "g4-1", "g2-1", "g4-euw4-ai1a-1").
  gpu_nodes_list = flatten([
    for pool_name in sort(keys(local.effective_gpu_pools)) : [
      for idx in range(1, local.effective_gpu_pools[pool_name].count + 1) : {
        key                = "${pool_name}-${idx}"
        pool               = pool_name
        index              = idx
        is_primary         = (pool_name == "g4" && idx == 1)
        display_name       = local.effective_gpu_pools[pool_name].display_name != "" ? local.effective_gpu_pools[pool_name].display_name : "${upper(pool_name)} · ${local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].gpu_label}"
        machine_type       = local.resolved_pool_machine_types[pool_name]
        zone               = local.effective_gpu_pools[pool_name].zone != "" ? local.effective_gpu_pools[pool_name].zone : var.zone
        region             = join("-", slice(split("-", local.effective_gpu_pools[pool_name].zone != "" ? local.effective_gpu_pools[pool_name].zone : var.zone), 0, 2))
        vws                = local.effective_gpu_pools[pool_name].vws
        attach_accelerator = local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].attach_accelerator
        gpu_count          = local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].count
        gpu_label          = local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].gpu_label
        accel_type         = local.effective_gpu_pools[pool_name].vws ? local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].accel_vws : local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].accel_std
        boot_disk_gb       = local.effective_gpu_pools[pool_name].boot_disk_gb
        boot_disk_type     = local.effective_gpu_pools[pool_name].boot_disk_type != "" ? local.effective_gpu_pools[pool_name].boot_disk_type : local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].default_disk_type
        desired_status     = local.effective_gpu_pools[pool_name].desired_status
        default_game = (
          local.effective_gpu_pools[pool_name].default_game != "" && contains(keys(local.games_by_id), local.effective_gpu_pools[pool_name].default_game)
          ? local.games_by_id[local.effective_gpu_pools[pool_name].default_game]
          : (
            length([for g in var.games : g if g.preferred_pool == pool_name]) > 0
            ? [for g in var.games : g if g.preferred_pool == pool_name][0]
            : local.default_game
          )
        )
      }
    ]
  ])

  gpu_nodes = { for n in local.gpu_nodes_list : n.key => n }

  gpu_node_names = {
    for k, n in local.gpu_nodes : k => {
      vm          = n.is_primary ? "${var.name_prefix}-gpu" : "${var.name_prefix}-gpu-${k}"
      public_ip   = n.is_primary ? "${var.name_prefix}-gpu-public-ip" : "${var.name_prefix}-gpu-${k}-public-ip"
      internal_ip = n.is_primary ? "${var.name_prefix}-gpu-internal-ip" : "${var.name_prefix}-gpu-${k}-internal-ip"
    }
  }

  primary_gpu_node_key = contains(keys(local.gpu_nodes), "g4-1") ? "g4-1" : (length(local.gpu_nodes_list) > 0 ? local.gpu_nodes_list[0].key : null)

  # When lazy_create_gpu_vms = true, Terraform does not pre-create VMs or static IPs.
  precreated_gpu_nodes = var.lazy_create_gpu_vms ? {} : local.gpu_nodes
}

resource "google_compute_address" "gpu_pool_public" {
  for_each = var.gpu_no_external_ip ? {} : local.precreated_gpu_nodes

  name   = local.gpu_node_names[each.key].public_ip
  region = each.value.region

  depends_on = [google_project_service.apis]
}

# Static internal IP per GPU node in its own regional subnet (only when pre-created).
resource "google_compute_address" "gpu_pool_internal" {
  for_each = local.precreated_gpu_nodes

  name         = local.gpu_node_names[each.key].internal_ip
  region       = each.value.region
  address_type = "INTERNAL"
  subnetwork   = local.subnets_by_region[each.value.region]
}

resource "google_service_account" "gpu" {
  account_id   = "${var.name_prefix}-gpu"
  display_name = "Pixel Streaming GPU VMs"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "gpu_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.gpu.email}"
}

resource "google_secret_manager_secret_iam_member" "gpu_bridge_token" {
  secret_id = google_secret_manager_secret.streamer_bridge_token.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gpu.email}"
}

# Managed Windows RDP Administrator password (stored in Secret Manager, fetched on boot)
resource "random_password" "windows_admin" {
  length           = 20
  min_upper        = 2
  min_lower        = 2
  min_numeric      = 2
  min_special      = 2
  override_special = "!@#%^&*_-+="
}

resource "google_secret_manager_secret" "windows_admin_password" {
  secret_id = "${var.name_prefix}-gpu-rdp-password"
  labels    = var.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "windows_admin_password" {
  secret      = google_secret_manager_secret.windows_admin_password.id
  secret_data = random_password.windows_admin.result
}

resource "google_secret_manager_secret_iam_member" "gpu_rdp_password" {
  secret_id = google_secret_manager_secret.windows_admin_password.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.gpu.email}"
}

# Conditionally grant the GPU VM Service Account read access to the GCS builds bucket.
resource "google_storage_bucket_iam_member" "gpu_bucket_viewer" {
  count = var.manage_builds_bucket_iam ? 1 : 0

  bucket = var.unreal_builds_bucket
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.gpu.email}"
}

# Upload VM bootstrap scripts to the single GCS bucket so the Cloud Run gateway can inject
# them when lazy-creating GPU VMs on first use.
resource "google_storage_bucket_object" "vm_bootstrap_scripts" {
  for_each = toset(["windows-bootstrap.ps1", "launch-game.ps1", "streamer-bridge.ps1"])

  name   = "vm-bootstrap/${each.value}"
  bucket = var.unreal_builds_bucket
  source = "${path.module}/scripts/${each.value}"

  depends_on = [google_project_service.apis]
}

resource "google_compute_instance" "gpu_pool" {
  for_each = local.precreated_gpu_nodes

  name         = local.gpu_node_names[each.key].vm
  zone         = each.value.zone
  machine_type = each.value.machine_type
  tags         = [local.tag_gpu]
  labels       = merge(var.labels, { ps_pool = each.value.pool })

  desired_status            = each.value.desired_status
  allow_stopping_for_update = true

  boot_disk {
    initialize_params {
      image = var.windows_image
      size  = each.value.boot_disk_gb
      type  = each.value.boot_disk_type
    }
  }

  # Fractional G4 vGPU machine types (g4-standard-6/12/24) include the GPU + vWS built-in.
  dynamic "guest_accelerator" {
    for_each = each.value.attach_accelerator ? [1] : []
    content {
      type  = each.value.accel_type
      count = each.value.gpu_count
    }
  }

  scheduling {
    on_host_maintenance = "TERMINATE" # required for GPU instances
    automatic_restart   = true
  }

  shielded_instance_config {
    enable_secure_boot          = var.gpu_enable_secure_boot
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  network_interface {
    subnetwork = local.subnets_by_region[each.value.region]
    network_ip = google_compute_address.gpu_pool_internal[each.key].address
    nic_type   = "GVNIC" # required by G4 and supported by G2

    dynamic "access_config" {
      for_each = var.gpu_no_external_ip ? [] : [1]
      content {
        nat_ip = google_compute_address.gpu_pool_public[each.key].address
      }
    }
  }

  metadata = {
    windows-startup-script-ps1 = file("${path.module}/scripts/windows-bootstrap.ps1")
    enable-guest-attributes    = "TRUE"

    # Helper scripts delivered cleanly as base64 (decoded on boot by windows-bootstrap.ps1)
    ps-launch-game-b64     = filebase64("${path.module}/scripts/launch-game.ps1")
    ps-streamer-bridge-b64 = filebase64("${path.module}/scripts/streamer-bridge.ps1")

    # Pool / node identity (gives each VM a unique Wilbur StreamerId: <gameId>--<nodeKey>)
    ps-node-key            = each.key
    ps-pool-name           = each.value.pool
    ps-default-streamer-id = "${each.value.default_game.id}--${each.key}"

    # Configuration read by windows-bootstrap.ps1
    ps-gpu-driver-installer-url       = var.gpu_driver_installer_url
    ps-admin-username                 = var.windows_admin_username
    ps-admin-password-secret-resource = "projects/${var.project_id}/secrets/${google_secret_manager_secret.windows_admin_password.secret_id}/versions/latest"
    ps-bridge-secret-resource         = "projects/${var.project_id}/secrets/${google_secret_manager_secret.streamer_bridge_token.secret_id}/versions/latest"
    ps-vpc-cidr                       = join(",", local.all_subnet_cidrs)
    ps-builds-bucket                  = var.unreal_builds_bucket
    ps-default-game-id                = each.value.default_game.id
    ps-unreal-gcs-uri                 = "gs://${var.unreal_builds_bucket}/${trimprefix(each.value.default_game.gcs_object, "/")}"
    ps-unreal-resolution              = each.value.default_game.resolution
    ps-unreal-codec                   = each.value.default_game.codec
    ps-unreal-extra-args              = each.value.default_game.extra_args
  }

  service_account {
    email  = google_service_account.gpu.email
    scopes = ["cloud-platform"]
  }

  lifecycle {
    precondition {
      condition     = contains(keys(local.subnets_by_region), each.value.region)
      error_message = "GPU node '${each.key}' resides in region '${each.value.region}', which has no subnet configured. Add '${each.value.region}' to var.extra_subnets."
    }
  }

  depends_on = [
    google_project_iam_member.gpu_log_writer,
    google_secret_manager_secret_iam_member.gpu_bridge_token,
    google_secret_manager_secret_version.streamer_bridge_token,
    google_secret_manager_secret_iam_member.gpu_rdp_password,
    google_secret_manager_secret_version.windows_admin_password,
    google_storage_bucket_iam_member.gpu_bucket_viewer,
  ]
}
