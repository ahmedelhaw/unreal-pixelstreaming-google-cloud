# Stream 3D Worlds — Unreal Engine Pixel Streaming on Google Cloud

Self-contained Terraform + Cloud Run + Artifact Registry architecture for Unreal Engine 5 Pixel Streaming on Google Cloud with **heterogeneous GPU rendering pools** (`G4` NVIDIA RTX PRO 6000 + `G2` NVIDIA L4), **exclusive 1:1 viewer dispatching**, **GCS folder `rsync` + `.zip` support**, and a **server-enforced `/admin` telemetry console** (default region: Mumbai, `asia-south1`).

| Component | What it runs | Hosting / Size |
|---|---|---|
| `<prefix>-wilbur` | Official Epic **Wilbur** (`PixelStreamingInfrastructure` `UE5.8`) + **Stream 3D Worlds** portal + **1:1 multi-pool dispatcher** + **`/admin` console**, protected by **Google Cloud Direct IAP** | **Cloud Run v2** (`1 vCPU / 1 GiB`, always-on single instance, Direct VPC Egress) built into **Artifact Registry** |
| `<prefix>-turn` | Dedicated **Coturn 4.19.2** STUN/TURN relay with ephemeral HMAC-SHA1 credentials (Secret Manager) for strict corporate firewalls | `e2-small` Container-Optimized OS (`enable_turn = true`) |
| `gpu_pools["g4"]` | Windows Server 2025, NVIDIA RTX PRO 6000 vWS driver, VC++ v14 + DirectX, Private-VPC Streamer Bridge, GCS `rsync`/zip launcher | `g4-standard-48` (`1× NVIDIA RTX PRO 6000 96 GB`, Hyperdisk Balanced boot disk) |
| `gpu_pools["g2"]` | Windows Server 2025, NVIDIA L4 vWS driver, VC++ v14 + DirectX, Private-VPC Streamer Bridge, GCS `rsync`/zip launcher | `g2-standard-8` (`1× NVIDIA L4 24 GB`, `pd-ssd` boot disk) |

```
  viewer browser (authorized Google account via Direct IAP)
       │
       │ HTTPS / WSS :443 (Google-managed TLS + Direct IAP)
       ▼
  Cloud Run: Wilbur + Stream 3D Worlds UI + 1:1 Dispatcher + /admin (admin_emails only)
       │
       │ Private Direct VPC Egress (ws://<gpu-internal-ip>:8890 + Secret Manager token)
       ├──▶ Pool 1 (g4): g4-standard-48 (RTX PRO 6000 vWS)  ◀── gcloud storage rsync / cp ── GCS Builds Bucket
       └──▶ Pool 2 (g2): g2-standard-8  (NVIDIA L4 vWS)     ◀── gcloud storage rsync / cp ── (folders or .zip)
       │
       └── WebRTC UDP media (direct 1024-65535/udp or via Coturn :3478) ──▶ viewer browser
```

---

## 1. Prerequisites

1. A Google Cloud project with billing enabled and Terraform `>= 1.10.0` + `gcloud` CLI logged in:
   ```bash
   gcloud auth login
   gcloud auth application-default login
   gcloud config set project YOUR_PROJECT_ID
   ```
2. **GPU quotas** in `asia-south1`:
   - Pool 1 (`g4`): `NVIDIA RTX PRO 6000 VWS GPUs` (or `NVIDIA RTX PRO 6000 GPUs` if `vws = false`).
   - Pool 2 (`g2`): `NVIDIA L4 GPUs` (covers `nvidia-l4-vws` and `nvidia-l4`).
3. **GCS Bucket with Packaged Unreal Builds**:
   Upload packaged Windows Unreal Pixel Streaming builds into your GCS bucket as **folders** (recommended — synced incrementally via `gcloud storage rsync`, e.g. `gs://unreal-pixelstreaming/builds/tensor_spaces/`) or `.zip` archives (e.g. `gs://unreal-pixelstreaming/packages/unrealapp.zip`).

---

## 2. Heterogeneous GPU Pools & 1:1 Viewer Dispatch

Configure any number of heterogeneous pools in `terraform/terraform.tfvars`:

```hcl
gpu_pools = {
  g4 = {
    display_name   = "G4 · RTX PRO 6000"
    machine_type   = "g4-standard-48"
    count          = 1
    vws            = true
    boot_disk_gb   = 200
    boot_disk_type = "hyperdisk-balanced"
    desired_status = "RUNNING"
    default_game   = "unreal-demo"
  }
  g2 = {
    display_name   = "G2 · NVIDIA L4"
    machine_type   = "g2-standard-8"
    count          = 1
    vws            = true
    boot_disk_gb   = 200
    boot_disk_type = "pd-ssd"
    desired_status = "RUNNING"
    default_game   = "unreal-demo-2"
  }
}
```

- **Unique per-node Streamer IDs:** Each GPU VM registers with Wilbur as `<experience_id>--<pool>-<index>` (e.g. `unreal-demo--g4-1`, `unreal-demo-2--g2-1`), so multiple GPUs can run the same experience simultaneously without ID collisions.
- **Preferred pool + overflow:** Each experience sets `preferred_pool` (`"g4"` or `"g2"`) and `allow_pool_overflow = true`. When a viewer clicks **Play**, the gateway (`POST /api/experiences/:id/dispatch`) assigns a free GPU from the preferred pool first (instant play if already running that build), or overflows to a free GPU in another pool if the preferred pool is busy.
- **Exclusive 1:1 sessions:** Each viewer receives a dedicated GPU VM protected by synchronous lease reservations + live Wilbur subscriber tracking. When all eligible GPUs are occupied, new viewers see **All servers are in use** instead of sharing inputs on an active session.

### Visitor portal

- **Experience-first library:** The portal shows one card per experience with a single **Play** button. The gateway still tracks every experience per region; the page merges the regional copies.
- **Automatic server location:** The page measures latency to every region and plays from the closest one that can run the experience, preferring a GPU that is already running when it is within 50 ms of the closest. A small **Server** menu lets a visitor pin a location instead.
- **One launch per visitor:** While an experience is starting, a dialog locks the page and the gateway refuses a second launch (`409` with `launchInProgress`), so one visitor cannot start several GPU VMs. Reloading the page re-attaches to the launch, and a launch whose page has stopped polling for 2 minutes is cancelled.
- **Feedback button:** set `feedback_url = "https://..."` in `terraform.tfvars` to show a **Feedback** link in the footer that opens your form (for example a Google Form) in a new tab. Leave it unset to hide the button.
- **Look:** the visitor page and the `/admin` console share one dark style (`wilbur/portal/styles.css`); `admin.css` adds the console's own components.
- **Tests:** `cd wilbur && npm test` runs the unit tests for the library model, the launch guard, the activity history and the admin console's calculations (Node's built-in test runner, no extra dependencies).

---

## 3. Admin-Only Console (`/admin`)

Set `admin_emails` in `terraform/terraform.tfvars` (e.g. `admin_emails = ["admin@example.com"]`).

- **Server-enforced access control:** Only authenticated IAP users listed in `admin_emails` see the **Admin** button in the top bar or can access `/admin`, `/portal/admin.*`, or `/api/admin/*`. All other users receive `403 Forbidden` and an `admin_denied` audit log entry.
- **People** (the default view) answers "who is using this?":
  - Who is online right now and what they are doing (playing, starting, browsing).
  - Today's visitors, play sessions and play time, and a chart of visitors and players over the last 24 hours, 7 days or 30 days.
  - A searchable, sortable list of everyone seen, with per-person details (sign-in method, first and last seen, visits, play sessions, browser, IP addresses).
  - A plain-language feed of visits and finished play sessions.
- **Operations** holds the technical side: GPU servers with **Load**, **Update build** and **Release hold** actions, the experience catalog and build sources, system and access settings, a live network diagram (collapsed by default), and the searchable event log with JSON snapshot export.
- **History is saved to your bucket.** People, play sessions and hourly activity are written to `gs://<unreal_builds_bucket>/portal-state/history.json` about once a minute and read back when the gateway starts, so they survive deploys and restarts. Hourly figures are kept for 30 days and people for 90 days after they were last seen.
  - The gateway is granted write access to the `portal-state/` folder only, never to the builds next to it. That folder-level permission needs **uniform bucket-level access** on the bucket; `terraform output portal_history_storage` says where history is saved, or why it is not.
  - Set `persist_portal_history = false` to keep history in memory only. The file contains visitor emails, IP addresses and browser names.
  - If saving fails, the console says so (a badge on the Operations tab and the reason under **System and access**) and keeps the history in memory meanwhile.

---

## 4. Managing Experiences in GCS (Folder `rsync` or `.zip`)

```hcl
unreal_builds_bucket = "unreal-pixelstreaming"

games = [
  {
    id                  = "unreal-demo"
    title               = "Tensor Spaces"
    gcs_object          = "builds/tensor_spaces/"   # Folder prefix -> gcloud storage rsync
    resolution          = "1920x1080"
    codec               = "H264"
    preferred_pool      = "g4"
    allow_pool_overflow = true
    default             = true
  },
  {
    id                  = "unreal-demo-2"
    title               = "Basic sample"
    gcs_object          = "packages/unrealapp.zip"  # .zip archive -> generation-tracked cp + tar
    resolution          = "1920x1080"
    codec               = "H264"
    preferred_pool      = "g2"
    allow_pool_overflow = true
  }
]
```

- **GCS Folder Sync (`gcloud storage rsync`):** Any `gcs_object` not ending in `.zip` is synced incrementally via `gcloud storage rsync --recursive --delete-unmatched-destination-objects --checksums-only` directly into `C:\PixelStreaming\builds\<id>\`, downloading only changed files in parallel.
- **GCS `.zip` Archives:** Any `gcs_object` ending in `.zip` is downloaded via generation tracking (`gcloud storage objects describe`) and atomically extracted.

---

## 5. Deploy & Cost Control

```bash
cd terraform
terraform init -upgrade
terraform apply
```

Stop or start individual pools declaratively in `terraform.tfvars` by setting `desired_status = "TERMINATED"` (or `"RUNNING"`) per pool in `gpu_pools`, or via `gcloud compute instances stop <vm-name> --zone asia-south1-c`.
