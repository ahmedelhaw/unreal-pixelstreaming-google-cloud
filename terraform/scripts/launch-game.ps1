# ============================================================================
# GCS Unreal Engine Build Launcher & Sync Updater (Folders via rsync + .zip)
# ============================================================================
# Invoked by windows-bootstrap.ps1 on boot and by streamer-bridge.ps1 when a
# viewer launches an experience from the Portal UI.
#
# Supports two GCS build layouts automatically:
#   - Folder prefix (e.g. gs://bucket/packages/myapp/ or .../myapp):
#     Incremental parallel sync via `gcloud storage rsync --recursive
#     --delete-unmatched-destination-objects --checksums-only`.
#   - Zip archive (e.g. gs://bucket/packages/myapp.zip):
#     Object-generation tracked download + atomic tar extraction.
# ============================================================================

param(
    [Parameter(Mandatory = $true)][string]$GameId,
    [Parameter(Mandatory = $true)][string]$GcsUri,
    [string]$StreamerId = '',
    [string]$NodeKey = '',
    [string]$Resolution = '1920x1080',
    [string]$Codec = 'AV1',
    [string]$ExtraArgs = '',
    [string]$ExtraArgsB64 = '',
    [string]$BaseDir = 'C:\PixelStreaming',
    [string]$AllowedBucket = '',
    [switch]$SkipRestartIfUnchanged
)

if ($ExtraArgsB64 -and -not $ExtraArgs) {
    $ExtraArgs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($ExtraArgsB64))
}

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$EffectiveStreamerId = if ($StreamerId) {
    $StreamerId
} elseif ($NodeKey) {
    "$GameId--$NodeKey"
} else {
    $GameId
}

$State      = "$BaseDir\state"
$Logs       = "$BaseDir\logs"
$Dl         = "$BaseDir\downloads"
$Builds     = "$BaseDir\builds"
$TaskName   = 'PixelStreaming-UnrealApp'
$RunnerPath = "$BaseDir\run-unreal.ps1"
$StatusPath = "$State\launcher-status.json"

foreach ($d in @($BaseDir, $State, $Logs, $Dl, $Builds)) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
}

function Write-LaunchLog([string]$msg) {
    $line = "$(Get-Date -Format s) [launch:$GameId] $msg"
    Add-Content -Path "$Logs\launcher.log" -Value $line -Encoding UTF8
    Write-Host $line
}

function Set-LauncherState([string]$activeId, [string]$switchingId, [string]$message, [string]$activeStreamer = '', [string]$switchingStreamer = '', [string]$activeRes = '', [string]$switchingRes = '') {
    $payload = @{
        activeGameId        = $activeId
        activeStreamerId    = $activeStreamer
        activeResolution    = $activeRes
        switchingTo         = $switchingId
        switchingStreamerId = $switchingStreamer
        switchingResolution = $switchingRes
        statusMessage       = $message
        updatedAt           = (Get-Date -Format o)
    } | ConvertTo-Json -Compress
    Set-Content -Path $StatusPath -Value $payload -Encoding UTF8
}

function Stop-ProcessesUnder([string]$dir) {
    Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) } |
        ForEach-Object {
            Write-LaunchLog "Stopping $($_.ProcessName) (pid $($_.Id))"
            Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
        }
}

function Test-ProcessesUnder([string]$dir) {
    $running = Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase) } |
        Select-Object -First 1
    return ($null -ne $running)
}

function Escape-PsSingleQuoted([string]$val) {
    if ($null -eq $val) { return '' }
    return $val.Replace("'", "''")
}

# Validate GameId, StreamerId & enforce GCS bucket boundary
if ($GameId -notmatch '^[a-zA-Z0-9_-]{2,48}$') {
    throw "Invalid GameId: $GameId"
}
if ($EffectiveStreamerId -notmatch '^[a-zA-Z0-9_-]{2,80}$') {
    throw "Invalid StreamerId: $EffectiveStreamerId"
}
if ($GcsUri -notlike 'gs://*/*') {
    throw "Unreal build must be a gs:// GCS URI (got: $GcsUri)"
}
if ($AllowedBucket -and ($GcsUri -notlike "gs://$AllowedBucket/*")) {
    throw "GCS URI '$GcsUri' is outside allowed bucket '$AllowedBucket'"
}

$gcloudCmd = Get-Command 'gcloud.cmd' -ErrorAction SilentlyContinue
if (-not $gcloudCmd) { $gcloudCmd = Get-Command 'gcloud' -ErrorAction SilentlyContinue }
if (-not $gcloudCmd) { throw 'gcloud CLI not found; required for authenticated GCS build downloads.' }

# Snapshot previous state so a no-op sync can avoid tearing down an already running Unreal build
$prevActiveGameId = ''
$prevActiveStreamerId = ''
$prevActiveResolution = ''
if (Test-Path $StatusPath) {
    try {
        $prevStatus = Get-Content -Raw $StatusPath | ConvertFrom-Json
        if ($prevStatus.activeGameId) { $prevActiveGameId = [string]$prevStatus.activeGameId }
        if ($prevStatus.activeStreamerId) { $prevActiveStreamerId = [string]$prevStatus.activeStreamerId }
        if ($prevStatus.activeResolution) { $prevActiveResolution = [string]$prevStatus.activeResolution }
    } catch {}
}

if ($Resolution -notmatch '^[0-9]+x[0-9]+$') { $Resolution = '1920x1080' }

$appDir       = "$Builds\$GameId"
$stagingDir   = "$Builds\$GameId.staging"
$markerFile   = "$State\build-$GameId.sig"
$prereqMarker = "$State\prereq-$GameId.ok"
$isZip        = $GcsUri -match '\.zip$'
$alreadyRunningSame = (
    ($prevActiveGameId -eq $GameId) -and
    ((-not $prevActiveStreamerId) -or ($prevActiveStreamerId -eq $EffectiveStreamerId)) -and
    ((-not $prevActiveResolution) -or ($prevActiveResolution -eq $Resolution)) -and
    (Test-Path $appDir) -and
    (Test-ProcessesUnder $appDir)
)

Set-LauncherState $(if ($alreadyRunningSame -and $SkipRestartIfUnchanged) { $prevActiveGameId } else { '' }) $GameId "Checking GCS source $GcsUri..." $(if ($alreadyRunningSame -and $SkipRestartIfUnchanged) { $prevActiveStreamerId } else { '' }) $EffectiveStreamerId $(if ($alreadyRunningSame -and $SkipRestartIfUnchanged) { $prevActiveResolution } else { '' }) $Resolution

try {
    if ($isZip) {
        # Track GCS object generation so overwriting the same zip triggers a re-download
        $genOutput  = & $gcloudCmd.Source storage objects describe $GcsUri --format='value(generation)' 2>$null
        $remoteGen  = if ($LASTEXITCODE -eq 0 -and $genOutput) { ($genOutput | Out-String).Trim() } else { '' }
        $buildSig   = "$GcsUri|$remoteGen"
        $currentSig = if (Test-Path $markerFile) { (Get-Content -Raw $markerFile).Trim() } else { '' }

        if (($currentSig -ne $buildSig) -or -not (Test-Path $appDir)) {
            Write-LaunchLog "Fetching zip build from GCS: $GcsUri (generation=$remoteGen)"
            Set-LauncherState '' $GameId "Downloading $GameId from GCS..." '' $EffectiveStreamerId '' $Resolution

            $zipPath = "$Dl\$GameId.zip"
            Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
            & $gcloudCmd.Source storage cp $GcsUri $zipPath
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path $zipPath)) {
                throw "gcloud storage cp failed for $GcsUri (exit $LASTEXITCODE)"
            }

            Write-LaunchLog "Extracting $zipPath to staging directory..."
            Set-LauncherState '' $GameId "Extracting $GameId package..." '' $EffectiveStreamerId '' $Resolution
            if (Test-Path $stagingDir) { Remove-Item $stagingDir -Recurse -Force }
            New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null

            & tar.exe -xf $zipPath -C $stagingDir
            if ($LASTEXITCODE -ne 0) {
                Remove-Item $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
                throw "Extraction failed for $zipPath (tar exit $LASTEXITCODE)"
            }
            Remove-Item $zipPath -Force -ErrorAction SilentlyContinue

            # Stop running game cleanly before atomically swapping build directory
            Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            Stop-ProcessesUnder $Builds
            Start-Sleep -Seconds 2

            if (Test-Path $appDir) { Remove-Item $appDir -Recurse -Force }
            Move-Item -Path $stagingDir -Destination $appDir
            Set-Content -Path $markerFile -Value $buildSig -Encoding UTF8
            Remove-Item $prereqMarker -Force -ErrorAction SilentlyContinue
        } else {
            Write-LaunchLog "Zip build '$GameId' already cached at current GCS generation ($remoteGen)."
            if ($SkipRestartIfUnchanged -and $alreadyRunningSame) {
                Set-LauncherState $GameId '' "Up to date (GCS gen $remoteGen); kept running" $EffectiveStreamerId '' $Resolution ''
                Write-LaunchLog "Skipped Unreal restart because build '$GameId' is already up to date and running."
                exit 0
            }
        }
    } else {
        # GCS folder prefix mode: incremental parallel sync directly into $appDir
        $syncUri = $GcsUri.TrimEnd('/')
        Write-LaunchLog "Checking/syncing folder build from GCS: $syncUri -> $appDir"

        $lsCheck = & $gcloudCmd.Source storage ls "$syncUri/" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $lsCheck) {
            throw "GCS folder '$syncUri/' not found or contains no files"
        }

        if ($SkipRestartIfUnchanged -and $alreadyRunningSame) {
            Set-LauncherState $prevActiveGameId $GameId "Checking GCS changes for $GameId..." $prevActiveStreamerId $EffectiveStreamerId $prevActiveResolution $Resolution
            $dryOut = & $gcloudCmd.Source storage rsync $syncUri $appDir --recursive --delete-unmatched-destination-objects --checksums-only --dry-run 2>&1
            if ($LASTEXITCODE -eq 0) {
                $pendingOps = @($dryOut | Where-Object { "$_" -match '(?i)\bWould\s+(copy|remove|delete|update)\b' })
                if ($pendingOps.Count -eq 0) {
                    Set-LauncherState $GameId '' "Up to date with GCS; kept running" $EffectiveStreamerId '' $Resolution ''
                    Write-LaunchLog "GCS folder '$syncUri' has no changes; skipped Unreal restart."
                    exit 0
                }
                Write-LaunchLog "Detected $($pendingOps.Count) changed file(s) in GCS folder '$syncUri'; proceeding with rsync and restart."
            } else {
                Write-LaunchLog "Dry-run check exited with $LASTEXITCODE; proceeding with full rsync."
            }
        }

        Set-LauncherState '' $GameId "Syncing $GameId files from GCS..." '' $EffectiveStreamerId '' $Resolution

        # Stop any running Unreal process first so Windows releases locks on .exe/.dll/.pak files
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Stop-ProcessesUnder $Builds
        Start-Sleep -Seconds 2

        New-Item -ItemType Directory -Force -Path $appDir | Out-Null
        & $gcloudCmd.Source storage rsync $syncUri $appDir --recursive --delete-unmatched-destination-objects --checksums-only
        if ($LASTEXITCODE -ne 0) {
            throw "gcloud storage rsync failed for $syncUri (exit $LASTEXITCODE)"
        }

        Remove-Item $markerFile -Force -ErrorAction SilentlyContinue
        Write-LaunchLog "GCS folder sync complete for '$GameId'."
    }

    # Run bundled UE prerequisites once per build if present
    if (-not (Test-Path $prereqMarker)) {
        $prereq = Get-ChildItem -Path $appDir -Recurse -Filter 'UEPrereqSetup_x64.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($prereq) {
            Write-LaunchLog 'Running bundled UEPrereqSetup_x64.exe...'
            $p = Start-Process -FilePath $prereq.FullName -ArgumentList @('/quiet', '/norestart') -Wait -PassThru -NoNewWindow
            if (@(0, 1638, 3010) -notcontains $p.ExitCode) {
                Write-LaunchLog "WARNING: UEPrereqSetup exited with code $($p.ExitCode)"
            }
        }
        Set-Content -Path $prereqMarker -Value 'ok' -Encoding UTF8
    }

    # Resolve Unreal packaged game executable (excluding Engine helpers)
    $allExe = Get-ChildItem -Path $appDir -Recurse -Filter '*.exe' -File |
        ForEach-Object {
            Add-Member -InputObject $_ -NotePropertyName RelPath -NotePropertyValue ('\' + ($_.FullName.Substring($appDir.Length).TrimStart('\', '/') -replace '/', '\')) -PassThru
        } |
        Where-Object {
            $_.RelPath -notlike '*\Engine\*' -and
            $_.Name -notlike 'CrashReportClient*' -and
            $_.Name -notlike 'UnrealCEFSubProcess*' -and
            $_.Name -notlike 'EpicWebHelper*' -and
            $_.Name -notlike 'UEPrereqSetup*' -and
            $_.Name -notlike '*-Cmd.exe'
        }
    $exe = $allExe | Where-Object { $_.RelPath -like '*\Binaries\Win64\*' } | Sort-Object Name | Select-Object -First 1
    if (-not $exe) { $exe = $allExe | Sort-Object @{ Expression = { ($_.RelPath -split '\\').Count } }, Name | Select-Object -First 1 }
    if (-not $exe) { throw "No Unreal game executable found under $appDir" }
    Write-LaunchLog "Resolved executable: $($exe.FullName)"

    if ($Resolution -notmatch '^[0-9]+x[0-9]+$') { $Resolution = '1920x1080' }
    $resParts = $Resolution -split 'x'
    if (@('AV1', 'H264', 'VP8', 'VP9') -notcontains $Codec) { $Codec = 'AV1' }

    # Detect whether this build ships PixelStreaming2 (UE 5.5+). Passing both
    # -PixelStreamingSignallingURL (PS2) and -PixelStreamingURL (legacy PS1) when
    # a project has both plugins enabled causes two streamers to connect to :8888
    # simultaneously and kick each other off in a loop.
    $hasPs2 = $null -ne (Get-ChildItem -Path $appDir -Recurse -Directory -Filter 'PixelStreaming2' -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($hasPs2) {
        $urlArg = '-PixelStreamingSignallingURL=ws://127.0.0.1:8888'
        $codecOrder = switch ($Codec) {
            'AV1'   { 'AV1,H264,VP9,VP8' }
            'H264'  { 'H264,AV1,VP9,VP8' }
            'VP9'   { 'VP9,AV1,H264,VP8' }
            'VP8'   { 'VP8,H264,AV1,VP9' }
            default { 'AV1,H264,VP9,VP8' }
        }
        $codecArgs = "-PixelStreamingEncoderCodec=$Codec -PixelStreamingWebRTCNegotiateCodecs=true -PixelStreamingWebRTCCodecPreferences=$codecOrder"
        # Leave min/max WebRTC bitrates uncapped so BWE can adapt freely across player bandwidths and resolutions unless overridden in ExtraArgs
        $tuningDefaults = @(
            @{ Flag = 'PixelStreamingWebRTCStartBitrate'; Arg = '-PixelStreamingWebRTCStartBitrate=10000000' },
            @{ Flag = 'PixelStreamingEncoderMinQuality';  Arg = '-PixelStreamingEncoderMinQuality=30' },
            @{ Flag = 'PixelStreamingEncoderMaxQuality';  Arg = '-PixelStreamingEncoderMaxQuality=68' }
        )
        $defaultTuningStr = ($tuningDefaults | Where-Object { $ExtraArgs -notmatch [regex]::Escape($_.Flag) } | ForEach-Object { $_.Arg }) -join ' '
        Write-LaunchLog "Detected PixelStreaming2 plugin; codec preference=$codecOrder (resolution=$Resolution, bitrate=uncapped)."
    } else {
        $urlArg = '-PixelStreamingURL=ws://127.0.0.1:8888'
        $codecArgs = "-PixelStreamingEncoderCodec=$Codec -PixelStreamingNegotiateCodecs=true"
        $defaultTuningStr = ''
        Write-LaunchLog 'Using legacy PixelStreaming (-PixelStreamingURL).'
    }

    $appArgs = (@(
        $urlArg,
        "-PixelStreamingID=$EffectiveStreamerId",
        '-RenderOffScreen -Unattended -ForceRes',
        "-ResX=$($resParts[0]) -ResY=$($resParts[1])",
        $codecArgs,
        $defaultTuningStr,
        $ExtraArgs
    ) | Where-Object { $_ -and $_.Trim() -ne '' }) -join ' '

    # Shipping builds ignore -ExecCmds, -ini: and -MaxFPS, but still load the user Engine.ini, so
    # console-variable overrides are written there. The game runs as SYSTEM (scheduled task below).
    # Streamline Reflex takes frame limiting away from the engine by default; hand it back so
    # t.MaxFPS is enforced by the engine's own sleep when rendering off-screen.
    try {
        $projectName = if ($exe.RelPath -like '*\Binaries\Win64\*') {
            $exe.Directory.Parent.Parent.Name
        } else {
            $exe.BaseName -replace '-Win64-(Shipping|Test|DebugGame|Development)$', ''
        }
        $fpsCap = 60
        if ($ExtraArgs -match '(?i)-PixelStreamingWebRTCFps=(\d+)' -and [int]$Matches[1] -gt 0) { $fpsCap = [int]$Matches[1] }
        $userConfigDir = "$env:windir\System32\config\systemprofile\AppData\Local\$projectName\Saved\Config\Windows"
        New-Item -ItemType Directory -Force -Path $userConfigDir | Out-Null
        $engineIni = @('[SystemSettings]', 't.Streamline.Reflex.HandleMaxTickRate=0', "t.MaxFPS=$fpsCap", '') -join "`r`n"
        [IO.File]::WriteAllText("$userConfigDir\Engine.ini", $engineIni, [Text.Encoding]::ASCII)
        Write-LaunchLog "Wrote engine overrides (t.MaxFPS=$fpsCap, Reflex frame limiter off) to $userConfigDir\Engine.ini"
    } catch {
        Write-LaunchLog "WARNING: could not write Engine.ini overrides: $($_.Exception.Message)"
    }

    Remove-NetFirewallRule -DisplayName 'PixelStreaming Unreal' -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName 'PixelStreaming Unreal' -Direction Inbound -Program $exe.FullName -Action Allow -Profile Any | Out-Null

    $runnerTemplate = @'
# Generated by launch-game.ps1 - do not edit manually.
$exe = '__EXE__'
$appArgs = '__ARGS__'
$wd = '__WORKDIR__'
$stopFile = '__STOPFILE__'
$log = '__LOGFILE__'
$stderrLog = '__STDERRLOG__'
$stderrTmp = '__STDERRTMP__'
# Prevent llama.cpp/ggml-cuda CUDA Graph aborts when sharing Blackwell WDDM GPU with UE D3D12 + NVENC
$env:GGML_CUDA_DISABLE_GRAPHS = '1'
while ($true) {
  if (Test-Path $stopFile) { Start-Sleep -Seconds 10; continue }
  if ((Test-Path $log) -and ((Get-Item $log).Length -gt 20MB)) {
    Move-Item -Path $log -Destination "$log.1" -Force -ErrorAction SilentlyContinue
  }
  if ((Test-Path $stderrLog) -and ((Get-Item $stderrLog).Length -gt 20MB)) {
    Move-Item -Path $stderrLog -Destination "$stderrLog.1" -Force -ErrorAction SilentlyContinue
  }
  $existing = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | Select-Object -First 1
  if ($existing) {
    Add-Content -Path $log -Value "$(Get-Date -Format s) attached to running pid $($existing.Id)" -Encoding UTF8
    $existing.WaitForExit()
  } else {
    Remove-Item -Path $stderrTmp -Force -ErrorAction SilentlyContinue
    $p = Start-Process -FilePath $exe -ArgumentList $appArgs -WorkingDirectory $wd -RedirectStandardError $stderrTmp -PassThru
    Add-Content -Path $log -Value "$(Get-Date -Format s) started pid $($p.Id): $exe $appArgs" -Encoding UTF8
    $p.WaitForExit()
    Add-Content -Path $log -Value "$(Get-Date -Format s) exited with code $($p.ExitCode); restarting in 5 s" -Encoding UTF8
    if ((Test-Path $stderrTmp) -and ((Get-Item $stderrTmp).Length -gt 0)) {
      Add-Content -Path $stderrLog -Value "=== $(Get-Date -Format s) pid $($p.Id) exited with code $($p.ExitCode) ===" -Encoding UTF8
      Get-Content -Path $stderrTmp -Tail 300 -ErrorAction SilentlyContinue | Add-Content -Path $stderrLog -Encoding UTF8
    }
  }
  Start-Sleep -Seconds 5
}
'@
    $runnerContent = $runnerTemplate.
        Replace('__EXE__', (Escape-PsSingleQuoted $exe.FullName)).
        Replace('__ARGS__', (Escape-PsSingleQuoted $appArgs)).
        Replace('__WORKDIR__', (Escape-PsSingleQuoted $exe.DirectoryName)).
        Replace('__STOPFILE__', (Escape-PsSingleQuoted "$BaseDir\STOP")).
        Replace('__LOGFILE__', (Escape-PsSingleQuoted "$Logs\unreal-runner.log")).
        Replace('__STDERRLOG__', (Escape-PsSingleQuoted "$Logs\unreal-stderr.log")).
        Replace('__STDERRTMP__', (Escape-PsSingleQuoted "$Logs\unreal-stderr.run.log"))
    Set-Content -Path $RunnerPath -Value $runnerContent -Encoding UTF8

    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Stop-ProcessesUnder $Builds
    Start-Sleep -Seconds 1

    $action    = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$RunnerPath`"" -WorkingDirectory $BaseDir
    $settings  = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
    $settings.ExecutionTimeLimit = 'PT0S'
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings -Principal $principal -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName

    Set-LauncherState $GameId '' "Running $($exe.Name) ($Resolution, $Codec)" $EffectiveStreamerId '' $Resolution ''
    Write-LaunchLog "Started $GameId ($($exe.Name)) as streamer '$EffectiveStreamerId' at $Resolution"
} catch {
    Write-LaunchLog "ERROR: $($_.Exception.Message)"
    Set-LauncherState '' '' "Error launching ${GameId}: $($_.Exception.Message)" '' ''
    throw
}
