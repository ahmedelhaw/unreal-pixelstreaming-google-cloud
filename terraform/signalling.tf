# ---------------------------------------------------------------------------
# Wilbur Signalling Server on Cloud Run + Artifact Registry + Direct IAP Auth
#
# * Image lives in a dedicated GCP Artifact Registry Docker repository.
# * Deployed to Cloud Run v2 (min=1, max=1, always-allocated CPU, 3600s WS timeout).
# * Direct IAP enforces Google authentication restricted to var.allowed_domains
#   (e.g. @google.com), var.allowed_emails, and var.allowed_groups.
# * Connects privately over Direct VPC Egress to the GPU VM's streamer bridge (:8890),
#   so port 8888 is never exposed publicly and Unreal requires no IAP OAuth flow.
# ---------------------------------------------------------------------------

# Ensure the Google-managed IAP service agent exists before granting roles/run.invoker.
resource "google_project_service_identity" "iap" {
  provider = google-beta
  project  = var.project_id
  service  = "iap.googleapis.com"

  depends_on = [google_project_service.apis]
}

# ---------------------------------------------------------------------------
# Artifact Registry Repository for the Wilbur + Arcade UI Container
# ---------------------------------------------------------------------------

resource "google_artifact_registry_repository" "wilbur" {
  location      = var.region
  repository_id = "${var.name_prefix}-wilbur"
  description   = "Epic Wilbur Pixel Streaming signalling server + Arcade Cards UI images"
  format        = "DOCKER"
  labels        = var.labels

  cleanup_policies {
    id     = "keep-recent-images"
    action = "KEEP"
    most_recent_versions {
      keep_count = 5
    }
  }

  depends_on = [google_project_service.apis]
}

# ---------------------------------------------------------------------------
# Shared Secrets in Secret Manager (never embedded in VM metadata or CLI args)
# ---------------------------------------------------------------------------

resource "random_password" "turn_secret" {
  length  = 48
  special = false
}

resource "google_secret_manager_secret" "turn_secret" {
  secret_id = "${var.name_prefix}-turn-secret"
  labels    = var.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "turn_secret" {
  secret      = google_secret_manager_secret.turn_secret.id
  secret_data = random_password.turn_secret.result
}

resource "random_password" "streamer_bridge_token" {
  length  = 48
  special = false
}

resource "google_secret_manager_secret" "streamer_bridge_token" {
  secret_id = "${var.name_prefix}-streamer-bridge-token"
  labels    = var.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "streamer_bridge_token" {
  secret      = google_secret_manager_secret.streamer_bridge_token.id
  secret_data = random_password.streamer_bridge_token.result
}

resource "random_password" "admin_access_token" {
  length  = 48
  special = false
}

resource "google_secret_manager_secret" "admin_access_token" {
  secret_id = "${var.name_prefix}-admin-access-token"
  labels    = var.labels

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "admin_access_token" {
  secret      = google_secret_manager_secret.admin_access_token.id
  secret_data = random_password.admin_access_token.result
}

# ---------------------------------------------------------------------------
# Service Account for the Cloud Run Wilbur Service
# ---------------------------------------------------------------------------

resource "google_service_account" "wilbur" {
  account_id   = "${var.name_prefix}-wilbur"
  display_name = "Pixel Streaming Wilbur Cloud Run Service"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "wilbur_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.wilbur.email}"
}

resource "google_secret_manager_secret_iam_member" "wilbur_turn_secret" {
  secret_id = google_secret_manager_secret.turn_secret.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.wilbur.email}"
}

resource "google_secret_manager_secret_iam_member" "wilbur_bridge_token" {
  secret_id = google_secret_manager_secret.streamer_bridge_token.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.wilbur.email}"
}

resource "google_secret_manager_secret_iam_member" "wilbur_admin_token" {
  secret_id = google_secret_manager_secret.admin_access_token.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.wilbur.email}"
}

# Allow Cloud Run Wilbur gateway to stream /portal/assets/* directly from the private GCS builds bucket
# so thumbnails and logos can be updated in GCS without rebuilding the container image.
resource "google_storage_bucket_iam_member" "wilbur_bucket_viewer" {
  count = var.manage_builds_bucket_iam ? 1 : 0

  bucket = var.unreal_builds_bucket
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.wilbur.email}"
}

# ---------------------------------------------------------------------------
# Admin console history (people, play sessions, hourly activity)
# The gateway saves it to gs://<builds bucket>/portal-state/history.json so it survives
# restarts. The gateway faces the internet, so it may write to that folder only, never to the
# Unreal builds next to it. A folder-level permission needs uniform bucket-level access on
# the bucket; without it nothing is granted and the history stays in memory.
# ---------------------------------------------------------------------------

data "google_storage_bucket" "builds" {
  count = var.persist_portal_history && var.manage_builds_bucket_iam ? 1 : 0
  name  = var.unreal_builds_bucket
}

locals {
  portal_state_prefix          = "portal-state/"
  portal_state_object          = "${local.portal_state_prefix}history.json"
  builds_bucket_uniform_access = try(data.google_storage_bucket.builds[0].uniform_bucket_level_access, false)

  # Grant the folder-only write permission from this stack.
  portal_history_grant = var.persist_portal_history && var.manage_builds_bucket_iam && local.builds_bucket_uniform_access
  # Tell the gateway to save history. When bucket IAM is managed outside this stack, the
  # gateway tries anyway and the admin console reports it if it is not allowed.
  portal_history_enabled = var.persist_portal_history && (local.portal_history_grant || !var.manage_builds_bucket_iam)
}

resource "google_storage_bucket_iam_member" "wilbur_portal_state_writer" {
  count = local.portal_history_grant ? 1 : 0

  bucket = var.unreal_builds_bucket
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.wilbur.email}"

  condition {
    title       = "portal-state-folder-only"
    description = "Gateway may write admin console history under ${local.portal_state_prefix} only"
    expression  = "resource.name.startsWith(\"projects/_/buckets/${var.unreal_builds_bucket}/objects/${local.portal_state_prefix}\")"
  }
}

# Least-privilege custom role for on-demand GPU VM lazy creation, start, stop, and status inspection
# (no delete permissions, no org-level policy changes).
resource "google_project_iam_custom_role" "wilbur_vm_operator" {
  project     = var.project_id
  role_id     = "${replace(var.name_prefix, "-", "_")}_gateway_vm_operator"
  title       = "Pixel Streaming Gateway VM Operator"
  description = "Least-privilege role allowing the Cloud Run gateway to create, start, stop, and inspect GPU VMs on demand (no delete)."
  permissions = [
    "compute.instances.get",
    "compute.instances.create",
    "compute.instances.start",
    "compute.instances.stop",
    "compute.instances.setMetadata",
    "compute.instances.setTags",
    "compute.instances.setLabels",
    "compute.instances.setServiceAccount",
    "compute.disks.create",
    "compute.subnetworks.use",
    "compute.subnetworks.useExternalIp",
    "compute.images.useReadOnly",
    "compute.zoneOperations.get",
  ]

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "wilbur_vm_operator" {
  project = var.project_id
  role    = google_project_iam_custom_role.wilbur_vm_operator.id
  member  = "serviceAccount:${google_service_account.wilbur.email}"
}

# Allow the gateway to attach ONLY the dedicated pixelstreaming-gpu service account when creating VMs.
resource "google_service_account_iam_member" "wilbur_act_as_gpu" {
  service_account_id = google_service_account.gpu.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.wilbur.email}"
}

# ---------------------------------------------------------------------------
# Locals for Image URI, Games Catalog & IAP Allowlist
# ---------------------------------------------------------------------------

locals {
  wilbur_image_uri  = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.wilbur.repository_id}/wilbur:${var.wilbur_image_tag}"
  wilbur_source_dir = "${path.module}/../wilbur"
  wilbur_source_hash = sha256(join("", [
    for f in sort(fileset(local.wilbur_source_dir, "**")) :
    filesha256("${local.wilbur_source_dir}/${f}")
    if !startswith(f, "node_modules/") && !startswith(f, "portal/assets/thumb-")
  ]))

  iap_allowed_members = toset(concat(
    [for d in var.allowed_domains : "domain:${lower(trimspace(d))}"],
    [for e in var.allowed_emails : "user:${lower(trimspace(e))}"],
    [for e in var.admin_emails : "user:${lower(trimspace(e))}"],
    [for g in var.allowed_groups : "group:${lower(trimspace(g))}"],
  ))

  games_catalog_payload = [
    for g in var.games : {
      id                  = g.id
      title               = g.title
      subtitle            = g.subtitle
      description         = g.description
      genre               = g.genre
      tags                = g.tags
      theme               = g.theme
      thumbnail_url       = g.thumbnail_url
      gcs_object          = trimprefix(g.gcs_object, "/")
      gcs_uri             = "gs://${var.unreal_builds_bucket}/${trimprefix(g.gcs_object, "/")}"
      resolution          = g.resolution
      codec               = g.codec
      extra_args          = g.extra_args
      default             = g.default
      preferred_pool      = g.preferred_pool
      allow_pool_overflow = g.allow_pool_overflow
    }
  ]

  gpu_bridge_targets = [
    for k in sort(keys(local.gpu_nodes)) : {
      key                   = k
      name                  = local.gpu_node_names[k].vm
      pool                  = local.gpu_nodes[k].pool
      poolLabel             = local.gpu_nodes[k].display_name
      machineType           = local.gpu_nodes[k].machine_type
      gpuLabel              = local.gpu_nodes[k].gpu_label
      region                = local.gpu_nodes[k].region
      zone                  = local.gpu_nodes[k].zone
      subnetwork            = local.subnets_by_region[local.gpu_nodes[k].region]
      attachAccelerator     = local.gpu_nodes[k].attach_accelerator
      accelType             = local.gpu_nodes[k].accel_type
      gpuCount              = local.gpu_nodes[k].gpu_count
      bootDiskGb            = local.gpu_nodes[k].boot_disk_gb
      bootDiskType          = local.gpu_nodes[k].boot_disk_type
      defaultGameId         = local.gpu_nodes[k].default_game.id
      defaultGameGcsUri     = "gs://${var.unreal_builds_bucket}/${trimprefix(local.gpu_nodes[k].default_game.gcs_object, "/")}"
      defaultGameResolution = local.gpu_nodes[k].default_game.resolution
      defaultGameCodec      = local.gpu_nodes[k].default_game.codec
      defaultGameExtraArgs  = local.gpu_nodes[k].default_game.extra_args
      internalIp            = contains(keys(google_compute_address.gpu_pool_internal), k) ? google_compute_address.gpu_pool_internal[k].address : ""
      publicIp              = contains(keys(google_compute_address.gpu_pool_public), k) ? google_compute_address.gpu_pool_public[k].address : ""
      bridgePort            = 8890
      url                   = contains(keys(google_compute_address.gpu_pool_internal), k) ? "http://${google_compute_address.gpu_pool_internal[k].address}:8890" : ""
    }
  ]
}

# ---------------------------------------------------------------------------
# Automatic Cloud Build -> Artifact Registry Build (single `terraform apply`)
# Rebuilds automatically whenever files in ../wilbur/ or wilbur_ue_branch change.
# ---------------------------------------------------------------------------

resource "terraform_data" "wilbur_image_build" {
  count = var.build_wilbur_image ? 1 : 0

  triggers_replace = {
    source_hash = local.wilbur_source_hash
    ue_branch   = var.wilbur_ue_branch
    image_uri   = local.wilbur_image_uri
  }

  provisioner "local-exec" {
    command = "gcloud builds submit \"${local.wilbur_source_dir}\" --project=\"${var.project_id}\" --region=\"${var.region}\" --config=\"${local.wilbur_source_dir}/cloudbuild.yaml\" --substitutions=\"_IMAGE_URI=${local.wilbur_image_uri},_UE_BRANCH=${var.wilbur_ue_branch}\""
  }

  depends_on = [
    google_project_service.apis,
    google_artifact_registry_repository.wilbur,
  ]
}

# ---------------------------------------------------------------------------
# Cloud Run v2 Service (Direct IAP + Direct VPC Egress + WebSockets)
# ---------------------------------------------------------------------------

resource "google_cloud_run_v2_service" "wilbur" {
  name                 = var.name_prefix
  location             = var.region
  ingress              = "INGRESS_TRAFFIC_ALL"
  launch_stage         = "BETA"
  iap_enabled          = !var.allow_public_access
  invoker_iam_disabled = var.allow_public_access
  deletion_protection  = false
  labels              = var.labels

  template {
    service_account  = google_service_account.wilbur.email
    timeout          = "3600s"
    session_affinity = true

    scaling {
      min_instance_count = 1
      max_instance_count = 1
    }

    vpc_access {
      network_interfaces {
        network    = google_compute_network.vpc.name
        subnetwork = google_compute_subnetwork.subnet.name
        tags       = [local.tag_wilbur]
      }
      egress = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = local.wilbur_image_uri

      ports {
        name           = "http1"
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
        cpu_idle          = false
        startup_cpu_boost = true
      }

      env {
        name  = "WILBUR_BUILD_HASH"
        value = local.wilbur_source_hash
      }
      env {
        name  = "PORTAL_TITLE"
        value = var.portal_title
      }
      env {
        name  = "FEEDBACK_URL"
        value = var.feedback_url
      }
      env {
        name  = "SERVER_REGION"
        value = var.region
      }
      env {
        name  = "GCP_PROJECT_ID"
        value = var.project_id
      }
      env {
        name  = "ON_DEMAND_GPU_MODE"
        value = var.on_demand_gpu_mode ? "true" : "false"
      }
      env {
        name  = "PREFER_SPOT_GPUS"
        value = var.prefer_spot_gpus ? "true" : "false"
      }
      env {
        name  = "GPU_IDLE_STOP_MINUTES"
        value = tostring(var.gpu_idle_stop_minutes)
      }
      env {
        name  = "GPU_SERVICE_ACCOUNT"
        value = google_service_account.gpu.email
      }
      env {
        name  = "GPU_NETWORK_TAG"
        value = local.tag_gpu
      }
      env {
        name  = "GPU_WINDOWS_IMAGE"
        value = var.windows_image
      }
      env {
        name  = "GPU_DRIVER_INSTALLER_URL"
        value = var.gpu_driver_installer_url
      }
      env {
        name  = "GPU_ADMIN_USERNAME"
        value = var.windows_admin_username
      }
      env {
        name  = "GPU_ADMIN_PASSWORD_SECRET"
        value = "projects/${var.project_id}/secrets/${google_secret_manager_secret.windows_admin_password.secret_id}/versions/latest"
      }
      env {
        name  = "GPU_BRIDGE_SECRET"
        value = "projects/${var.project_id}/secrets/${google_secret_manager_secret.streamer_bridge_token.secret_id}/versions/latest"
      }
      env {
        name  = "GPU_VPC_CIDRS"
        value = join(",", local.all_subnet_cidrs)
      }
      env {
        name  = "GPU_ENABLE_SECURE_BOOT"
        value = var.gpu_enable_secure_boot ? "true" : "false"
      }
      env {
        name  = "GPU_NO_EXTERNAL_IP"
        value = var.gpu_no_external_ip ? "true" : "false"
      }
      env {
        name  = "UNREAL_BUILDS_BUCKET"
        value = var.unreal_builds_bucket
      }
      env {
        name  = "PORTAL_STATE_OBJECT"
        value = local.portal_history_enabled ? local.portal_state_object : ""
      }
      env {
        name  = "PORTAL_ASSETS_PREFIX"
        value = "portal-assets/"
      }
      env {
        name  = "GAMES_CATALOG_JSON"
        value = jsonencode(local.games_catalog_payload)
      }
      env {
        name  = "GPU_BRIDGE_TARGETS_JSON"
        value = jsonencode(local.gpu_bridge_targets)
      }
      env {
        name  = "TURN_HOST"
        value = var.enable_turn ? google_compute_address.turn_public[0].address : ""
      }
      env {
        name  = "TURN_PORT"
        value = "3478"
      }
      env {
        name  = "TURN_TTL"
        value = "3600"
      }
      env {
        name  = "VPC_NETWORK"
        value = google_compute_network.vpc.name
      }
      env {
        name  = "VPC_SUBNET"
        value = google_compute_subnetwork.subnet.name
      }
      env {
        name  = "VPC_SUBNET_CIDR"
        value = var.subnet_cidr
      }
      env {
        name  = "TURN_VM_NAME"
        value = var.enable_turn ? google_compute_instance.turn[0].name : ""
      }
      env {
        name  = "TURN_INTERNAL_IP"
        value = var.enable_turn ? google_compute_instance.turn[0].network_interface[0].network_ip : ""
      }
      env {
        name  = "TURN_ZONE"
        value = var.enable_turn ? var.zone : ""
      }
      env {
        name  = "TURN_MACHINE_TYPE"
        value = var.enable_turn ? var.turn_machine_type : ""
      }
      env {
        name  = "TURN_RELAY_RANGE"
        value = "${var.turn_relay_min_port}-${var.turn_relay_max_port}"
      }
      env {
        name  = "TURN_REGIONS_JSON"
        value = jsonencode(local.turn_endpoints)
      }
      env {
        name  = "ENFORCE_IAP_HEADER"
        value = var.allow_public_access ? "false" : "true"
      }
      env {
        name  = "ALLOW_PUBLIC_ACCESS"
        value = var.allow_public_access ? "true" : "false"
      }
      env {
        name  = "ALLOWED_DOMAINS"
        value = join(",", var.allowed_domains)
      }
      env {
        name  = "ALLOWED_EMAILS"
        value = join(",", distinct(concat(var.allowed_emails, var.admin_emails)))
      }
      env {
        name  = "ADMIN_EMAILS"
        value = join(",", var.admin_emails)
      }

      env {
        name = "TURN_SHARED_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.turn_secret.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "STREAMER_BRIDGE_TOKEN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.streamer_bridge_token.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "ADMIN_ACCESS_TOKEN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.admin_access_token.secret_id
            version = "latest"
          }
        }
      }

      startup_probe {
        http_get {
          path = "/healthz"
        }
        initial_delay_seconds = 3
        period_seconds        = 5
        timeout_seconds       = 3
        failure_threshold     = 12
      }

      liveness_probe {
        http_get {
          path = "/healthz"
        }
        period_seconds    = 30
        timeout_seconds   = 3
        failure_threshold = 3
      }
    }
  }

  lifecycle {
    precondition {
      condition     = var.allow_public_access || length(local.iap_allowed_members) > 0
      error_message = "Specify at least one entry in allowed_domains, allowed_emails, or allowed_groups so viewers can sign in via IAP."
    }
    precondition {
      condition     = startswith(var.zone, "${var.region}-")
      error_message = "var.zone (${var.zone}) must reside within var.region (${var.region})."
    }
    precondition {
      condition     = !var.gpu_no_external_ip || var.enable_turn
      error_message = "gpu_no_external_ip = true requires enable_turn = true so Coturn can relay WebRTC media to private GPU VMs."
    }
  }

  depends_on = [
    google_project_service.apis,
    terraform_data.wilbur_image_build,
    google_secret_manager_secret_version.turn_secret,
    google_secret_manager_secret_version.streamer_bridge_token,
    google_secret_manager_secret_version.admin_access_token,
    google_secret_manager_secret_iam_member.wilbur_turn_secret,
    google_secret_manager_secret_iam_member.wilbur_bridge_token,
    google_secret_manager_secret_iam_member.wilbur_admin_token,
    google_project_iam_member.wilbur_log_writer,
    google_project_iam_member.wilbur_vm_operator,
    google_service_account_iam_member.wilbur_act_as_gpu,
    google_storage_bucket_iam_member.wilbur_bucket_viewer,
    google_storage_bucket_iam_member.wilbur_portal_state_writer,
    google_storage_bucket_object.vm_bootstrap_scripts,
  ]
}

# Grant Google's IAP Service Agent permission to invoke the Cloud Run service (IAP mode).
# Note: Public access mode uses invoker_iam_disabled = true on the Cloud Run v2 service
# instead of an allUsers IAM binding, so it works under Domain Restricted Sharing org policies.
resource "google_cloud_run_v2_service_iam_member" "iap_invoker" {
  count = var.allow_public_access ? 0 : 1

  project  = var.project_id
  location = google_cloud_run_v2_service.wilbur.location
  name     = google_cloud_run_v2_service.wilbur.name
  role     = "roles/run.invoker"
  member   = google_project_service_identity.iap.member
}

# Grant IAP web access ONLY to the configured domains (@google.com), emails, and groups.
resource "google_iap_web_cloud_run_service_iam_member" "allowed_viewers" {
  for_each = var.allow_public_access ? toset([]) : local.iap_allowed_members

  project                = var.project_id
  location               = google_cloud_run_v2_service.wilbur.location
  cloud_run_service_name = google_cloud_run_v2_service.wilbur.name
  role                   = "roles/iap.httpsResourceAccessor"
  member                 = each.value
}
