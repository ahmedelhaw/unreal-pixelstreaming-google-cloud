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

output "allowed_iap_principals" {
  value       = sort(tolist(local.iap_allowed_members))
  description = "Google domains, email addresses, and groups authorized via Direct IAP."
}

output "turn_server" {
  value       = var.enable_turn ? "turn:${google_compute_address.turn_public[0].address}:3478" : "disabled"
  description = "Coturn STUN/TURN endpoint advertised to viewers and streamers (ephemeral HMAC auth)."
}

output "gpu_public_ip" {
  value       = local.primary_gpu_node_key != null ? google_compute_address.gpu_pool_public[local.primary_gpu_node_key].address : ""
  description = "Static public IP of the primary Windows GPU VM."
}

output "gpu_internal_ip" {
  value       = local.primary_gpu_node_key != null ? google_compute_address.gpu_pool_internal[local.primary_gpu_node_key].address : ""
  description = "Static VPC internal IP of the primary Windows GPU VM."
}

output "gpu_vm_name" {
  value = local.primary_gpu_node_key != null ? google_compute_instance.gpu_pool[local.primary_gpu_node_key].name : ""
}

output "gpu_pools" {
  description = "Summary of all heterogeneous GPU rendering pools and their VM nodes."
  value = {
    for pool_name, pool in local.effective_gpu_pools : pool_name => {
      display_name   = pool.display_name != "" ? pool.display_name : "${upper(pool_name)} · ${local.gpu_machine_specs[pool.machine_type].gpu_label}"
      machine_type   = pool.machine_type
      accelerator    = pool.vws ? local.gpu_machine_specs[pool.machine_type].accel_vws : local.gpu_machine_specs[pool.machine_type].accel_std
      boot_disk_type = pool.boot_disk_type != "" ? pool.boot_disk_type : local.gpu_machine_specs[pool.machine_type].default_disk_type
      count          = pool.count
      desired_status = pool.desired_status
      nodes = {
        for k, n in local.gpu_nodes : k => {
          vm_name      = google_compute_instance.gpu_pool[k].name
          region       = n.region
          zone         = n.zone
          public_ip    = google_compute_address.gpu_pool_public[k].address
          internal_ip  = google_compute_address.gpu_pool_internal[k].address
          default_game = n.default_game.id
          rdp_host     = "${google_compute_address.gpu_pool_public[k].address}:3389"
          rdp_via_iap  = "gcloud compute start-iap-tunnel ${google_compute_instance.gpu_pool[k].name} 3389 --local-host-port=localhost:13389 --zone ${n.zone} --project ${var.project_id}"
          gpu_status   = "gcloud compute instances get-guest-attributes ${google_compute_instance.gpu_pool[k].name} --zone ${n.zone} --project ${var.project_id} --query-path=pixelstreaming/"
        }
        if n.pool == pool_name
      }
    }
  }
}

output "rdp_access" {
  description = "Direct RDP troubleshooting credentials for the Windows GPU VMs (port 3389 allowed from admin_cidrs and IAP)."
  value = {
    host         = local.primary_gpu_node_key != null ? "${google_compute_address.gpu_pool_public[local.primary_gpu_node_key].address}:3389" : ""
    hosts        = { for k in sort(keys(local.gpu_nodes)) : k => "${google_compute_address.gpu_pool_public[k].address}:3389" }
    username     = var.windows_admin_username
    password     = nonsensitive(random_password.windows_admin.result)
    mstsc        = local.primary_gpu_node_key != null ? "mstsc /v:${google_compute_address.gpu_pool_public[local.primary_gpu_node_key].address}:3389" : ""
    allowed_from = length(var.admin_cidrs) > 0 ? join(", ", var.admin_cidrs) : "IAP tunnel only (add your IP to admin_cidrs for direct RDP)"
  }
}

output "commands" {
  description = "Handy gcloud commands for building Wilbur, inspecting status, and operating the VMs."
  value = {
    build_wilbur_image = "gcloud builds submit ../wilbur --project ${var.project_id} --region ${var.region} --config ../wilbur/cloudbuild.yaml --substitutions=_IMAGE_URI=${local.wilbur_image_uri},_UE_BRANCH=${var.wilbur_ue_branch}"
    wilbur_logs        = "gcloud run services logs read ${google_cloud_run_v2_service.wilbur.name} --region ${var.region} --project ${var.project_id} --limit 100"
    get_admin_token    = "gcloud secrets versions access latest --secret=${google_secret_manager_secret.admin_access_token.secret_id} --project ${var.project_id}"
    windows_password   = local.primary_gpu_node_key != null ? "gcloud compute reset-windows-password ${google_compute_instance.gpu_pool[local.primary_gpu_node_key].name} --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id} --user ${var.windows_admin_username}" : ""
    rdp_via_iap        = local.primary_gpu_node_key != null ? "gcloud compute start-iap-tunnel ${google_compute_instance.gpu_pool[local.primary_gpu_node_key].name} 3389 --local-host-port=localhost:13389 --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id}" : ""
    gpu_status         = local.primary_gpu_node_key != null ? "gcloud compute instances get-guest-attributes ${google_compute_instance.gpu_pool[local.primary_gpu_node_key].name} --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id} --query-path=pixelstreaming/" : ""
    gpu_boot_log_ps    = local.primary_gpu_node_key != null ? "gcloud compute instances get-serial-port-output ${google_compute_instance.gpu_pool[local.primary_gpu_node_key].name} --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id} | Select-String -Pattern 'bootstrap'" : ""
    gpu_boot_log_bash  = local.primary_gpu_node_key != null ? "gcloud compute instances get-serial-port-output ${google_compute_instance.gpu_pool[local.primary_gpu_node_key].name} --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id} | grep -i 'bootstrap'" : ""
    turn_logs          = var.enable_turn ? "gcloud compute ssh ${google_compute_instance.turn[0].name} --zone ${var.zone} --project ${var.project_id} --tunnel-through-iap -- docker logs --tail 100 coturn" : "TURN disabled"
    stop_gpu_vm        = local.primary_gpu_node_key != null ? "gcloud compute instances stop ${google_compute_instance.gpu_pool[local.primary_gpu_node_key].name} --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id}" : ""
    start_gpu_vm       = local.primary_gpu_node_key != null ? "gcloud compute instances start ${google_compute_instance.gpu_pool[local.primary_gpu_node_key].name} --zone ${local.gpu_nodes[local.primary_gpu_node_key].zone} --project ${var.project_id}" : ""
  }
}
