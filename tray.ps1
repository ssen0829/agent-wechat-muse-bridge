param([switch]$Check, [switch]$General)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Set-Location -LiteralPath $PSScriptRoot
$node = (Get-Command node.exe).Source
if ($Check) { & $node --check bridge.mjs; exit $LASTEXITCODE }
$mode = if ($General) { 'General' } else { 'Family' }
$config = if ($General) { '.env.general' } else { '.env' }
if ($General -and !(Test-Path -LiteralPath $config)) {
    [void][Windows.Forms.MessageBox]::Show('Create .env.general from .env.general.example, then add the second account and its group/session map.')
    exit 1
}

$mutex = New-Object System.Threading.Mutex($false, ('Local\AgentWechatMuse' + $mode + 'Tray'))
if (!$mutex.WaitOne(0)) { $mutex.Dispose(); exit }
$logs = Join-Path $PSScriptRoot $(if ($General) { 'tray-logs-general' } else { 'tray-logs' })
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$env:BRIDGE_STOP_FILE = Join-Path $logs ('stop-' + $PID)
$script:bridge = $null
$script:stopping = $false
$script:restartAttempts = 0
$script:nextRestartAt = [DateTime]::MinValue
$script:startedAt = [DateTime]::MinValue
$script:lastDailyRestartDate = (Get-Date).ToString('yyyy-MM-dd')
function Start-Bridge {
    $script:stopping = $false
    $script:nextRestartAt = [DateTime]::MinValue
    $script:startedAt = Get-Date
    $arguments = if ($General) { @('--env-file-if-exists=.env.general','bridge.mjs','--general') } else { @('--env-file-if-exists=.env','bridge.mjs') }
    $script:bridge = Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logs 'bridge.log') -RedirectStandardError (Join-Path $logs 'bridge-error.log')
}
function Stop-Bridge {
    $script:stopping = $true
    $script:nextRestartAt = [DateTime]::MinValue
    $script:restartAttempts = 0
    if ($script:bridge -and !$script:bridge.HasExited) {
        New-Item -ItemType File -Force -Path $env:BRIDGE_STOP_FILE | Out-Null
        if (!$script:bridge.WaitForExit(15000)) { throw 'The bridge is still shutting down. Try again shortly.' }
    }
    if (Test-Path -LiteralPath $env:BRIDGE_STOP_FILE) { Remove-Item -LiteralPath $env:BRIDGE_STOP_FILE }
    if ($script:bridge) { $script:bridge.Dispose(); $script:bridge = $null }
}

$tray = New-Object System.Windows.Forms.NotifyIcon
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$tray.Icon = [System.Drawing.SystemIcons]::Application
$tray.Text = 'WeChat Muse ' + $mode + ' Bridge'
$tray.ContextMenuStrip = $menu
$null = $menu.Items.Add('Open logs', $null, { Start-Process explorer.exe -ArgumentList ('"' + $logs + '"') })
$null = $menu.Items.Add('Restart bridge', $null, {
    try { Stop-Bridge; Start-Bridge } catch { [void][Windows.Forms.MessageBox]::Show($_.Exception.Message) }
})
$null = $menu.Items.Add('Exit', $null, {
    try { Stop-Bridge; [Windows.Forms.Application]::ExitThread() } catch { [void][Windows.Forms.MessageBox]::Show($_.Exception.Message) }
})
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
    $now = Get-Date
    if ($script:bridge -and !$script:bridge.HasExited) {
        if ($script:restartAttempts -gt 0 -and ($now - $script:startedAt).TotalSeconds -ge 60) {
            $script:restartAttempts = 0
        }
        $today = $now.ToString('yyyy-MM-dd')
        if ($now.Hour -eq 4 -and $today -ne $script:lastDailyRestartDate) {
            $script:lastDailyRestartDate = $today
            try {
                Stop-Bridge
                Start-Bridge
                $tray.Text = 'WeChat Muse ' + $mode + ' - daily restarted'
                return
            } catch {
                $tray.Text = 'WeChat Muse ' + $mode + ' - daily restart failed'
                return
            }
        }
        $tray.Text = 'WeChat Muse ' + $mode + ' - running'
        return
    }
    if ($script:stopping) {
        $tray.Text = 'WeChat Muse ' + $mode + ' - stopped'
        return
    }
    if ($script:nextRestartAt -eq [DateTime]::MinValue) {
        $delaySec = [Math]::Min(5 * [Math]::Pow(2, $script:restartAttempts), 60)
        $script:restartAttempts++
        $script:nextRestartAt = $now.AddSeconds($delaySec)
        $tray.Text = "WeChat Muse $mode - retry in ${delaySec}s"
    } elseif ($now -ge $script:nextRestartAt) {
        try {
            if ($script:bridge) { $script:bridge.Dispose(); $script:bridge = $null }
            Start-Bridge
            $tray.Text = 'WeChat Muse ' + $mode + ' - restarted'
        } catch {
            $script:nextRestartAt = $now.AddSeconds(30)
            $tray.Text = 'WeChat Muse ' + $mode + ' - retry failed'
        }
    }
})
try {
    Start-Bridge
    $tray.Visible = $true
    $timer.Start()
    [Windows.Forms.Application]::Run()
} finally {
    $timer.Dispose()
    $tray.Visible = $false
    $tray.Dispose()
    $menu.Dispose()
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
