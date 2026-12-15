# Start the Caco server in background and wait until it is ready
Set-Location $PSScriptRoot

# Prevent agents from killing their own server
if ($env:CACO_SESSION) {
    Write-Host "ERROR: Don't run start.ps1 from inside Caco - use the restart_server tool"
    exit 1
}

# Port configuration: CACO_PORT -> PORT -> 53000. The server may bind one of
# the next ports if this one is unavailable; the lock records the port it used.
if ($env:CACO_PORT) { $Port = $env:CACO_PORT }
elseif ($env:PORT) { $Port = $env:PORT }
else { $Port = 53000 }
$env:PORT = $Port
# Host configuration: CACO_HOST -> 127.0.0.1 (localhost only)
if (-not $env:CACO_HOST) { $env:CACO_HOST = '127.0.0.1' }

# The server's single-instance lock (src/server-lock.ts SERVER_LOCK_PATH). It
# names the running server's pid and, once ready, the URL it is serving.
$LockPath = Join-Path $env:USERPROFILE ".copilot\caco-server.lock"

# Windows Defender scans every node_modules file on a cold start, which can
# take well past 10 s. CACO_START_TIMEOUT_SEC raises the wait further if needed.
$StartTimeoutSec = 30
if ($env:CACO_START_TIMEOUT_SEC -match '^\d+$' -and [int]$env:CACO_START_TIMEOUT_SEC -gt 0) {
    $StartTimeoutSec = [int]$env:CACO_START_TIMEOUT_SEC
}

Write-Host "Starting Caco (requested http://$($env:CACO_HOST):$Port); log: server.log"
Write-Host "  A first start after install or reboot can take a while (Defender scans node_modules)."

# Stop any existing server first. If it won't stop, launching another would put
# two servers on one session state. LASTEXITCODE is global and may hold a stale
# value from an earlier command, so reset it and read it explicitly.
$global:LASTEXITCODE = 0
& .\stop.ps1 2>$null
if ($global:LASTEXITCODE) {
    Write-Host "[FAIL] Could not stop the running Caco; not starting another"
    exit 1
}

# Preserve the previous run's log before it gets overwritten below.
# Crashes often leave their stack trace in server.log; overwriting it
# on restart destroys post-mortem evidence. Archive into logs/ with a
# timestamp. Keep the most recent 20 archives.
if (Test-Path "server.log") {
    $logDir = Join-Path $PSScriptRoot "logs"
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    Move-Item -LiteralPath "server.log" -Destination (Join-Path $logDir "server-$stamp.log") -Force -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $logDir -Filter "server-*.log" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -Skip 20 |
        Remove-Item -Force -ErrorAction SilentlyContinue
}

# Write startup facts to server.log BEFORE node runs, so a launch that hangs or
# dies before Caco prints anything still leaves evidence (an empty log after an
# autostart was undiagnosable). This script's own verdict is appended at the end
# for the same reason: under the hidden autostart nobody sees Write-Host.
function Write-StartLog([string]$msg) {
    $line = "[start.ps1 $((Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz'))] $msg"
    Add-Content -LiteralPath "server.log" -Value $line -ErrorAction SilentlyContinue
}

# Launch node directly (the same command restart_server uses), not through npx:
# npx adds an npm layer that can stall at boot (registry/config lookups).
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    Write-StartLog "node not found on PATH"
    Write-Host "[FAIL] node not found on PATH"
    exit 1
}
Set-Content -LiteralPath "server.log" -Value "" -NoNewline

# The ready line in the lock is written by the server once it is listening.
# PowerShell 7 parses the timestamp to a DateTime; 5.1 leaves a string.
function Get-ReadyUrl([DateTime]$since) {
    if (-not (Test-Path $LockPath)) { return $null }
    try { $lock = Get-Content $LockPath -Raw | ConvertFrom-Json } catch { return $null }
    if ($lock.state -ne 'ready' -or -not $lock.url) { return $null }
    $started = ([DateTime]$lock.startedAt).ToUniversalTime()
    if ($started -lt $since.AddSeconds(-1)) { return $null }
    return $lock.url
}

# Echo server.log lines not shown yet, so startup progress appears live. The
# ready line is left out: this script prints the final URL itself.
$script:seen = 0
function Show-NewLog {
    if (-not (Test-Path "server.log")) { return }
    $lines = @(Get-Content "server.log" -ErrorAction SilentlyContinue)
    if ($lines.Count -gt $script:seen) {
        $lines[$script:seen..($lines.Count - 1)] |
            Where-Object { $_ -notmatch '^(npm notice|Caco ready:)' } |
            ForEach-Object { Write-Host "  $_" }
        $script:seen = $lines.Count
    }
}

# Two attempts. A cold start can run past the timeout while Defender scans
# node_modules; by the second attempt the scan is done and files are cached.
$MaxAttempts = 2
for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    Write-StartLog "launching (attempt $attempt of $MaxAttempts): $node --import tsx server.ts (cwd $PSScriptRoot, port $Port, timeout ${StartTimeoutSec}s)"

    $launchedAt = [DateTime]::UtcNow
    # Start via cmd.exe for the redirect. cmd.exe lives as long as node, so its exit
    # is the server's exit. Append, so the lines above survive.
    $proc = Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"`"$node`" --import tsx server.ts >> server.log 2>&1`"" `
        -WindowStyle Hidden -PassThru
    # Cache the handle now, or ExitCode can read as empty after the process exits.
    $null = $proc.Handle

    $url = $null
    for ($i = 0; $i -lt $StartTimeoutSec; $i++) {
        Start-Sleep -Seconds 1
        Show-NewLog
        $url = Get-ReadyUrl $launchedAt
        if ($url) { break }
        if ($proc.HasExited) { break }
    }

    if ($url) {
        Write-StartLog "ready: $url"
        Write-Host "[OK] Caco ready: $url"
        exit 0
    }

    if ($proc.HasExited) {
        # A crash is not a slow start; retrying would only repeat it.
        Show-NewLog
        $code = $proc.ExitCode
        Write-StartLog "node exited during startup (exit code $code)"
        Write-Host "[FAIL] Caco exited during startup (exit code $code); see server.log"
        if (-not $code) { $code = 1 }
        exit $code
    }

    # Not ready in time: stop what was launched so it can't become ready later,
    # behind a retry or a failure the user has already been told about.
    & taskkill.exe /PID $proc.Id /T /F 2>$null | Out-Null
    Show-NewLog
    Write-StartLog "not ready after ${StartTimeoutSec}s; stopped pid $($proc.Id)"
    if ($attempt -lt $MaxAttempts) {
        Write-Host "  Not ready after ${StartTimeoutSec}s; retrying once (a first start is often slowed by Defender)."
    }
}

Write-Host "[FAIL] Caco was not ready after $MaxAttempts attempts of ${StartTimeoutSec}s each and was stopped (set CACO_START_TIMEOUT_SEC to wait longer); see server.log"
exit 1
