# ============================================================================
# Private-VPC WebSocket Streamer Bridge & Game Switcher (Windows .NET 4.8)
# ============================================================================
# Bridges local Unreal Engine Pixel Streaming (ws://127.0.0.1:8888) to Wilbur
# running in Google Cloud Run via Direct VPC Egress (http://+:8890/bridge),
# authenticated with a shared Secret Manager Bearer token.
# Also serves authenticated GET /status and POST /switch for the Arcade UI.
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
        string switchingTo = "";
        string switchingStreamerId = "";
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
                    if (parsed.ContainsKey("switchingTo") && parsed["switchingTo"] != null) switchingTo = parsed["switchingTo"].ToString();
                    if (parsed.ContainsKey("switchingStreamerId") && parsed["switchingStreamerId"] != null) switchingStreamerId = parsed["switchingStreamerId"].ToString();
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
            switchingTo = switchingTo,
            switchingStreamerId = switchingStreamerId,
            statusMessage = statusMessage,
            statusUpdatedAt = statusUpdatedAt,
            launcherRunning = launcherRunning,
            gpuName = gpuName,
            unrealConnected = unrealConnected,
            bridgeConnected = bridgeConnected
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
        Log("Triggered build " + (skipRestartIfUnchanged ? "sync" : "switch") + " to " + gameId + " as streamer " + streamerId + " (" + gcsUri + ")");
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
