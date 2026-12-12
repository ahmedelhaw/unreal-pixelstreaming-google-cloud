# ============================================================================
# Private-VPC WebSocket Streamer Bridge & Game Switcher (Windows .NET 4.8)
# ============================================================================
# Bridges local Unreal Engine Pixel Streaming (ws://127.0.0.1:8888) to Wilbur
# running in Google Cloud Run via Direct VPC Egress (http://+:8890/bridge),
# authenticated with a shared Secret Manager Bearer token.
# Also serves authenticated GET /status, GET /logs, and POST /switch for the Arcade UI.
# ============================================================================

param(
    [string]$BaseDir = 'C:\PixelStreaming',
    [string]$AllowedBucket = '',
    [string]$NodeKey = '',
    [string]$PoolName = '',
    [int]$LocalUnrealPort = 8888,
    [int]$VpcBridgePort = 8890
)

$ErrorActionPreference = 'Continue'
$StateDir     = "$BaseDir\state"
$LogsDir      = "$BaseDir\logs"
$LogFile      = "$LogsDir\bridge.log"
$TokenFile    = "$StateDir\bridge.token"
$LaunchScript = "$BaseDir\launch-game.ps1"

foreach ($d in @($BaseDir, $StateDir, $LogsDir)) {
    New-Item -ItemType Directory -Force -Path $d | Out-Null
}

function Log-Bridge([string]$msg) {
    Add-Content -Path $LogFile -Value "$(Get-Date -Format s) [bridge] $msg" -Encoding UTF8
}

$token = if (Test-Path $TokenFile) { (Get-Content -Raw $TokenFile).Trim() } else { '' }

# Reserve URL ACLs for SYSTEM idempotently
& netsh.exe http add urlacl url="http://127.0.0.1:$LocalUnrealPort/" user=SYSTEM 2>$null | Out-Null
& netsh.exe http add urlacl url="http://+:$VpcBridgePort/" user=SYSTEM 2>$null | Out-Null

$csharp = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

public class PixelStreamingVpcBridge
{
    private readonly string _baseDir;
    private readonly string _allowedBucket;
    private readonly string _nodeKey;
    private readonly string _poolName;
    private readonly string _token;
    private readonly int _unrealPort;
    private readonly int _vpcPort;
    private readonly string _launchScript;
    private readonly string _logFile;

    private readonly object _lock = new object();
    private WebSocket _unrealWs;
    private WebSocket _cloudRunWs;
    private Process _activeLaunchProc;
    private bool _isPaired = false;
    private DateTime _unrealConnectedAt = DateTime.MinValue;
    private TaskCompletionSource<bool> _pairSignal = new TaskCompletionSource<bool>();
    private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

    public PixelStreamingVpcBridge(
        string baseDir,
        string allowedBucket,
        string nodeKey,
        string poolName,
        string token,
        int unrealPort,
        int vpcPort,
        string launchScript,
        string logFile)
    {
        _baseDir = baseDir;
        _allowedBucket = allowedBucket ?? "";
        _nodeKey = nodeKey ?? "";
        _poolName = poolName ?? "";
        _token = token ?? "";
        _unrealPort = unrealPort;
        _vpcPort = vpcPort;
        _launchScript = launchScript;
        _logFile = logFile;
    }

    private void Log(string msg)
    {
        try
        {
            File.AppendAllText(_logFile, DateTime.UtcNow.ToString("s") + "Z " + msg + Environment.NewLine, Encoding.UTF8);
        }
        catch { }
    }

    private static bool FixedTimeEquals(string a, string b)
    {
        if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return false;
        byte[] ba = Encoding.UTF8.GetBytes(a);
        byte[] bb = Encoding.UTF8.GetBytes(b);
        if (ba.Length != bb.Length) return false;
        int diff = 0;
        for (int i = 0; i < ba.Length; i++) diff |= ba[i] ^ bb[i];
        return diff == 0;
    }

    private bool IsAuthorized(HttpListenerRequest req)
    {
        if (string.IsNullOrEmpty(_token)) return true;
        string header = req.Headers["Authorization"] ?? "";
        if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return false;
        return FixedTimeEquals(header.Substring(7).Trim(), _token);
    }

    private static void SafeAbort(WebSocket ws)
    {
        if (ws == null) return;
        try
        {
            if (ws.State == WebSocketState.Open || ws.State == WebSocketState.CloseReceived)
            {
                ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "reset", CancellationToken.None).Wait(1000);
            }
        }
        catch { }
        try { ws.Abort(); } catch { }
        try { ws.Dispose(); } catch { }
    }

    private static async Task PumpMessages(WebSocket src, WebSocket dst, CancellationToken ct)
    {
        byte[] buf = new byte[65536];
        using (var ms = new MemoryStream())
        {
            while (src.State == WebSocketState.Open && dst.State == WebSocketState.Open && !ct.IsCancellationRequested)
            {
                ms.SetLength(0);
                WebSocketReceiveResult result;
                do
                {
                    result = await src.ReceiveAsync(new ArraySegment<byte>(buf), ct).ConfigureAwait(false);
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        return;
                    }
                    if (result.Count > 0)
                    {
                        ms.Write(buf, 0, result.Count);
                    }
                }
                while (!result.EndOfMessage);

                byte[] payload = ms.ToArray();
                await dst.SendAsync(new ArraySegment<byte>(payload), result.MessageType, true, ct).ConfigureAwait(false);
            }
        }
    }

    private void SignalPairChanged()
    {
        lock (_lock)
        {
            var prev = _pairSignal;
            _pairSignal = new TaskCompletionSource<bool>();
            prev.TrySetResult(true);
        }
    }

    private async Task RunBridgePumpLoop()
    {
        while (true)
        {
            WebSocket uWs;
            WebSocket cWs;
            Task waitTask;
            lock (_lock)
            {
                uWs = _unrealWs;
                cWs = _cloudRunWs;
                waitTask = _pairSignal.Task;
            }

            if (uWs != null && cWs != null && uWs.State == WebSocketState.Open && cWs.State == WebSocketState.Open)
            {
                lock (_lock) { _isPaired = true; }
                Log("Pairing Unreal <-> Cloud Run Wilbur WebSocket");
                using (var cts = new CancellationTokenSource())
                {
                    Task t1 = PumpMessages(uWs, cWs, cts.Token);
                    Task t2 = PumpMessages(cWs, uWs, cts.Token);
                    try
                    {
                        await Task.WhenAny(t1, t2).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        Log("Bridge pump error: " + ex.Message);
                    }
                    finally
                    {
                        cts.Cancel();
                        SafeAbort(uWs);
                        SafeAbort(cWs);
                        lock (_lock)
                        {
                            _isPaired = false;
                            if (_unrealWs == uWs) _unrealWs = null;
                            if (_cloudRunWs == cWs) _cloudRunWs = null;
                        }
                        Log("Bridge pair closed; waiting for reconnect");
                    }
                }
            }
            else
            {
                await waitTask.ConfigureAwait(false);
            }
        }
    }

    private async Task ListenUnrealAsync()
    {
        var listener = new HttpListener();
        listener.Prefixes.Add("http://127.0.0.1:" + _unrealPort + "/");
        listener.Start();
        Log("Listening for local Unreal streamer on ws://127.0.0.1:" + _unrealPort + "/");

        while (true)
        {
            HttpListenerContext ctx = await listener.GetContextAsync().ConfigureAwait(false);
            if (!ctx.Request.IsWebSocketRequest)
            {
                ctx.Response.StatusCode = 400;
                ctx.Response.Close();
                continue;
            }
            try
            {
                bool rejectDuplicate;
                lock (_lock)
                {
                    rejectDuplicate =
                        _unrealWs != null &&
                        _unrealWs.State == WebSocketState.Open &&
                        (_isPaired || (DateTime.UtcNow - _unrealConnectedAt).TotalSeconds < 5.0);
                }
                if (rejectDuplicate)
                {
                    Log("Rejected duplicate local Unreal streamer connection (primary streamer already active)");
                    ctx.Response.StatusCode = 409;
                    ctx.Response.Close();
                    continue;
                }

                var wsCtx = await ctx.AcceptWebSocketAsync(null).ConfigureAwait(false);
                WebSocket old;
                lock (_lock)
                {
                    old = _unrealWs;
                    _unrealWs = wsCtx.WebSocket;
                    _unrealConnectedAt = DateTime.UtcNow;
                }
                if (old != null) SafeAbort(old);
                Log("Unreal streamer connected locally");
                SignalPairChanged();
            }
            catch (Exception ex)
            {
                Log("Unreal WS accept failed: " + ex.Message);
            }
        }
    }

    private string BuildStatusJson()
    {
        string gpuName = "";
        string gpuNameFile = Path.Combine(_baseDir, "state", "gpu-name");
        if (File.Exists(gpuNameFile)) gpuName = File.ReadAllText(gpuNameFile).Trim();

        string activeGameId = "";
        string activeStreamerId = "";
        string activeResolution = "";
        string switchingTo = "";
        string switchingStreamerId = "";
        string switchingResolution = "";
        string statusMessage = "Ready";
        string statusUpdatedAt = "";
        string statusFile = Path.Combine(_baseDir, "state", "launcher-status.json");
        if (File.Exists(statusFile))
        {
            try
            {
                var parsed = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(statusFile));
                if (parsed != null)
                {
                    if (parsed.ContainsKey("activeGameId") && parsed["activeGameId"] != null) activeGameId = parsed["activeGameId"].ToString();
                    if (parsed.ContainsKey("activeStreamerId") && parsed["activeStreamerId"] != null) activeStreamerId = parsed["activeStreamerId"].ToString();
                    if (parsed.ContainsKey("activeResolution") && parsed["activeResolution"] != null) activeResolution = parsed["activeResolution"].ToString();
                    if (parsed.ContainsKey("switchingTo") && parsed["switchingTo"] != null) switchingTo = parsed["switchingTo"].ToString();
                    if (parsed.ContainsKey("switchingStreamerId") && parsed["switchingStreamerId"] != null) switchingStreamerId = parsed["switchingStreamerId"].ToString();
                    if (parsed.ContainsKey("switchingResolution") && parsed["switchingResolution"] != null) switchingResolution = parsed["switchingResolution"].ToString();
                    if (parsed.ContainsKey("statusMessage") && parsed["statusMessage"] != null) statusMessage = parsed["statusMessage"].ToString();
                    if (parsed.ContainsKey("updatedAt") && parsed["updatedAt"] != null) statusUpdatedAt = parsed["updatedAt"].ToString();
                }
            }
            catch { }
        }

        if (string.IsNullOrEmpty(activeStreamerId) && !string.IsNullOrEmpty(activeGameId))
        {
            activeStreamerId = string.IsNullOrEmpty(_nodeKey) ? activeGameId : activeGameId + "--" + _nodeKey;
        }

        bool unrealConnected;
        bool bridgeConnected;
        bool launcherRunning = false;
        lock (_lock)
        {
            unrealConnected = _unrealWs != null && _unrealWs.State == WebSocketState.Open;
            bridgeConnected = _cloudRunWs != null && _cloudRunWs.State == WebSocketState.Open;
            if (_activeLaunchProc != null)
            {
                try { launcherRunning = !_activeLaunchProc.HasExited; }
                catch { launcherRunning = false; }
            }
        }

        return _json.Serialize(new
        {
            nodeKey = _nodeKey,
            poolName = _poolName,
            activeGameId = activeGameId,
            activeStreamerId = activeStreamerId,
            activeResolution = activeResolution,
            switchingTo = switchingTo,
            switchingStreamerId = switchingStreamerId,
            switchingResolution = switchingResolution,
            statusMessage = statusMessage,
            statusUpdatedAt = statusUpdatedAt,
            launcherRunning = launcherRunning,
            gpuName = gpuName,
            unrealConnected = unrealConnected,
            bridgeConnected = bridgeConnected
        });
    }

    private static string FindLatestUnderSystemProfile(string savedSubDir, string searchPattern, bool recursive)
    {
        string bestPath = null;
        DateTime bestTime = DateTime.MinValue;
        try
        {
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if (string.IsNullOrEmpty(winDir)) winDir = @"C:\Windows";
            string localAppData = Path.Combine(winDir, "System32", "config", "systemprofile", "AppData", "Local");
            if (!Directory.Exists(localAppData)) return null;

            string[] projectDirs = Directory.GetDirectories(localAppData);
            foreach (string projDir in projectDirs)
            {
                string targetDir = Path.Combine(projDir, "Saved", savedSubDir);
                if (!Directory.Exists(targetDir)) continue;
                try
                {
                    SearchOption opt = recursive ? SearchOption.AllDirectories : SearchOption.TopDirectoryOnly;
                    string[] files = Directory.GetFiles(targetDir, searchPattern, opt);
                    foreach (string f in files)
                    {
                        try
                        {
                            DateTime mtime = File.GetLastWriteTimeUtc(f);
                            if (mtime > bestTime)
                            {
                                bestTime = mtime;
                                bestPath = f;
                            }
                        }
                        catch { }
                    }
                }
                catch { }
            }
        }
        catch { }
        return bestPath;
    }

    private static string ReadTailOfFile(string filePath, int maxLines, int maxBytes, out bool truncated, out long sizeBytes, out string updatedAt)
    {
        truncated = false;
        sizeBytes = 0;
        updatedAt = "";
        if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath))
        {
            return "";
        }

        var fi = new FileInfo(filePath);
        sizeBytes = fi.Length;
        updatedAt = fi.LastWriteTimeUtc.ToString("o");
        if (sizeBytes == 0) return "";

        long startOffset = 0;
        if (sizeBytes > maxBytes)
        {
            startOffset = sizeBytes - maxBytes;
            truncated = true;
        }

        byte[] data;
        using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            fs.Seek(startOffset, SeekOrigin.Begin);
            int toRead = (int)(sizeBytes - startOffset);
            data = new byte[toRead];
            int offset = 0;
            while (offset < toRead)
            {
                int n = fs.Read(data, offset, toRead - offset);
                if (n <= 0) break;
                offset += n;
            }
            if (offset < toRead)
            {
                Array.Resize(ref data, offset);
            }
        }

        string text = Encoding.UTF8.GetString(data);
        if (text.Length > 0 && text[0] == '\uFEFF') text = text.Substring(1);
        if (startOffset > 0)
        {
            int firstNl = text.IndexOf('\n');
            if (firstNl >= 0 && firstNl + 1 < text.Length)
            {
                text = text.Substring(firstNl + 1);
            }
        }

        string[] allLines = text.Replace("\r\n", "\n").Split('\n');
        int endIdx = allLines.Length;
        if (endIdx > 0 && allLines[endIdx - 1] == "") endIdx--;

        if (endIdx > maxLines)
        {
            truncated = true;
            int startLine = endIdx - maxLines;
            return string.Join("\n", allLines, startLine, maxLines);
        }
        return string.Join("\n", allLines, 0, endIdx);
    }

    private static string ExtractXmlTag(string xml, string tagName)
    {
        var m = Regex.Match(xml, "<" + Regex.Escape(tagName) + ">([\\s\\S]*?)</" + Regex.Escape(tagName) + ">", RegexOptions.IgnoreCase);
        if (!m.Success) return "";
        return m.Groups[1].Value.Trim();
    }

    private static string FormatCrashContextXml(string crashXmlPath)
    {
        try
        {
            string xml;
            using (var fs = new FileStream(crashXmlPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var sr = new StreamReader(fs, Encoding.UTF8))
            {
                char[] buf = new char[524288];
                int n = sr.Read(buf, 0, buf.Length);
                xml = new string(buf, 0, n);
            }

            var sb = new StringBuilder();
            string[] fields = new string[]
            {
                "CrashType",
                "SecondsSinceStart",
                "GameStateName",
                "ErrorMessage",
                "GPUCrash.D3DDeviceRemovedReason",
                "RHI.RHIName",
                "RHI.AdapterName",
                "RHI.UserDriverVersion",
                "RHI.HasAftermathCrashDump",
                "RHI.DREDHasBreadcrumbData",
                "RHI.DREDHasPageFaultData"
            };
            foreach (string f in fields)
            {
                string v = ExtractXmlTag(xml, f);
                if (!string.IsNullOrEmpty(v))
                {
                    sb.AppendLine(f + ": " + v);
                }
            }

            string pCallStack = ExtractXmlTag(xml, "PCallStack");
            if (!string.IsNullOrEmpty(pCallStack))
            {
                sb.AppendLine();
                sb.AppendLine("--- PCallStack ---");
                sb.AppendLine(pCallStack);
            }

            // Find the crashed thread (<IsCrashed>true</IsCrashed>)
            var threadMatches = Regex.Matches(xml, "<Thread>([\\s\\S]*?)</Thread>", RegexOptions.IgnoreCase);
            foreach (Match tm in threadMatches)
            {
                string tXml = tm.Groups[1].Value;
                if (tXml.IndexOf("<IsCrashed>true</IsCrashed>", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    string tName = ExtractXmlTag(tXml, "ThreadName");
                    string tId = ExtractXmlTag(tXml, "ThreadID");
                    string tStack = ExtractXmlTag(tXml, "CallStack");
                    sb.AppendLine();
                    sb.AppendLine("--- Crashed Thread: " + tName + " (TID " + tId + ") ---");
                    sb.AppendLine(tStack);
                    break;
                }
            }

            if (sb.Length == 0)
            {
                return xml.Length > 12000 ? xml.Substring(0, 12000) : xml;
            }
            return sb.ToString();
        }
        catch (Exception ex)
        {
            return "(Could not parse CrashContext.runtime-xml: " + ex.Message + ")";
        }
    }

    private static string ReadCrashLogs(int maxLines, int maxBytes, out string pathDesc, out string updatedAt, out bool truncated)
    {
        truncated = false;
        updatedAt = DateTime.UtcNow.ToString("o");
        pathDesc = "Windows Application Event Log + Unreal Saved\\Crashes";
        var sb = new StringBuilder();
        int maxEvents = Math.Min(Math.Max(maxLines / 5, 10), 40);
        int foundEvents = 0;

        string crashXml = FindLatestUnderSystemProfile("Crashes", "CrashContext.runtime-xml", true);
        if (!string.IsNullOrEmpty(crashXml) && File.Exists(crashXml))
        {
            var fi = new FileInfo(crashXml);
            updatedAt = fi.LastWriteTimeUtc.ToString("o");
            sb.AppendLine("=== Latest Unreal CrashContext (" + fi.LastWriteTimeUtc.ToString("s") + "Z) ===");
            sb.AppendLine("Path: " + crashXml);
            sb.AppendLine(FormatCrashContextXml(crashXml));
            sb.AppendLine();
        }

        sb.AppendLine("=== Windows Application Event Log (Recent Crash / Error Entries) ===");
        try
        {
            using (var evLog = new EventLog("Application"))
            {
                int total = evLog.Entries.Count;
                int scanned = 0;
                DateTime latestTs = DateTime.MinValue;
                for (int i = total - 1; i >= 0 && scanned < 2000 && foundEvents < maxEvents; i--)
                {
                    scanned++;
                    EventLogEntry entry;
                    try { entry = evLog.Entries[i]; }
                    catch { continue; }

                    if (entry.EntryType != EventLogEntryType.Error && entry.EntryType != EventLogEntryType.Warning)
                    {
                        continue;
                    }

                    string src = entry.Source ?? "";
                    if (src.Equals("google_metadata_script_runner", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    string msg = entry.Message ?? "";
                    bool relevant =
                        src.Equals("Application Error", StringComparison.OrdinalIgnoreCase) ||
                        src.Equals("Windows Error Reporting", StringComparison.OrdinalIgnoreCase) ||
                        src.Equals(".NET Runtime", StringComparison.OrdinalIgnoreCase) ||
                        msg.IndexOf("Unreal", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        msg.IndexOf("Shipping.exe", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        msg.IndexOf("PixelStreaming", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        msg.IndexOf("nvwgf", StringComparison.OrdinalIgnoreCase) >= 0 ||
                        msg.IndexOf("nvEncode", StringComparison.OrdinalIgnoreCase) >= 0;

                    if (!relevant) continue;

                    DateTime utc = entry.TimeGenerated.ToUniversalTime();
                    if (utc > latestTs) latestTs = utc;
                    long eventId = entry.InstanceId & 0xFFFF;
                    sb.AppendLine("[" + utc.ToString("s") + "Z] [" + entry.EntryType + "] " + src + " (EventID " + eventId + ")");
                    sb.AppendLine(msg.Trim());
                    sb.AppendLine("---");
                    foundEvents++;
                }
                if (latestTs > DateTime.MinValue && string.IsNullOrEmpty(crashXml))
                {
                    updatedAt = latestTs.ToString("o");
                }
            }
        }
        catch (Exception ex)
        {
            sb.AppendLine("(Could not read Windows Application Event Log: " + ex.Message + ")");
        }

        if (foundEvents == 0)
        {
            sb.AppendLine("(No recent application crash entries found in the last 2000 Application log events.)");
        }

        string result = sb.ToString();
        if (result.Length > maxBytes)
        {
            truncated = true;
            result = result.Substring(0, maxBytes);
        }
        return result;
    }

    private string BuildLogsJson(string source, int lines, out int statusCode)
    {
        statusCode = 200;
        string normalized = string.IsNullOrWhiteSpace(source) ? "runner" : source.Trim().ToLowerInvariant();
        if (lines < 1) lines = 200;
        if (lines > 1000) lines = 1000;
        const int maxBytes = 262144;

        string runnerPath = Path.Combine(_baseDir, "logs", "unreal-runner.log");
        string stderrPath = Path.Combine(_baseDir, "logs", "unreal-stderr.log");
        string stderrRunPath = Path.Combine(_baseDir, "logs", "unreal-stderr.run.log");
        if (!File.Exists(stderrPath) && File.Exists(stderrRunPath)) stderrPath = stderrRunPath;
        string bridgePath = _logFile;
        string launcherPath = Path.Combine(_baseDir, "logs", "launcher.log");
        string bootstrapPath = Path.Combine(_baseDir, "logs", "bootstrap.log");
        string unrealLogPath = FindLatestUnderSystemProfile("Logs", "*.log", false);

        var sources = new object[]
        {
            new { id = "runner", label = "Runner", available = File.Exists(runnerPath) },
            new { id = "crashes", label = "Crashes", available = true },
            new { id = "stderr", label = "Stderr", available = File.Exists(stderrPath) },
            new { id = "bridge", label = "Bridge", available = File.Exists(bridgePath) },
            new { id = "launcher", label = "Launcher", available = File.Exists(launcherPath) },
            new { id = "bootstrap", label = "Bootstrap", available = File.Exists(bootstrapPath) },
            new { id = "unreal", label = "Unreal", available = !string.IsNullOrEmpty(unrealLogPath) && File.Exists(unrealLogPath) }
        };

        var serializer = new JavaScriptSerializer();
        serializer.MaxJsonLength = 4 * 1024 * 1024;

        string path = null;
        string content = "";
        bool truncated = false;
        long sizeBytes = 0;
        string updatedAt = "";
        bool exists = false;

        if (normalized == "crashes")
        {
            content = ReadCrashLogs(lines, maxBytes, out path, out updatedAt, out truncated);
            sizeBytes = Encoding.UTF8.GetByteCount(content);
            exists = true;
        }
        else
        {
            if (normalized == "runner") path = runnerPath;
            else if (normalized == "stderr") path = stderrPath;
            else if (normalized == "bridge") path = bridgePath;
            else if (normalized == "launcher") path = launcherPath;
            else if (normalized == "bootstrap") path = bootstrapPath;
            else if (normalized == "unreal") path = unrealLogPath ?? "";
            else
            {
                statusCode = 400;
                return serializer.Serialize(new
                {
                    ok = false,
                    error = "Invalid log source. Allowed: runner, crashes, stderr, bridge, launcher, bootstrap, unreal.",
                    sources = sources
                });
            }

            exists = !string.IsNullOrEmpty(path) && File.Exists(path);
            if (exists)
            {
                content = ReadTailOfFile(path, lines, maxBytes, out truncated, out sizeBytes, out updatedAt);
            }
        }

        return serializer.Serialize(new
        {
            ok = true,
            nodeKey = _nodeKey,
            source = normalized,
            path = path ?? "",
            exists = exists,
            lines = lines,
            truncated = truncated,
            sizeBytes = sizeBytes,
            updatedAt = updatedAt,
            content = content,
            sources = sources
        });
    }

    private bool TriggerGameSwitch(string body, out string busyError)
    {
        busyError = null;
        var req = _json.Deserialize<Dictionary<string, object>>(body);
        string gameId = req.ContainsKey("gameId") && req["gameId"] != null ? req["gameId"].ToString() : "";
        string gcsUri = req.ContainsKey("gcsUri") && req["gcsUri"] != null ? req["gcsUri"].ToString() : "";
        string streamerId = req.ContainsKey("streamerId") && req["streamerId"] != null ? req["streamerId"].ToString() : "";
        string resolution = req.ContainsKey("resolution") && req["resolution"] != null ? req["resolution"].ToString() : "1920x1080";
        string codec = req.ContainsKey("codec") && req["codec"] != null ? req["codec"].ToString() : "AV1";
        string extraArgs = req.ContainsKey("extraArgs") && req["extraArgs"] != null ? req["extraArgs"].ToString() : "";
        bool skipRestartIfUnchanged = req.ContainsKey("skipRestartIfUnchanged") && req["skipRestartIfUnchanged"] is bool && (bool)req["skipRestartIfUnchanged"];

        if (string.IsNullOrWhiteSpace(gameId) || string.IsNullOrWhiteSpace(gcsUri))
        {
            throw new ArgumentException("gameId and gcsUri are required");
        }

        if (string.IsNullOrWhiteSpace(streamerId))
        {
            streamerId = string.IsNullOrEmpty(_nodeKey) ? gameId : gameId + "--" + _nodeKey;
        }

        string extraArgsB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(extraArgs));

        var psi = new ProcessStartInfo();
        psi.FileName = "powershell.exe";
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.Arguments = string.Format(
            "-NoProfile -ExecutionPolicy Bypass -File \"{0}\" -GameId \"{1}\" -GcsUri \"{2}\" -StreamerId \"{3}\" -NodeKey \"{4}\" -Resolution \"{5}\" -Codec \"{6}\" -ExtraArgsB64 \"{7}\" -BaseDir \"{8}\" -AllowedBucket \"{9}\"{10}",
            _launchScript,
            gameId.Replace("\"", ""),
            gcsUri.Replace("\"", ""),
            streamerId.Replace("\"", ""),
            _nodeKey.Replace("\"", ""),
            resolution.Replace("\"", ""),
            codec.Replace("\"", ""),
            extraArgsB64,
            _baseDir.Replace("\"", ""),
            _allowedBucket.Replace("\"", ""),
            skipRestartIfUnchanged ? " -SkipRestartIfUnchanged" : ""
        );

        lock (_lock)
        {
            if (_activeLaunchProc != null)
            {
                bool stillRunning = false;
                try { stillRunning = !_activeLaunchProc.HasExited; }
                catch { stillRunning = false; }
                if (stillRunning)
                {
                    busyError = "A build switch or GCS sync is already in progress on this GPU VM.";
                    return false;
                }
            }
            _activeLaunchProc = Process.Start(psi);
        }
        Log("Triggered build " + (skipRestartIfUnchanged ? "sync" : "switch") + " to " + gameId + " as streamer " + streamerId + " at " + resolution + " (" + gcsUri + ")");
        return true;
    }

    private async Task HandleVpcRequestAsync(HttpListenerContext ctx)
    {
        try
        {
            if (!IsAuthorized(ctx.Request))
            {
                ctx.Response.StatusCode = 401;
                ctx.Response.Close();
                return;
            }

            string path = ctx.Request.Url.AbsolutePath;

            if (path == "/bridge" && ctx.Request.IsWebSocketRequest)
            {
                var wsCtx = await ctx.AcceptWebSocketAsync(null).ConfigureAwait(false);
                WebSocket old;
                lock (_lock)
                {
                    old = _cloudRunWs;
                    _cloudRunWs = wsCtx.WebSocket;
                }
                if (old != null) SafeAbort(old);
                Log("Cloud Run Wilbur bridge connected");
                SignalPairChanged();
                return;
            }

            if (path == "/status" && ctx.Request.HttpMethod == "GET")
            {
                byte[] bytes = Encoding.UTF8.GetBytes(BuildStatusJson());
                ctx.Response.ContentType = "application/json";
                ctx.Response.StatusCode = 200;
                ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
                ctx.Response.Close();
                return;
            }

            if (path == "/logs" && ctx.Request.HttpMethod == "GET")
            {
                string source = ctx.Request.QueryString["source"] ?? "runner";
                int lines = 200;
                int parsedLines;
                if (int.TryParse(ctx.Request.QueryString["lines"], out parsedLines))
                {
                    lines = parsedLines;
                }
                int logsStatus;
                string logsJson = BuildLogsJson(source, lines, out logsStatus);
                byte[] bytes = Encoding.UTF8.GetBytes(logsJson);
                ctx.Response.ContentType = "application/json";
                ctx.Response.StatusCode = logsStatus;
                ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
                ctx.Response.Close();
                return;
            }

            if (path == "/switch" && ctx.Request.HttpMethod == "POST")
            {
                string body;
                using (var reader = new StreamReader(ctx.Request.InputStream, Encoding.UTF8))
                {
                    body = reader.ReadToEnd();
                }
                string busyError;
                if (!TriggerGameSwitch(body, out busyError))
                {
                    byte[] conflict = Encoding.UTF8.GetBytes(_json.Serialize(new { ok = false, error = busyError }));
                    ctx.Response.ContentType = "application/json";
                    ctx.Response.StatusCode = 409;
                    ctx.Response.OutputStream.Write(conflict, 0, conflict.Length);
                    ctx.Response.Close();
                    return;
                }
                byte[] ok = Encoding.UTF8.GetBytes("{\"ok\":true}");
                ctx.Response.ContentType = "application/json";
                ctx.Response.StatusCode = 202;
                ctx.Response.OutputStream.Write(ok, 0, ok.Length);
                ctx.Response.Close();
                return;
            }

            ctx.Response.StatusCode = 404;
            ctx.Response.Close();
        }
        catch (Exception ex)
        {
            Log("VPC request error: " + ex.Message);
            try
            {
                byte[] err = Encoding.UTF8.GetBytes(ex.Message);
                ctx.Response.StatusCode = 400;
                ctx.Response.OutputStream.Write(err, 0, err.Length);
                ctx.Response.Close();
            }
            catch { }
        }
    }

    private async Task ListenVpcAsync()
    {
        var listener = new HttpListener();
        listener.Prefixes.Add("http://+:" + _vpcPort + "/");
        listener.Start();
        Log("Listening for Cloud Run Direct VPC Egress on http://+:" + _vpcPort + "/");

        while (true)
        {
            HttpListenerContext ctx = await listener.GetContextAsync().ConfigureAwait(false);
            ThreadPool.QueueUserWorkItem(delegate { HandleVpcRequestAsync(ctx).ContinueWith(t => { if (t.Exception != null) Log("Unhandled VPC task error: " + t.Exception.Flatten().Message); }, TaskContinuationOptions.OnlyOnFaulted); });
        }
    }

    public void RunForever()
    {
        Task.Run(() => RunBridgePumpLoop());
        Task.Run(() => ListenUnrealAsync());
        ListenVpcAsync().GetAwaiter().GetResult();
    }
}
'@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies @('System.Web.Extensions')
Log-Bridge 'Compiled PixelStreamingVpcBridge; starting listener loop.'
$bridge = New-Object PixelStreamingVpcBridge($BaseDir, $AllowedBucket, $NodeKey, $PoolName, $token, $LocalUnrealPort, $VpcBridgePort, $LaunchScript, $LogFile)
$bridge.RunForever()
