# ---------------------------------------------------------------------------
# Required
# ---------------------------------------------------------------------------

variable "project_id" {
  type        = string
  description = "Google Cloud project to deploy into. Billing must be enabled and the GPU quota granted (see README)."

  validation {
    condition     = length(trimspace(var.project_id)) > 0
    error_message = "project_id must not be empty."
  }
}

# ---------------------------------------------------------------------------
# Location
# ---------------------------------------------------------------------------

variable "region" {
  type        = string
  default     = "asia-south1"
  description = "GCP region for Cloud Run, Artifact Registry, VPC subnet, TURN VM, and GPU VM. Default is Mumbai."
}

variable "zone" {
  type        = string
  default     = "asia-south1-c"
  description = "Default GCP zone for the primary GPU pool (and TURN VM). Individual gpu_pools entries may override zone (including AI zones such as europe-west4-ai1a)."

  validation {
    condition     = can(regex("^[a-z]+-[a-z0-9]+-[a-z0-9]+$", var.zone))
    error_message = "zone must be a valid GCP zone name (e.g. asia-south1-c or europe-west4-ai1a)."
  }
}

# ---------------------------------------------------------------------------
# Naming & Network
# ---------------------------------------------------------------------------

variable "name_prefix" {
  type        = string
  default     = "pixelstreaming"
  description = "Prefix for every resource name (VPC, Cloud Run, Artifact Registry, VMs, firewall rules, service accounts)."

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,15}$", var.name_prefix))
    error_message = "name_prefix must be 2-16 chars, lowercase letters, digits or dashes, starting with a letter."
  }
}

variable "subnet_cidr" {
  type        = string
  default     = "10.60.0.0/24"
  description = "CIDR of the primary VPC subnet in var.region shared by Cloud Run Direct VPC Egress, primary GPU VMs, and the TURN VM."

  validation {
    condition     = can(cidrhost(var.subnet_cidr, 0))
    error_message = "subnet_cidr must be a valid IPv4 CIDR block (e.g. 10.60.0.0/24)."
  }
}

variable "extra_subnets" {
  type        = map(string)
  default     = {}
  description = "Additional regional subnets in the shared VPC for multi-region GPU pools (map of GCP region => IPv4 CIDR, e.g. { \"europe-west4\" = \"10.61.0.0/24\" })."

  validation {
    condition = alltrue([
      for r, c in var.extra_subnets :
      can(regex("^[a-z]+-[a-z0-9]+$", r)) && can(cidrhost(c, 0))
    ])
    error_message = "Each extra_subnets entry must map a valid GCP region (e.g. europe-west4) to a valid IPv4 CIDR (e.g. 10.61.0.0/24)."
  }
}

variable "admin_cidrs" {
  type        = list(string)
  default     = []
  description = <<-D
    Optional public CIDRs (e.g. ["203.0.113.10/32"]) allowed to reach RDP (3389) on the GPU VM
    and SSH (22) on the TURN VM directly. Leave empty to use IAP TCP forwarding only.
  D

  validation {
    condition     = alltrue([for c in var.admin_cidrs : can(cidrhost(c, 0))])
    error_message = "Every entry in admin_cidrs must be a valid IPv4 CIDR (e.g. 203.0.113.10/32)."
  }
}

variable "webrtc_source_ranges" {
  type        = list(string)
  default     = []
  description = <<-D
    Optional additional CIDRs allowed to exchange direct WebRTC UDP media with the GPU VM (1024-65535/udp).
    Leave empty ([]) with enable_turn = true to dynamically restrict GPU WebRTC ingress strictly to the
    Coturn STUN/TURN VM static IP (no 0.0.0.0/0 on GPU VMs).
  D

  validation {
    condition     = alltrue([for c in var.webrtc_source_ranges : can(cidrhost(c, 0))])
    error_message = "Every entry in webrtc_source_ranges must be a valid IPv4 CIDR."
  }
}

variable "labels" {
  type        = map(string)
  default     = {}
  description = "Labels applied to Cloud Run, Artifact Registry, and Compute Engine resources."
}

# ---------------------------------------------------------------------------
# Wilbur Signalling Server (Artifact Registry + Cloud Run + Direct IAP Auth)
# ---------------------------------------------------------------------------

variable "wilbur_image_tag" {
  type        = string
  default     = "latest"
  description = "Tag of the Wilbur + Arcade UI image stored in Artifact Registry (<region>-docker.pkg.dev/<project>/<prefix>-wilbur/wilbur:<tag>)."
}

variable "build_wilbur_image" {
  type        = bool
  default     = true
  description = "Automatically build and push ../wilbur to Artifact Registry via Cloud Build during terraform apply whenever files in ../wilbur/ or wilbur_ue_branch change."
}

variable "wilbur_ue_branch" {
  type        = string
  default     = "UE5.8"
  description = "Unreal Engine branch of EpicGamesExt/PixelStreamingInfrastructure used when building the Wilbur image (e.g. UE5.8, UE5.9 once released, or master)."

  validation {
    condition     = can(regex("^(UE5\\.[5-9]|master)$", var.wilbur_ue_branch))
    error_message = "wilbur_ue_branch must be UE5.5-UE5.9 or master."
  }
}

variable "portal_title" {
  type        = string
  default     = "Stream 3D Worlds"
  description = "Title displayed as the wordmark in the portal header and as the browser tab title."
}

variable "feedback_url" {
  type        = string
  default     = ""
  description = "Optional https link to an external feedback form (for example a Google Form). When set, the portal shows a Feedback link in the footer that opens it in a new tab. Leave empty to hide the link."

  validation {
    condition     = var.feedback_url == "" || startswith(var.feedback_url, "https://")
    error_message = "feedback_url must be empty or an https:// URL."
  }
}

variable "admin_emails" {
  type        = list(string)
  default     = []
  description = "Email addresses authorized to access the /admin telemetry and fleet management subpage (strictly enforced server-side via IAP identity)."

  validation {
    condition     = alltrue([for e in var.admin_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", e))])
    error_message = "Each entry in admin_emails must be a valid email address."
  }
}

variable "allowed_domains" {
  type        = list(string)
  default     = ["google.com"]
  description = <<-D
    Google Workspace domains permitted to authenticate to the Cloud Run Wilbur UI via Direct IAP
    (e.g. ["google.com"] allows any @google.com account). Set to [] if restricting by specific emails only.
  D

  validation {
    condition     = alltrue([for d in var.allowed_domains : can(regex("^[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$", d))])
    error_message = "Each entry in allowed_domains must be a bare domain name without '@' (e.g. google.com)."
  }
}

variable "allowed_emails" {
  type        = list(string)
  default     = []
  description = "Specific user email addresses permitted to access the Cloud Run Wilbur UI via Direct IAP (e.g. [\"alice@example.com\"])."

  validation {
    condition     = alltrue([for e in var.allowed_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", e))])
    error_message = "Each entry in allowed_emails must be a valid email address."
  }
}

variable "allowed_groups" {
  type        = list(string)
  default     = []
  description = "Optional Google Groups permitted to access the Cloud Run Wilbur UI via Direct IAP."

  validation {
    condition     = alltrue([for g in var.allowed_groups : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", g))])
    error_message = "Each entry in allowed_groups must be a valid group email address."
  }
}

variable "allow_public_access" {
  type        = bool
  default     = false
  description = "Toggle between public unauthenticated access (true) and Google Cloud Direct IAP (false). Automatically opens WebRTC/TURN firewall ranges when true."
}

# ---------------------------------------------------------------------------
# Coturn STUN/TURN Relay VM (minimal COS instance; WebRTC UDP cannot run on Cloud Run)
# ---------------------------------------------------------------------------

variable "enable_turn" {
  type        = bool
  default     = true
  description = "Deploy a tiny COS VM running Coturn 4.19.x for STUN/TURN NAT traversal (recommended for corporate networks)."
}

variable "turn_machine_type" {
  type        = string
  default     = "e2-small"
  description = "Machine type for the dedicated Coturn STUN/TURN VM."
}

variable "coturn_image" {
  type        = string
  default     = "coturn/coturn:4.19.2-r0"
  description = "Coturn container image (4.19.x uses modern UDP batching and credential log redaction)."
}

variable "turn_relay_min_port" {
  type        = number
  default     = 49152
  description = "Lowest UDP port Coturn uses for relayed media."

  validation {
    condition     = var.turn_relay_min_port >= 1024 && var.turn_relay_min_port <= 65534
    error_message = "turn_relay_min_port must be between 1024 and 65534."
  }
}

variable "turn_relay_max_port" {
  type        = number
  default     = 65535
  description = "Highest UDP port Coturn uses for relayed media."

  validation {
    condition     = var.turn_relay_max_port >= 1025 && var.turn_relay_max_port <= 65535
    error_message = "turn_relay_max_port must be between 1025 and 65535."
  }
}

variable "extra_turn_zones" {
  type        = map(string)
  default     = {}
  description = <<-D
    Optional additional regional Coturn STUN/TURN relay VMs for low-latency multi-region streaming
    (map of GCP region => zone, e.g. { "asia-south1" = "asia-south1-a", "us-east4" = "us-east4-a" }).
    Each region must exist in extra_subnets (or match var.region). All regional Coturn VMs share the
    same Secret Manager HMAC auth secret and are routed per-region by gateway.mjs.
  D

  validation {
    condition = alltrue([
      for r, z in var.extra_turn_zones :
      can(regex("^[a-z]+-[a-z0-9]+$", r)) && startswith(z, "${r}-")
    ])
    error_message = "Each extra_turn_zones entry must map a GCP region to a zone within that same region (e.g. \"asia-south1\" = \"asia-south1-a\")."
  }
}

# ---------------------------------------------------------------------------
# GPU VM (Windows Server on G4 / NVIDIA RTX PRO 6000 — NO Local SSD)
# ---------------------------------------------------------------------------

variable "gpu_machine_type" {
  type        = string
  default     = "g4-standard-48"
  description = "G4 machine type. g4-standard-48 = 1x NVIDIA RTX PRO 6000 (96 GB VRAM), 48 vCPU, 180 GB RAM."

  validation {
    condition     = contains(["g4-standard-48", "g4-standard-96", "g4-standard-192", "g4-standard-384"], var.gpu_machine_type)
    error_message = "gpu_machine_type must be one of g4-standard-48, g4-standard-96, g4-standard-192, or g4-standard-384."
  }
}

variable "gpu_vws" {
  type        = bool
  default     = true
  description = <<-D
    Attach the GPU as 'nvidia-rtx-pro-6000-vws' (NVIDIA RTX Virtual Workstation) instead of
    'nvidia-rtx-pro-6000'. Required for licensed GRID/vWS graphics rendering on Windows (without
    it, rendering can throttle to 15 fps).
  D
}

variable "windows_image" {
  type        = string
  default     = "windows-cloud/windows-2025"
  description = "Windows Server boot image family (default: windows-cloud/windows-2025; windows-cloud/windows-2022 also supported)."
}

variable "windows_admin_username" {
  type        = string
  default     = "pixeladmin"
  description = "Local Windows Administrator username created on the GPU VM for RDP troubleshooting (password is generated by Terraform and stored in Secret Manager)."

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9_-]{2,19}$", var.windows_admin_username))
    error_message = "windows_admin_username must be 3-20 characters, starting with a letter (letters, digits, _, -)."
  }
}

variable "windows_boot_disk_gb" {
  type        = number
  default     = 100
  description = "Boot disk size in GB (Hyperdisk Balanced, required by G4). Sized to cache extracted Unreal game builds."

  validation {
    condition     = var.windows_boot_disk_gb >= 64
    error_message = "windows_boot_disk_gb must be at least 64 GB."
  }
}

variable "gpu_vm_desired_status" {
  type        = string
  default     = "TERMINATED"
  description = "RUNNING or TERMINATED. Set TERMINATED and apply to stop the GPU VM (and its billing) without destroying it."

  validation {
    condition     = contains(["RUNNING", "TERMINATED"], var.gpu_vm_desired_status)
    error_message = "gpu_vm_desired_status must be RUNNING or TERMINATED."
  }
}

variable "lazy_create_gpu_vms" {
  type        = bool
  default     = true
  description = "When true, Terraform does not pre-create GPU VMs; the Cloud Run gateway creates each zone's VM on the first session request and starts/stops it thereafter."
}

variable "on_demand_gpu_mode" {
  type        = bool
  default     = true
  description = "Enable on-demand cold-start/lazy-create orchestration and multi-region failover in the Cloud Run gateway."
}

variable "prefer_spot_gpus" {
  type        = bool
  default     = true
  description = "When lazy-creating a GPU VM, try Spot (preemptible) provisioning first and automatically fall back to Standard On-Demand if Spot capacity is unavailable."
}

variable "gpu_idle_stop_minutes" {
  type        = number
  default     = 15
  description = "Minutes of zero active stream viewers/reservations before the Cloud Run gateway automatically stops a running GPU VM (0 disables auto-stop)."

  validation {
    condition     = var.gpu_idle_stop_minutes >= 0 && var.gpu_idle_stop_minutes <= 1440
    error_message = "gpu_idle_stop_minutes must be between 0 and 1440."
  }
}

variable "gpu_driver_installer_url" {
  type        = string
  default     = "https://raw.githubusercontent.com/GoogleCloudPlatform/compute-gpu-installation/9a05b735a56c45d87788720ed18ccca7205d224b/windows/install_gpu_driver.ps1"
  description = "Pinned official Google Cloud NVIDIA GPU driver installer for Windows GCE VMs (supports G4 / RTX PRO 6000 and G2 / NVIDIA L4 vWS drivers)."
}

variable "gpu_enable_secure_boot" {
  type        = bool
  default     = true
  description = "Enable Shielded VM Secure Boot on Windows GPU VMs (required when org policy constraints/compute.requireShieldedVm is enforced; Windows NVIDIA vWS drivers are WHQL-signed)."
}

variable "gpu_no_external_ip" {
  type        = bool
  default     = true
  description = "Provision GPU VMs with internal VPC IPs only (no external NAT IP, no public GPU firewall rules). Requires enable_turn = true and bootstrap prerequisites mirrored in gs://<unreal_builds_bucket>/prerequisites/."
}

variable "gpu_pools" {
  type = map(object({
    display_name   = optional(string, "")
    machine_type   = string
    zone           = optional(string, "")
    count          = optional(number, 1)
    vws            = optional(bool, true)
    boot_disk_gb   = optional(number, 100)
    boot_disk_type = optional(string, "")
    desired_status = optional(string, "TERMINATED")
    default_game   = optional(string, "")
  }))
  default     = {}
  description = <<-D
    Heterogeneous GPU rendering pools (e.g. "g4" with g4-standard-48 and "g2" with g2-standard-8).
  D

  validation {
    condition = alltrue([
      for pool_name, p in var.gpu_pools :
      can(regex("^[a-z][a-z0-9-]{0,19}$", pool_name)) &&
      contains([
        "g4-standard-6", "g4-standard-12",
        "g4-standard-48", "g4-standard-96", "g4-standard-192", "g4-standard-384",
        "g2-standard-4", "g2-standard-8", "g2-standard-12", "g2-standard-16",
        "g2-standard-24", "g2-standard-32", "g2-standard-48", "g2-standard-96",
      ], p.machine_type) &&
      p.count >= 0 && p.count <= 16 &&
      p.boot_disk_gb >= 64 &&
      contains(["RUNNING", "TERMINATED"], p.desired_status) &&
      (p.zone == "" || can(regex("^[a-z]+-[a-z0-9]+-[a-z0-9]+$", p.zone))) &&
      (p.boot_disk_type == "" || contains(["hyperdisk-balanced", "pd-ssd", "pd-balanced"], p.boot_disk_type)) &&
      (!startswith(p.machine_type, "g2-") || p.boot_disk_type != "hyperdisk-balanced") &&
      (!startswith(p.machine_type, "g4-") || p.boot_disk_type == "" || p.boot_disk_type == "hyperdisk-balanced")
    ])
    error_message = "Each gpu_pools entry must have a valid pool key (1-20 lowercase chars), supported G4/G2 machine_type, count 0-16, boot_disk_gb >= 64, desired_status RUNNING/TERMINATED, valid optional zone, and compatible boot_disk_type."
  }
}

# ---------------------------------------------------------------------------
# Unreal Game Builds (GCS Bucket + Arcade Cards Catalog)
# ---------------------------------------------------------------------------

variable "unreal_builds_bucket" {
  type        = string
  default     = "unreal-pixelstreaming"
  description = "Name of the GCS bucket containing packaged Windows Unreal Engine builds (folder prefixes synced via gcloud storage rsync, or .zip archives; without gs:// prefix)."

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$", var.unreal_builds_bucket))
    error_message = "unreal_builds_bucket must be a valid GCS bucket name without the gs:// prefix."
  }
}

variable "manage_builds_bucket_iam" {
  type        = bool
  default     = true
  description = "Grant roles/storage.objectViewer on var.unreal_builds_bucket to the GPU VM service account. Set false if bucket IAM is managed outside this Terraform stack."
}

variable "persist_portal_history" {
  type        = bool
  default     = true
  description = "Save the admin console's history (people, play sessions, hourly activity) to portal-state/history.json in var.unreal_builds_bucket so it survives gateway restarts. The gateway is granted write access to that folder only, which requires uniform bucket-level access on the bucket. Set false to keep the history in memory only."
}

variable "games" {
  type = list(object({
    id                  = string
    title               = string
    subtitle            = optional(string, "")
    description         = optional(string, "")
    genre               = optional(string, "Interactive 3D")
    tags                = optional(list(string), [])
    theme               = optional(string, "cyber")
    thumbnail_url       = optional(string, "")
    gcs_object          = string
    resolution          = optional(string, "1920x1080")
    codec               = optional(string, "AV1")
    extra_args          = optional(string, "")
    default             = optional(bool, false)
    preferred_pool      = optional(string, "")
    allow_pool_overflow = optional(bool, true)
  }))
  default = [
    {
      id          = "unreal-demo"
      title       = "Unreal Showcase"
      subtitle    = "Real-Time UE5 Pixel Streaming"
      description = "Interactive Unreal Engine 5 showcase rendered on NVIDIA RTX PRO 6000 and streamed via WebRTC."
      genre       = "Showcase"
      tags        = ["Unreal Engine 5", "RTX PRO 6000", "AV1"]
      theme       = "cyber"
      gcs_object  = "packages/unrealapp.zip"
      resolution  = "1920x1080"
      codec       = "AV1"
      default     = true
    }
  ]
  description = <<-D
    Catalog of Unreal Engine experiences stored in var.unreal_builds_bucket and rendered as cards in
    the portal UI. Each entry's gcs_object may be either a GCS folder prefix (e.g. "builds/tensor_spaces/",
    synced incrementally with `gcloud storage rsync --recursive --delete-unmatched-destination-objects`)
    or a packaged .zip archive (e.g. "packages/unrealapp.zip").
  D

  validation {
    condition = length(var.games) > 0 && alltrue([
      for g in var.games :
      can(regex("^[a-zA-Z0-9_-]{2,48}$", g.id)) &&
      can(regex("^[0-9]+x[0-9]+$", g.resolution)) &&
      contains(["AV1", "H264", "VP8", "VP9"], g.codec) &&
      length(trimspace(g.gcs_object)) > 0
    ])
    error_message = "Each game must have a valid id (2-48 alphanumeric/_/-), non-empty gcs_object, WIDTHxHEIGHT resolution, and codec in AV1/H264/VP8/VP9."
  }
}
