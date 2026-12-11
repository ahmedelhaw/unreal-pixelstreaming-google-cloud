output "viewer_url" {
  value       = "${google_cloud_run_v2_service.wilbur.uri}/?UseMic=true"
  description = "HTTPS URL of the Cloud Run Wilbur Arcade UI with microphone enabled (protected by Google Cloud Direct IAP)."
}

output "artifact_registry_repo" {
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.wilbur.repository_id}"
  description = "Artifact Registry Docker repository hosting the Wilbur container images."
}

output "wilbur_image_uri" {
  value       = local.wilbur_image_uri
  description = "Full Artifact Registry image URI deployed to Cloud Run."
}

output "portal_history_storage" {
  value = (
    local.portal_history_grant ? "gs://${var.unreal_builds_bucket}/${local.portal_state_object}" :
    !var.persist_portal_history ? "off (persist_portal_history = false): history is kept in memory only" :
    !var.manage_builds_bucket_iam ? "gs://${var.unreal_builds_bucket}/${local.portal_state_object} (bucket IAM is managed outside this stack: grant the gateway write access to portal-state/ yourself)" :
    "not saved: bucket ${var.unreal_builds_bucket} does not use uniform bucket-level access, which a folder-only permission requires"
  )
  description = "Where the admin console's history is saved, or why it is not."
}

output "allowed_iap_principals" {
  value       = sort(tolist(local.iap_allowed_members))
  description = "Google domains, email addresses, and groups authorized via Direct IAP."
}

output "turn_server" {
  value       = var.enable_turn ? "turn:${google_compute_address.turn_public[0].address}:3478" : "disabled"
  description = "Primary Coturn STUN/TURN endpoint advertised to viewers and streamers (ephemeral HMAC auth)."
}

output "turn_servers" {
  value = {
    for r, t in local.turn_endpoints : r => {
      vm_name      = t.vmName
      zone         = t.zone
      machine_type = t.machineType
      public_ip    = t.publicIp
      internal_ip  = t.internalIp
      uri          = "turn:${t.publicIp}:${t.port}"
      primary      = t.primary
    }
  }
  description = "All regional Coturn STUN/TURN relay endpoints (routed per GPU region by gateway.mjs)."
}

output "gpu_public_ip" {
  value       = var.gpu_no_external_ip ? "private-only (no external IP)" : (local.primary_gpu_node_key != null && contains(keys(google_compute_address.gpu_pool_public), local.primary_gpu_node_key) ? google_compute_address.gpu_pool_public[local.primary_gpu_node_key].address : "on-demand (ephemeral)")
  description = "Static public IP of the primary Windows GPU VM (or private-only / ephemeral when lazy-created)."
}

output "gpu_internal_ip" {
  value       = local.primary_gpu_node_key != null && contains(keys(google_compute_address.gpu_pool_internal), local.primary_gpu_node_key) ? google_compute_address.gpu_pool_internal[local.primary_gpu_node_key].address : "on-demand (assigned on create)"
  description = "Static VPC internal IP of the primary Windows GPU VM (or dynamic when lazy_create_gpu_vms = true)."
}

output "gpu_vm_name" {
  value = local.primary_gpu_node_key != null ? local.gpu_node_names[local.primary_gpu_node_key].vm : ""
}

output "gpu_pools" {
  description = "Summary of all heterogeneous GPU rendering pools and their VM nodes."
  value = {
    for pool_name, pool in local.effective_gpu_pools : pool_name => {
      display_name   = pool.display_name != "" ? pool.display_name : "${upper(pool_name)} · ${local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].gpu_label}"
      machine_type   = local.resolved_pool_machine_types[pool_name]
      accelerator    = pool.vws ? local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].accel_vws : local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].accel_std
      boot_disk_gb   = pool.boot_disk_gb
      boot_disk_type = pool.boot_disk_type != "" ? pool.boot_disk_type : local.gpu_machine_specs[local.resolved_pool_machine_types[pool_name]].default_disk_type
      count          = pool.count
      desired_status = var.lazy_create_gpu_vms ? "ON_DEMAND_LAZY_CREATE" : pool.desired_status
      nodes = {
        for k, n in local.gpu_nodes : k => {
          vm_name      = local.gpu_node_names[k].vm
          region       = n.region
          zone         = n.zone
          machine_type = n.machine_type
          public_ip    = var.gpu_no_external_ip ? "none (private-only)" : (contains(keys(google_compute_address.gpu_pool_public), k) ? google_compute_address.gpu_pool_public[k].address : "ephemeral")
          internal_ip  = contains(keys(google_compute_address.gpu_pool_internal), k) ? google_compute_address.gpu_pool_internal[k].address : "dynamic"
          default_game = n.default_game.id
          rdp_via_iap  = "gcloud compute start-iap-tunnel ${local.gpu_node_names[k].vm} 3389 --local-host-port=localhost:13389 --zone ${n.zone} --project ${var.project_id}"
          gpu_status   = "gcloud compute instances get-guest-attributes ${local.gpu_node_names[k].vm} --zone ${n.zone} --project ${var.project_id} --query-path=pixelstreaming/"
        }
        if n.pool == pool_name
      }
    }
  }
}

output "rdp_access" {
  description = "Direct RDP troubleshooting credentials for the Windows GPU VMs (port 3389 allowed from admin_cidrs and IAP)."
  value = {
    host         = var.gpu_no_external_ip ? "use IAP tunnel (private-only GPU VMs)" : (local.primary_gpu_node_key != null && contains(keys(google_compute_address.gpu_pool_public), local.primary_gpu_node_key) ? "${google_compute_address.gpu_pool_public[local.primary_gpu_node_key].address}:3389" : "use IAP tunnel or VM ephemeral IP")
    username     = var.windows_admin_username
    password     = nonsensitive(random_password.windows_admin.result)
    allowed_from = !var.gpu_no_external_ip && length(var.admin_cidrs) > 0 ? join(", ", var.admin_cidrs) : "IAP tunnel only"
  }
}

output "commands" {
  description = "Handy gcloud commands for building Wilbur, inspecting status, and operating the VMs."
  value = {
    build_wilbur_image = "gcloud builds submit ../wilbur --project ${var.project_id} --region ${var.region} --config ../wilbur/cloudbuild.yaml --substitutions=_IMAGE_URI=${local.wilbur_image_uri},_UE_BRANCH=${var.wilbur_ue_branch}"
    wilbur_logs        = "gcloud run services logs read ${google_cloud_run_v2_service.wilbur.name} --region ${var.region} --project ${var.project_id} --limit 100"
    get_admin_token    = "gcloud secrets versions access latest --secret=${google_secret_manager_secret.admin_access_token.secret_id} --project ${var.project_id}"
    windows_password   = local.primary_gpu_node_key != null ? "gcloud compute reset-windows-password ${local.gpu_node_names[local.primary_gpu_node_key].vm} --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id} --user ${var.windows_admin_username}" : ""
    rdp_via_iap        = local.primary_gpu_node_key != null ? "gcloud compute start-iap-tunnel ${local.gpu_node_names[local.primary_gpu_node_key].vm} 3389 --local-host-port=localhost:13389 --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id}" : ""
    gpu_status         = local.primary_gpu_node_key != null ? "gcloud compute instances get-guest-attributes ${local.gpu_node_names[local.primary_gpu_node_key].vm} --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id} --query-path=pixelstreaming/" : ""
    turn_logs          = var.enable_turn ? "gcloud compute ssh ${google_compute_instance.turn[0].name} --zone ${var.zone} --project ${var.project_id} --tunnel-through-iap -- docker logs --tail 100 coturn" : "TURN disabled"
  }
}
