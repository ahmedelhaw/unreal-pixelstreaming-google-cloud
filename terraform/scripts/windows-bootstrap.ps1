# ============================================================================
# Pixel Streaming GPU VM Bootstrap (Windows Server on GCE G4 / G2)
# ============================================================================
# Delivered by Terraform via `windows-startup-script-ps1`. Idempotent on every
# boot. Supports G4 (RTX PRO 6000) and G2 (NVIDIA L4) heterogeneous pools.
#
# Stages:
#   1. NVIDIA vWS/GRID GPU driver installation (pinned official Google script)
#   2. Visual C++ 2015-2022 Redistributables (x64 + x86)
#   3. DirectX End-User Runtime (June 2010)
#   4. Private-VPC Streamer Bridge (:8890 <-> local Unreal :8888 + /switch API)
#   5. GCS Unreal game build download (gcloud storage + generation tracking)
# ============================================================================

param(
    [string]$GameId = '',
    [string]$UnrealGcsUri = '',
    [string]$UnrealResolution = '',
    [string]$UnrealCodec = '',
    [string]$UnrealExtraArgs = '',
    [string]$GpuDriverInstallerUrl = '',
    [string]$BuildsBucket = '',
    [string]$VpcCidr = ''
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
# Preserve TLS 1.3 where supported while ensuring TLS 1.2 is enabled
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# ---------------------------------------------------------------------------
# Base Directories & Transcript Logging (with rotation)
# ---------------------------------------------------------------------------
$Base   = if ($env:PIXELSTREAMING_BASE) { $env:PIXELSTREAMING_BASE } else { 'C:\PixelStreaming' }
$State  = "$Base\state"
$Logs   = "$Base\logs"
$Dl     = "$Base\downloads"
$Builds = "$Base\builds"

foreach ($d in @($Base, $State, $Logs, $Dl, $Builds)) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
}

# Keep only the 15 newest bootstrap logs
Get-ChildItem -Path $Logs -Filter 'bootstrap-*.log' -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip 15 |
    Remove-Item -Force -ErrorAction SilentlyContinue

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
try { Start-Transcript -Path "$Logs\bootstrap-$stamp.log" -Append | Out-Null } catch {}

function Log([string]$m) { Write-Host "[bootstrap $(Get-Date -Format HH:mm:ss)] $m" }

Log "==== Pixel Streaming GPU Bootstrap Start ($stamp) ===="
$script:BootstrapError = $null

# ---------------------------------------------------------------------------
# GCE Metadata, Secret Manager & Helper Functions
# ---------------------------------------------------------------------------
$MetaHeaders = @{ 'Metadata-Flavor' = 'Google' }
$MetaBase = 'http://metadata.google.internal/computeMetadata/v1'
$script:MetaAvailable = $null

function Test-Metadata {
    if ($null -eq $script:MetaAvailable) {
        try {
            Invoke-RestMethod -Headers $MetaHeaders -TimeoutSec 3 -Uri "$MetaBase/instance/id" | Out-Null
            $script:MetaAvailable = $true
        } catch {
            $script:MetaAvailable = $false
            Log 'GCE metadata server not reachable: using command-line parameters and defaults only'
        }
    }
    return $script:MetaAvailable
}

function Get-Meta([string]$key, [string]$default = '') {
    if (-not (Test-Metadata)) { return $default }
    try {
        $v = Invoke-RestMethod -Headers $MetaHeaders -TimeoutSec 10 -Uri "$MetaBase/instance/attributes/$key"
        return ([string]$v).Trim()
    } catch { return $default }
}

function Get-Setting([string]$paramValue, [string]$metaKey, [string]$default = '') {
    if ($paramValue -ne '') { return $paramValue }
    return Get-Meta $metaKey $default
}

function Set-GuestAttr([string]$key, [string]$value) {
    if (-not (Test-Metadata)) { return }
    try {
        Invoke-RestMethod -Method Put -Headers $MetaHeaders -TimeoutSec 10 -Body $value `
            -Uri "$MetaBase/instance/guest-attributes/pixelstreaming/$key" | Out-Null
    } catch { Log "guest attribute '$key' not written: $($_.Exception.Message)" }
}

function Get-GcpSecret([string]$secretResource) {
    if (-not $secretResource -or -not (Test-Metadata)) { return '' }
    $tokenObj = Invoke-RestMethod -Headers $MetaHeaders -TimeoutSec 10 -Uri "$MetaBase/instance/service-accounts/default/token"
    $headers  = @{ Authorization = "Bearer $($tokenObj.access_token)" }
    $resp     = Invoke-RestMethod -Headers $headers -TimeoutSec 15 -Uri "https://secretmanager.googleapis.com/v1/${secretResource}:access"
    return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($resp.payload.data)).Trim()
}

function Install-HelperScript([string]$metaKey, [string]$destPath, [string]$siblingName) {
    $b64 = Get-Meta $metaKey ''
    if ($b64) {
        $bytes = [Convert]::FromBase64String($b64)
        [IO.File]::WriteAllBytes($destPath, $bytes)
        return
    }
    if ($PSScriptRoot) {
        $localSrc = Join-Path $PSScriptRoot $siblingName
        if (Test-Path $localSrc) {
            Copy-Item -Path $localSrc -Destination $destPath -Force
            return
        }
    }
    if (-not (Test-Path $destPath)) {
        throw "Helper script missing: neither metadata '$metaKey' nor '$siblingName' found."
    }
}

function Get-Marker([string]$name) {
    $p = "$State\$name"
    if (Test-Path $p) { return (Get-Content -Raw $p).Trim() }
    return $null
}

function Set-Marker([string]$name, [string]$value = 'ok') {
    Set-Content -Path "$State\$name" -Value $value -Encoding UTF8
}

function Get-HttpFile([string]$url, [string]$dest) {
    Log "Downloading $url"
    & curl.exe -sSL --fail --retry 5 --retry-delay 5 -o $dest $url
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $dest)) {
        throw "HTTP download failed for $url (curl exit $LASTEXITCODE)"
    }
}

function Get-PrerequisiteFile([string]$gcsFilename, [string]$fallbackUrl, [string]$dest) {
    if ($script:AllowedBucket) {
        $gcsUri = "gs://$($script:AllowedBucket)/prerequisites/$gcsFilename"
        $gcloudCmd = Get-Command 'gcloud.cmd' -ErrorAction SilentlyContinue
        if (-not $gcloudCmd) { $gcloudCmd = Get-Command 'gcloud' -ErrorAction SilentlyContinue }
        if ($gcloudCmd) {
            Log "Fetching prerequisite from GCS (Private Google Access): $gcsUri"
            & $gcloudCmd.Source storage cp $gcsUri $dest 2>&1 | ForEach-Object { Write-Output $_ }
            if ($LASTEXITCODE -eq 0 -and (Test-Path $dest) -and ((Get-Item $dest).Length -gt 0)) {
                return
            }
            Log "Prerequisite not found in GCS ($gcsUri, exit $LASTEXITCODE); falling back to HTTP."
            Remove-Item $dest -Force -ErrorAction SilentlyContinue
        }
    }
    Get-HttpFile $fallbackUrl $dest
}

function Invoke-Installer([string]$path, [string[]]$arguments, [int[]]$okCodes = @(0, 1638, 3010)) {
    Log "Running: $path $($arguments -join ' ')"
    $p = Start-Process -FilePath $path -ArgumentList $arguments -Wait -PassThru -NoNewWindow
    if ($okCodes -notcontains $p.ExitCode) { throw "$path exited with code $($p.ExitCode)" }
    return $p.ExitCode
}

function Register-BackgroundTask([string]$name, [string]$exe, [string]$arguments) {
    $action    = New-ScheduledTaskAction -Execute $exe -Argument $arguments -WorkingDirectory $Base
    $settings  = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
    $settings.ExecutionTimeLimit = 'PT0S'
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $name -Action $action -Settings $settings -Principal $principal -Force | Out-Null
}

$script:AllowedBucket = Get-Setting $BuildsBucket 'ps-builds-bucket' ''
Set-GuestAttr 'status' 'bootstrap-running'

# ===========================================================================
# STAGE 0: Managed Windows RDP Administrator Account (runs first for debugging)
# ===========================================================================
Log 'Step 0: Configuring RDP Administrator access'
$rdpUser           = Get-Meta 'ps-admin-username' 'pixeladmin'
$rdpSecretResource = Get-Meta 'ps-admin-password-secret-resource' ''
if ($rdpUser -and $rdpSecretResource) {
    try {
        $rdpPassword = Get-GcpSecret $rdpSecretResource
        if ($rdpPassword) {
            $secPwd = ConvertTo-SecureString $rdpPassword -AsPlainText -Force
            $existingUser = Get-LocalUser -Name $rdpUser -ErrorAction SilentlyContinue
            if ($existingUser) {
                Set-LocalUser -Name $rdpUser -Password $secPwd -PasswordNeverExpires $true
                Enable-LocalUser -Name $rdpUser -ErrorAction SilentlyContinue
                Log "Updated local admin user '$rdpUser'"
            } else {
                New-LocalUser -Name $rdpUser -Password $secPwd -FullName 'Pixel Streaming Admin' -PasswordNeverExpires | Out-Null
                Log "Created local admin user '$rdpUser'"
            }

            foreach ($group in @('Administrators', 'Remote Desktop Users')) {
                $members = Get-LocalGroupMember -Group $group -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name
                if (-not ($members | Where-Object { $_ -like "*\$rdpUser" -or $_ -eq $rdpUser })) {
                    Add-LocalGroupMember -Group $group -Member $rdpUser -ErrorAction SilentlyContinue
                }
            }

            # Ensure RDP service and Windows Firewall rule are enabled
            Set-ItemProperty -Path 'HKLM:\System\CurrentControlSet\Control\Terminal Server' -Name 'fDenyTSConnections' -Value 0 -ErrorAction SilentlyContinue
            Enable-NetFirewallRule -DisplayGroup 'Remote Desktop' -ErrorAction SilentlyContinue
            Log "RDP enabled for '$rdpUser'"
        }
    } catch {
        Log "WARNING: Failed to configure RDP admin user '$rdpUser': $($_.Exception.Message)"
    }
}

# ===========================================================================
# STAGE 1: NVIDIA GPU Driver Verification & Installation (G4 / RTX PRO 6000)
# ===========================================================================
function Get-NvidiaSmiPath {
    foreach ($candidate in @(
        "$env:windir\System32\nvidia-smi.exe",
        "$env:ProgramFiles\NVIDIA Corporation\NVSMI\nvidia-smi.exe"
    )) {
        if (Test-Path $candidate) { return $candidate }
    }
    return $null
}

function Test-NvidiaDriver {
    if (Get-NvidiaSmiPath) { return $true }
    $gpu = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like 'NVIDIA*' -and $_.DriverVersion }
    return ($null -ne $gpu)
}

Log 'Step 1: NVIDIA GPU driver'
# Raise Windows WDDM GPU TDR timeout from the 2s default to 60s so heavy D3D12 / CUDA /
# NVENC level transitions do not trigger DXGI_ERROR_DEVICE_HUNG (0x887A0006).
try {
    $gfxKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\GraphicsDrivers'
    if (-not (Test-Path $gfxKey)) { New-Item -Path $gfxKey -Force | Out-Null }
    $curTdr    = (Get-ItemProperty -Path $gfxKey -Name 'TdrDelay' -ErrorAction SilentlyContinue).TdrDelay
    $curTdrDdi = (Get-ItemProperty -Path $gfxKey -Name 'TdrDdiDelay' -ErrorAction SilentlyContinue).TdrDdiDelay
    if ($curTdr -ne 60 -or $curTdrDdi -ne 60) {
        New-ItemProperty -Path $gfxKey -Name 'TdrDelay' -PropertyType DWord -Value 60 -Force | Out-Null
        New-ItemProperty -Path $gfxKey -Name 'TdrDdiDelay' -PropertyType DWord -Value 60 -Force | Out-Null
        Log 'Configured GPU TDR timeouts (TdrDelay=60, TdrDdiDelay=60)'
        if ((Test-NvidiaDriver) -and -not (Get-Marker 'gpu-tdr-applied')) {
            Set-Marker 'gpu-tdr-applied' '60'
            Log 'Rebooting once so Windows WDDM applies the new GPU TDR timeout'
            Set-GuestAttr 'status' 'rebooting-for-gpu-tdr'
            try { Stop-Transcript | Out-Null } catch {}
            Restart-Computer -Force
            exit 0
        }
    }
} catch {
    Log "WARNING: Failed to configure GPU TDR timeouts: $($_.Exception.Message)"
}

if (Test-NvidiaDriver) {
    Log 'NVIDIA driver present'
    $smi = Get-NvidiaSmiPath
    if ($smi) {
        try {
            $gpuInfo = (& $smi --query-gpu=name,driver_version --format=csv,noheader 2>$null | Select-Object -First 1)
            if ($gpuInfo) {
                Log "GPU: $gpuInfo"
                $gpuName = ($gpuInfo -split ',')[0].Trim()
                Set-Marker 'gpu-name' $gpuName
            }
        } catch {}
    }
} else {
    $attempts = [int](Get-Marker 'gpu-driver-attempts')
    if ($attempts -ge 3) {
        Log "ERROR: NVIDIA driver still missing after $attempts install attempts; giving up."
        $script:BootstrapError = 'error-gpu-driver'
        Set-GuestAttr 'status' 'error-gpu-driver'
    } else {
        Set-Marker 'gpu-driver-attempts' ($attempts + 1)
        $defaultDriverUrl = 'https://raw.githubusercontent.com/GoogleCloudPlatform/compute-gpu-installation/9a05b735a56c45d87788720ed18ccca7205d224b/windows/install_gpu_driver.ps1'
        $installerUrl = Get-Setting $GpuDriverInstallerUrl 'ps-gpu-driver-installer-url' $defaultDriverUrl
        $installer = "$Dl\install_gpu_driver.ps1"
        try {
            Get-PrerequisiteFile 'install_gpu_driver.ps1' $installerUrl $installer
            Set-GuestAttr 'status' 'installing-gpu-driver'
            Log 'Running Google NVIDIA GPU driver installer (several minutes)'
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer 2>&1 | ForEach-Object { Write-Output $_ }
            Log "Driver installer finished (exit $LASTEXITCODE); rebooting to activate driver"
            Set-GuestAttr 'status' 'rebooting-after-gpu-driver'
            try { Stop-Transcript | Out-Null } catch {}
            Restart-Computer -Force
            exit 0
        } catch {
            Log "ERROR: GPU driver install failed: $($_.Exception.Message)"
            $script:BootstrapError = 'error-gpu-driver'
            Set-GuestAttr 'status' 'error-gpu-driver'
        }
    }
}

# ===========================================================================
# STAGE 2: Microsoft Visual C++ Redistributable (latest v14 x64 + x86)
# ===========================================================================
Log 'Step 2: Visual C++ redistributables (latest v14)'
foreach ($arch in @('x64', 'x86')) {
    $marker = "vcredist-$arch"
    if (Get-Marker $marker) { Log "vc_redist $arch already installed"; continue }
    $exe = "$Dl\vc_redist.$arch.exe"
    try {
        Get-PrerequisiteFile "vc_redist.$arch.exe" "https://aka.ms/vc14/vc_redist.$arch.exe" $exe
        $code = Invoke-Installer $exe @('/install', '/quiet', '/norestart')
        Set-Marker $marker "exit $code"
        Log "vc_redist $arch installed (exit $code)"
        Remove-Item $exe -Force -ErrorAction SilentlyContinue
    } catch {
        Log "ERROR: vc_redist ${arch}: $($_.Exception.Message)"
        if (-not $script:BootstrapError) { $script:BootstrapError = "error-vcredist-$arch" }
    }
}

# ===========================================================================
# STAGE 3: DirectX End-User Runtime (June 2010)
# ===========================================================================
Log 'Step 3: DirectX End-User Runtime'
if (Get-Marker 'directx') {
    Log 'DirectX runtime already installed'
} else {
    $dxExe = "$Dl\directx_Jun2010_redist.exe"
    $dxDir = "$Dl\directx"
    try {
        Get-PrerequisiteFile 'directx_Jun2010_redist.exe' 'https://download.microsoft.com/download/8/4/A/84A35BF1-DAFE-4AE8-82AF-AD2AE20B6B14/directx_Jun2010_redist.exe' $dxExe
        New-Item -ItemType Directory -Force -Path $dxDir | Out-Null
        Invoke-Installer $dxExe @('/Q', "/T:$dxDir") @(0) | Out-Null
        Invoke-Installer "$dxDir\DXSETUP.exe" @('/silent') @(0) | Out-Null
        Set-Marker 'directx'
        Log 'DirectX runtime installed'
        Remove-Item $dxExe, $dxDir -Recurse -Force -ErrorAction SilentlyContinue
    } catch {
        Log "ERROR: DirectX runtime: $($_.Exception.Message)"
        if (-not $script:BootstrapError) { $script:BootstrapError = 'error-directx' }
    }
}

# ===========================================================================
# STAGE 4: Install Helper Scripts & Start Private-VPC Streamer Bridge
# ===========================================================================
Log 'Step 4: Installing GCS game launcher & private-VPC streamer bridge'

$allowedBucket        = $script:AllowedBucket
$vpcCidrVal           = Get-Setting $VpcCidr 'ps-vpc-cidr' '10.60.0.0/24'
$nodeKey              = Get-Meta 'ps-node-key' ''
$poolName             = Get-Meta 'ps-pool-name' ''
$bridgeSecretResource = Get-Meta 'ps-bridge-secret-resource' ''
$launchScriptPath     = "$Base\launch-game.ps1"
$bridgeScriptPath     = "$Base\streamer-bridge.ps1"
$bridgeTokenPath      = "$State\bridge.token"

try {
    Install-HelperScript 'ps-launch-game-b64' $launchScriptPath 'launch-game.ps1'
    Install-HelperScript 'ps-streamer-bridge-b64' $bridgeScriptPath 'streamer-bridge.ps1'

    if ($bridgeSecretResource) {
        $bridgeToken = Get-GcpSecret $bridgeSecretResource
        if ($bridgeToken) {
            Set-Content -Path $bridgeTokenPath -Value $bridgeToken -Encoding UTF8
            & icacls.exe $bridgeTokenPath /inheritance:r /grant:r 'SYSTEM:(R,W)' 'Administrators:(R,W)' | Out-Null
        }
    }

    # Restrict Windows Firewall port 8890 strictly to the private VPC subnet CIDR(s)
    $vpcCidrs = @($vpcCidrVal -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($vpcCidrs.Count -eq 0) { $vpcCidrs = @('10.60.0.0/24') }
    Remove-NetFirewallRule -DisplayName 'PixelStreaming VPC Bridge' -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName 'PixelStreaming VPC Bridge' -Direction Inbound -Protocol TCP `
        -LocalPort 8890 -RemoteAddress $vpcCidrs -Action Allow -Profile Any | Out-Null

    $bridgeTask = 'PixelStreaming-Bridge'
    Stop-ScheduledTask -TaskName $bridgeTask -ErrorAction SilentlyContinue
    Register-BackgroundTask $bridgeTask 'powershell.exe' `
        "-NoProfile -ExecutionPolicy Bypass -File `"$bridgeScriptPath`" -BaseDir `"$Base`" -AllowedBucket `"$allowedBucket`" -NodeKey `"$nodeKey`" -PoolName `"$poolName`""
    Start-ScheduledTask -TaskName $bridgeTask
    Log "Private-VPC streamer bridge started on :8890 (node='$nodeKey', pool='$poolName', local Unreal :8888)"
} catch {
    Log "ERROR: Bridge setup failed: $($_.Exception.Message)"
    if (-not $script:BootstrapError) { $script:BootstrapError = 'error-bridge-setup' }
}

# ===========================================================================
# STAGE 5: Download & Launch Default Unreal Game Build from GCS
# ===========================================================================
Log 'Step 5: Unreal application deployment from GCS'
$defaultGameId     = Get-Setting $GameId 'ps-default-game-id' 'unreal-demo'
$defaultStreamerId = Get-Meta 'ps-default-streamer-id' ''
if (-not $defaultStreamerId) {
    $defaultStreamerId = if ($nodeKey) { "$defaultGameId--$nodeKey" } else { $defaultGameId }
}
$gcsUri            = Get-Setting $UnrealGcsUri 'ps-unreal-gcs-uri' ''
$res               = Get-Setting $UnrealResolution 'ps-unreal-resolution' '1920x1080'
$codec             = Get-Setting $UnrealCodec 'ps-unreal-codec' 'AV1'
$extra             = Get-Setting $UnrealExtraArgs 'ps-unreal-extra-args' ''

if (-not $gcsUri) {
    Log 'No ps-unreal-gcs-uri set: skipping automatic Unreal launch.'
    Set-GuestAttr 'unreal' 'not-configured'
} else {
    try {
        Set-GuestAttr 'unreal' "launching: $defaultGameId ($gcsUri)"
        & $launchScriptPath `
            -GameId $defaultGameId `
            -GcsUri $gcsUri `
            -StreamerId $defaultStreamerId `
            -NodeKey $nodeKey `
            -Resolution $res `
            -Codec $codec `
            -ExtraArgs $extra `
            -BaseDir $Base `
            -AllowedBucket $allowedBucket
        Set-GuestAttr 'unreal' "running: $defaultGameId ($defaultStreamerId, $res $codec)"
    } catch {
        Log "ERROR: Unreal application setup failed: $($_.Exception.Message)"
        Set-GuestAttr 'unreal' "error: $($_.Exception.Message)"
        if (-not $script:BootstrapError) { $script:BootstrapError = 'error-unreal-app' }
    }
}

# ---------------------------------------------------------------------------
# Final Status Reporting (never masks earlier errors with 'ready')
# ---------------------------------------------------------------------------
$finalStatus = if ($script:BootstrapError) { $script:BootstrapError } else { 'ready' }
Set-GuestAttr 'status' $finalStatus
Set-GuestAttr 'last_run' (Get-Date -Format s)
Log "==== Bootstrap Complete (status=$finalStatus) ===="
try { Stop-Transcript | Out-Null } catch {}
