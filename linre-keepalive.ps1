param(
  [string]$Repo = '',
  [int]$IntervalSeconds = 10,
  [switch]$Once,
  [switch]$Status,
  [switch]$Stop,
  [switch]$StartGuiMinimized,
  [switch]$KeepGui,
  [switch]$NoTray,
  # -1 = 读取环境变量 IRMIA_MAX_OLD_SPACE_MB，未设置时默认 1024（与 runtime/node-memory.ts 同源）；0 = 不设上限
  [int]$NodeMaxOldSpaceMb = -1
)

$ErrorActionPreference = 'Continue'
try {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [Console]::OutputEncoding = $utf8NoBom
  $OutputEncoding = $utf8NoBom
} catch { }

if ([string]::IsNullOrEmpty($Repo)) { $Repo = $PSScriptRoot }
$Repo = (Resolve-Path -LiteralPath $Repo).Path
$NodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
$ServerJs = Join-Path $Repo 'dist\main.js'
$DataDir = Join-Path $Repo 'data'
$LogDir = Join-Path $DataDir 'logs'
$CfgPath = Join-Path $Repo 'config.json'
$PidPath = Join-Path $DataDir 'linre-keepalive.pid'
$LoopPidPath = Join-Path $DataDir 'linre-keepalive-loop.pid'
$Sentinel = Join-Path $DataDir 'linre-keepalive.off'

# 动态解析 GUI 可执行路径，绝不写死某台机器的用户名目录
function Resolve-GuiExe {
  $candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($env:IRMIA_GUI_EXE)) {
    $candidates += $env:IRMIA_GUI_EXE.Trim()
  }
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $candidates += (Join-Path $env:LOCALAPPDATA 'Irmia\Agent\gui\irmia_gui.exe')
  }
  $candidates += (Join-Path $Repo 'gui\build\windows\x64\runner\Release\irmia_gui.exe')
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $candidates[0]
}
$GuiExe = Resolve-GuiExe

# 与 src/runtime/node-memory.ts 同源：优先显式参数 → IRMIA_MAX_OLD_SPACE_MB → 缺省 1024
$ResolvedMaxOldSpaceMb = 1024
if ($NodeMaxOldSpaceMb -ge 0) {
  $ResolvedMaxOldSpaceMb = $NodeMaxOldSpaceMb
} else {
  $envMem = [string]$env:IRMIA_MAX_OLD_SPACE_MB
  if ($envMem.Trim() -match '^-?\d+$') {
    $ResolvedMaxOldSpaceMb = [int]$envMem.Trim()
  } else {
    $ResolvedMaxOldSpaceMb = 1024
  }
}

function Write-Log([string]$Message) {
  $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  try {
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    Add-Content -LiteralPath (Join-Path $DataDir 'linre-keepalive.log') -Value $line -Encoding UTF8
  } catch { }
  Write-Host $line
}

function Get-Port {
  $port = 7788
  try {
    if (Test-Path -LiteralPath $CfgPath) {
      $cfg = Get-Content -LiteralPath $CfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($cfg.web -and $cfg.web.port) { $port = [int]$cfg.web.port }
    }
  } catch { }
  return $port
}

function Test-PortOpen([int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $async = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne(400)) { return $false }
    $client.EndConnect($async)
    return $true
  } catch { return $false } finally { $client.Close() }
}

function Get-BackendProcesses {
  try {
    $targetKey = $ServerJs.Replace('/', '\').ToLowerInvariant()
    return @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop |
      Where-Object {
        $_.CommandLine -and $_.CommandLine.Replace('/', '\').ToLowerInvariant().Contains($targetKey)
      })
  } catch { return @() }
}

function Get-ExistingKeepaliveProcesses {
  try {
    $scriptKey = ([string]$PSCommandPath).Replace('/', '\').ToLowerInvariant()
    $repoKey = $Repo.Replace('/', '\').ToLowerInvariant()
    return @(Get-CimInstance Win32_Process -Filter "Name='pwsh.exe' OR Name='powershell.exe'" -ErrorAction Stop |
      Where-Object {
        $_.ProcessId -ne $PID -and
        $_.CommandLine -and
        $_.CommandLine.Replace('/', '\').ToLowerInvariant().Contains($scriptKey) -and
        ($_.CommandLine -notmatch '(?i)(?:^|\s)-(Stop|Status|Once)(?:\s|$)') -and
        (
          $_.CommandLine.Replace('/', '\').ToLowerInvariant().Contains($repoKey) -or
          $_.CommandLine -notmatch '(?i)(?:^|\s)-Repo(?:\s|$)'
        )
      })
  } catch { return @() }
}

function Stop-KeepalivePidFile([string]$FilePath) {
  if (-not (Test-Path -LiteralPath $FilePath)) { return }
  try {
    $raw = (Get-Content -LiteralPath $FilePath -Raw -ErrorAction SilentlyContinue)
    $value = if ($null -ne $raw) { $raw.Trim() } else { '' }
    if ($value -match '^\d+$') {
      $targetId = [int]$value
      if ($targetId -gt 0 -and $targetId -ne $PID) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$targetId" -ErrorAction SilentlyContinue
        if ($null -ne $proc -and $proc.CommandLine -and $proc.CommandLine.ToLowerInvariant().Contains('linre-keepalive.ps1')) {
          Stop-Process -Id $targetId -Force -ErrorAction SilentlyContinue
        }
      }
    }
  } catch { }
  Remove-Item -LiteralPath $FilePath -Force -ErrorAction SilentlyContinue
}

function Start-Backend([int]$Port) {
  if ([string]::IsNullOrEmpty($NodeExe) -or -not (Test-Path -LiteralPath $NodeExe)) {
    Write-Log '找不到 PATH 中的 node.exe，无法启动 Linre'
    return
  }
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $out = Join-Path $LogDir ("linre-$stamp.out.log")
  $err = Join-Path $LogDir ("linre-$stamp.err.log")
  $argList = @()
  if ($ResolvedMaxOldSpaceMb -gt 0) { $argList += ('--max-old-space-size=' + $ResolvedMaxOldSpaceMb) }
  $argList += $ServerJs
  $env:IRMIA_DATA_DIR = $DataDir
  $env:IRMIA_WEB_PORT = "$Port"
  try {
    $process = Start-Process -FilePath $NodeExe -ArgumentList $argList -WorkingDirectory $Repo -WindowStyle Hidden `
      -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
    Write-Log ("Linre 后端已启动：pid={0}，端口={1}，老生代上限={2}MB，日志={3}" -f $process.Id, $Port, $ResolvedMaxOldSpaceMb, $out)
  } catch {
    Write-Log ("启动 Linre 后端失败：{0}" -f $_.Exception.Message)
  }
}

if (-not ('GuiWin' -as [type])) {
  Add-Type @'
using System;
using System.Runtime.InteropServices;
public class GuiWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
}
'@ -ErrorAction SilentlyContinue
}

function Get-GuiProcesses {
  if ([string]::IsNullOrWhiteSpace($GuiExe)) { return @() }
  $full = [System.IO.Path]::GetFullPath($GuiExe)
  $leaf = [System.IO.Path]::GetFileNameWithoutExtension($full)
  return @(Get-Process -Name $leaf -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and ([System.IO.Path]::GetFullPath($_.Path) -ieq $full) } catch { $false }
  })
}

function Open-Gui {
  if ([string]::IsNullOrWhiteSpace($GuiExe) -or -not (Test-Path -LiteralPath $GuiExe)) {
    Write-Log ("GUI 不存在：{0}" -f $GuiExe)
    return
  }
  $procs = @(Get-GuiProcesses)
  if ($procs.Count -gt 0) {
    $ids = @{}
    foreach ($process in $procs) { $ids[[uint32]$process.Id] = $true }
    $script:guiWindow = [IntPtr]::Zero
    $cb = [GuiWin+EnumWindowsProc] {
      param($hWnd, $lParam)
      $owner = [uint32]0
      [void][GuiWin]::GetWindowThreadProcessId($hWnd, [ref]$owner)
      if ($ids.ContainsKey($owner) -and [GuiWin]::GetWindowTextLength($hWnd) -gt 0) {
        $script:guiWindow = $hWnd
        return $false
      }
      return $true
    }
    [void][GuiWin]::EnumWindows($cb, [IntPtr]::Zero)
    if ($script:guiWindow -ne [IntPtr]::Zero) {
      [void][GuiWin]::ShowWindow($script:guiWindow, 9)
      [void][GuiWin]::SetForegroundWindow($script:guiWindow)
      Write-Log '已唤醒已有界面窗口'
      return
    }
    foreach ($process in $procs) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
    Write-Log '界面进程在但没有窗口，已清掉准备重开'
    Start-Sleep -Milliseconds 800
  }
  try {
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $GuiExe
    $startInfo.WorkingDirectory = Split-Path -Parent $GuiExe
    $startInfo.UseShellExecute = $true
    [System.Diagnostics.Process]::Start($startInfo) | Out-Null
    Write-Log 'Linre GUI 已拉起'
  } catch { Write-Log ("启动 Linre GUI 失败：{0}" -f $_.Exception.Message) }
}

function Invoke-LoopTick {
  if (Test-Path -LiteralPath $Sentinel) { return }
  $port = Get-Port
  if (Test-PortOpen $port) {
    $script:lastStart = $null
  } elseif ($null -eq $script:lastStart -or ((Get-Date) - $script:lastStart).TotalSeconds -ge 90) {
    $script:lastStart = Get-Date
    Start-Backend $port
  }
  if ($KeepGui -and (Test-PortOpen $port)) {
    if ((Get-GuiProcesses).Count -eq 0) { Open-Gui }
  }
}

if ($Status) {
  $port = Get-Port
  $portState = if (Test-PortOpen $port) { '监听中' } else { '未监听' }
  $backendIds = ((Get-BackendProcesses | ForEach-Object ProcessId) -join ',')
  $guiProcs = @(Get-GuiProcesses)
  $guiState = if ($guiProcs.Count -eq 0) { '未运行' } else { "$($guiProcs.Count) 个进程，主窗口句柄 $($guiProcs[0].MainWindowHandle)" }
  $sentinelState = if (Test-Path -LiteralPath $Sentinel) { '已暂停' } else { '未暂停' }
  $trayState = if (Test-Path -LiteralPath $PidPath) { '在' } else { '不在' }
  $loopState = if (Test-Path -LiteralPath $LoopPidPath) { '在' } else { '不在' }
  Write-Host ("Linre repo: {0}`n端口: {1}（{2}）`n后端: {3}`n界面: {4}`n托盘: {5}`n无托盘循环: {6}`n哨兵: {7}" -f `
    $Repo, $port, $portState, $backendIds, $guiState, $trayState, $loopState, $sentinelState)
  exit 0
}

if ($Stop) {
  Stop-KeepalivePidFile $PidPath
  Stop-KeepalivePidFile $LoopPidPath
  foreach ($kp in @(Get-ExistingKeepaliveProcesses)) {
    Stop-Process -Id ([int]$kp.ProcessId) -Force -ErrorAction SilentlyContinue
  }
  foreach ($process in @(Get-BackendProcesses)) {
    Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction SilentlyContinue
  }
  Write-Log 'Linre 后端与保活已停止'
  exit 0
}

if (Test-Path -LiteralPath $Sentinel) { Write-Log '检测到 linre-keepalive.off，保活暂停'; exit 0 }

if ($Once) {
  $port = Get-Port
  if (-not (Test-PortOpen $port)) { Start-Backend $port; Start-Sleep -Seconds 5 }
  if ($KeepGui) { Open-Gui }
  exit 0
}

# 单实例防多开：已有同仓库保活实例在跑则直接退出，不叠加双份托盘/循环
$existingKeepalive = @(Get-ExistingKeepaliveProcesses)
if ($existingKeepalive.Count -gt 0) {
  $existingIds = ($existingKeepalive | ForEach-Object ProcessId) -join ','
  Write-Log ("已有 Linre 保活实例在运行（pid={0}），本次退出避免重复启动" -f $existingIds)
  exit 0
}

$script:lastStart = $null

if ($NoTray) {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  Set-Content -LiteralPath $LoopPidPath -Value $PID -Encoding UTF8
  try {
    while ($true) {
      Start-Sleep -Seconds ([Math]::Max(2, $IntervalSeconds))
      Invoke-LoopTick
    }
  } finally {
    Remove-Item -LiteralPath $LoopPidPath -Force -ErrorAction SilentlyContinue
  }
}

$current = [Threading.Thread]::CurrentThread.GetApartmentState()
if ($current -ne [Threading.ApartmentState]::STA) {
  $pwshExe = (Get-Command pwsh.exe -ErrorAction SilentlyContinue).Source
  if (-not [string]::IsNullOrEmpty($pwshExe)) {
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden',
      '-File', $PSCommandPath, '-Repo', $Repo, '-IntervalSeconds', $IntervalSeconds,
      '-NodeMaxOldSpaceMb', $ResolvedMaxOldSpaceMb)
    if ($StartGuiMinimized) { $argList += '-StartGuiMinimized' }
    if ($KeepGui) { $argList += '-KeepGui' }
    Start-Process -FilePath $pwshExe -ArgumentList $argList -WindowStyle Hidden
    exit 0
  }
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
Set-Content -LiteralPath $PidPath -Value $PID -Encoding UTF8

if (-not (Test-PortOpen (Get-Port))) { Start-Backend (Get-Port) }
if ($KeepGui -and (Get-GuiProcesses).Count -eq 0) { Open-Gui }

try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing

  $notify = New-Object System.Windows.Forms.NotifyIcon
  if (-not [string]::IsNullOrWhiteSpace($GuiExe) -and (Test-Path -LiteralPath $GuiExe)) {
    try { $notify.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon($GuiExe) } catch { }
  }
  if ($null -eq $notify.Icon) { $notify.Icon = [System.Drawing.SystemIcons]::Application }
  $notify.Text = 'Linre 后端'
  $notify.Visible = $true

  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $openItem = $menu.Items.Add('打开界面')
  $openItem.add_Click({ Open-Gui })
  $restartItem = $menu.Items.Add('重启后端')
  $restartItem.add_Click({
    foreach ($process in @(Get-BackendProcesses)) { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue }
  })
  $logItem = $menu.Items.Add('打开日志')
  $logItem.add_Click({ try { Start-Process -FilePath explorer.exe -ArgumentList $LogDir } catch { } })
  [void]$menu.Items.Add('-')
  $quitItem = $menu.Items.Add('退出保活')
  $quitItem.add_Click({
    try { $script:notify.Visible = $false } catch { }
    try { $script:context.ExitThread() } catch { }
  })
  $notify.ContextMenuStrip = $menu
  $notify.add_DoubleClick({ Open-Gui })

  $context = New-Object System.Windows.Forms.ApplicationContext
  $script:context = $context
  $script:notify = $notify

  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = [Math]::Max(5000, $IntervalSeconds * 1000)
  $timer.add_Tick({
    # 哨兵文件在场 ⇒ 暂停拉起后端，只更新托盘文案
    if (Test-Path -LiteralPath $Sentinel) {
      if ($null -ne $script:notify) {
        try { $script:notify.Text = 'Linre 后端：已暂停' } catch { }
      }
      return
    }
    $port = Get-Port
    $portOpen = Test-PortOpen $port
    if (-not $portOpen) {
      if ($null -eq $script:lastStart -or ((Get-Date) - $script:lastStart).TotalSeconds -ge 90) {
        $script:lastStart = Get-Date
        Start-Backend $port
      }
    } else {
      $script:lastStart = $null
    }
    if ($null -ne $script:notify) {
      $label = if ($portOpen) { 'Linre 后端：在线' } else { 'Linre 后端：正在启动' }
      try { $script:notify.Text = $label } catch { }
    }
  })
  $timer.Start()
  $script:timer = $timer

  Write-Log ('托盘已就位：pid={0}，双击打开界面，右键可重启后端或退出保活' -f $PID)
  [System.Windows.Forms.Application]::Run($context)

  $script:timer.Stop()
  Remove-Item -LiteralPath $PidPath -Force -ErrorAction SilentlyContinue
  try { $notify.Dispose() } catch { }
  Write-Log '托盘已退出'
  exit 0
} catch {
  Remove-Item -LiteralPath $PidPath -Force -ErrorAction SilentlyContinue
  Write-Log ("托盘创建失败，退回无图标常驻：{0}" -f $_.Exception.Message)
  Set-Content -LiteralPath $LoopPidPath -Value $PID -Encoding UTF8
  try {
    while ($true) {
      Start-Sleep -Seconds ([Math]::Max(2, $IntervalSeconds))
      Invoke-LoopTick
    }
  } finally {
    Remove-Item -LiteralPath $LoopPidPath -Force -ErrorAction SilentlyContinue
  }
}
