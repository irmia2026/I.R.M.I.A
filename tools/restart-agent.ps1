# Irmia / Linre Agent — 重启脚本（开发仓库路径：repo-script）
#
# 契约对齐：
#   1. 与 src/web/server.ts 的 POST /api/commands/restart 参数全集对齐：
#      -Repo / -NodeExe / -NodeEntry / -OutLog / -ErrLog / -TraceLog / -ScriptLog /
#      -ExitCodeFile / -GuiExe / -GuiArgs / -GuiLog / -GuiOnly / -DelaySeconds /
#      -WaitSeconds / -PortWaitSeconds / -Port / -ProbeHost / -KillMatch / -DryRun /
#      -NodeMaxOldSpaceMb
#   2. 与 runtime/node-memory.ts 同源：读取 IRMIA_MAX_OLD_SPACE_MB，缺省 1024（0/负数不传上限）。
#   3. 主进程判据默认按安装根锚定（绝不跨目录误杀其他实例，也绝不触碰 SnowLuma 协议端）。
#   4. 界面按可执行全路径匹配，绝不按进程名误杀备用安装；界面拉起走 Start-Process -PassThru，
#      与 -ScriptLog 同文件时触发重定向闸门，避免覆盖脚本自身留痕。
#   5. 固定三行机器可读留痕：[回执] / [实例] / [结束]（UTF-8，结束行有且仅有一条）。

param(
  [string]$Repo = '',
  [string]$NodeExe = '',
  [string]$NodeEntry = '',
  [string]$OutLog = '',
  [string]$ErrLog = '',
  [string]$TraceLog = '',
  [string]$ScriptLog = '',
  [string]$ExitCodeFile = '',
  [string]$KillMatch = '',
  [switch]$DryRun,
  [string]$GuiExe = '',
  [string]$GuiArgs = '',
  [string]$GuiLog = '',
  [switch]$GuiOnly,
  [int]$DelaySeconds = 2,
  [int]$WaitSeconds = 20,
  [int]$PortWaitSeconds = 30,
  [int]$Port = 0,
  [string]$ProbeHost = '127.0.0.1',
  # -1 = 读取环境变量 IRMIA_MAX_OLD_SPACE_MB，未设置时默认 1024；0 = 不加 --max-old-space-size
  [int]$NodeMaxOldSpaceMb = -1
)

$ErrorActionPreference = 'Continue'
try {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [Console]::OutputEncoding = $utf8NoBom
  $OutputEncoding = $utf8NoBom
} catch { }

# ── 默认值推导 ────────────────────────────────────────────────────────────────
if ($Repo -eq '') {
  if ([string]::IsNullOrEmpty($PSScriptRoot)) { throw '无法从脚本位置推断项目根：请显式传 -Repo <项目根>' }
  $Repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
} else {
  $Repo = [System.IO.Path]::GetFullPath($Repo)
}

if ($NodeExe -eq '') {
  $bundledNode = Join-Path $Repo 'runtime\node\node.exe'
  if (Test-Path -LiteralPath $bundledNode) {
    $NodeExe = $bundledNode
  } else {
    $found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
    if ($null -ne $found) { $NodeExe = $found.Source }
  }
}

if ($NodeEntry -eq '') {
  $NodeEntry = Join-Path $Repo 'dist\main.js'
} elseif (-not [System.IO.Path]::IsPathRooted($NodeEntry)) {
  $NodeEntry = [System.IO.Path]::GetFullPath((Join-Path $Repo $NodeEntry))
} else {
  $NodeEntry = [System.IO.Path]::GetFullPath($NodeEntry)
}

$dataDir = Join-Path $Repo 'data'
$logDir = Join-Path $dataDir 'logs'
if (-not $DryRun) {
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
}
if ($OutLog -eq '') { $OutLog = Join-Path $logDir 'agent-console.out.log' }
if ($ErrLog -eq '') { $ErrLog = Join-Path $logDir 'agent-console.err.log' }
if ($TraceLog -eq '') { $TraceLog = Join-Path $dataDir 'restart-trace.log' }

# 老生代内存上限（与 src/runtime/node-memory.ts 同源：IRMIA_MAX_OLD_SPACE_MB，缺省 1024）
$resolvedMaxOldSpaceMb = 1024
if ($NodeMaxOldSpaceMb -ge 0) {
  $resolvedMaxOldSpaceMb = $NodeMaxOldSpaceMb
} else {
  $envMem = [string]$env:IRMIA_MAX_OLD_SPACE_MB
  if ($envMem.Trim() -match '^-?\d+$') {
    $resolvedMaxOldSpaceMb = [int]$envMem.Trim()
  } else {
    $resolvedMaxOldSpaceMb = 1024
  }
}

# ── 留痕与工具函数 ────────────────────────────────────────────────────────────
$script:utf8 = New-Object System.Text.UTF8Encoding($false)
$script:endWritten = $false
# 默认按失败初始化：仅在主流程真正走完并确认成功时才翻为 True / ok / 0，绝不因中途未捕获异常假报成功
$script:exitCode = 1
$script:finalOk = $false
$script:finalBackendPid = 0
$script:finalPort = 'unknown'
$script:finalGuiPid = 0
$script:finalReason = 'unexpected-error'
$script:finalGuiState = ''
$script:finalGuiShape = ''

function Write-Trace([string]$Message) {
  $line = '{0} [重启] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  if ($TraceLog -ne '') {
    try {
      $parent = Split-Path -Parent $TraceLog
      if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
      }
      $fs = [System.IO.File]::Open($TraceLog, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
      try {
        $bytes = $script:utf8.GetBytes($line + "`r`n")
        $fs.Write($bytes, 0, $bytes.Length)
        $fs.Flush()
      } finally {
        $fs.Close()
      }
    } catch { }
  }
}

function Write-EndOnce {
  if ($script:endWritten) { return }
  $script:endWritten = $true
  $okToken = if ($script:finalOk) { 'True' } else { 'False' }
  $parts = @(
    "[结束] ok=$okToken",
    "backendPid=$($script:finalBackendPid)",
    "port=$($script:finalPort)",
    "guiPid=$($script:finalGuiPid)",
    'path=repo-script',
    "reason=$($script:finalReason)"
  )
  if (-not $script:finalOk -and $script:finalReason -ne '' -and $script:finalReason -ne 'ok') {
    $parts += "失败=$($script:finalReason)"
  }
  if ($script:finalGuiState -ne '') {
    $parts += "界面拉起=$($script:finalGuiState)"
  }
  if ($script:finalGuiShape -ne '') {
    $parts += "界面形状=$($script:finalGuiShape)"
  }
  Write-Trace ($parts -join ' ')
  if ($ExitCodeFile -ne '') {
    try {
      $parent = Split-Path -Parent $ExitCodeFile
      if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
      }
      [System.IO.File]::WriteAllText($ExitCodeFile, [string]$script:exitCode, $script:utf8)
    } catch { }
  }
}

function Normalize-PathKey([string]$PathText) {
  if ([string]::IsNullOrEmpty($PathText)) { return '' }
  return $PathText.Replace('/', '\').ToLowerInvariant()
}

function Read-LockPid {
  $lockPath = Join-Path $dataDir 'lock.json'
  if (-not (Test-Path -LiteralPath $lockPath)) { return 0 }
  try {
    $obj = Get-Content -LiteralPath $lockPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $obj -and $null -ne $obj.pid) { return [int]$obj.pid }
  } catch { }
  return 0
}

function Resolve-TargetPort {
  if ($Port -gt 0) { return $Port }
  $cfgPath = Join-Path $Repo 'config.json'
  if (Test-Path -LiteralPath $cfgPath) {
    try {
      $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($null -ne $cfg -and $null -ne $cfg.web -and $null -ne $cfg.web.port) {
        return [int]$cfg.web.port
      }
    } catch { }
  }
  return 7788
}

function Test-PortOpen([string]$HostAddr, [int]$PortNum) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $async = $client.BeginConnect($HostAddr, $PortNum, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne(400)) { return $false }
    $client.EndConnect($async)
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Probe-BackendHealth([string]$HostAddr, [int]$PortNum) {
  try {
    $uri = "http://${HostAddr}:${PortNum}/api/health"
    $resp = Invoke-WebRequest -Uri $uri -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
    if ($resp.StatusCode -eq 200) {
      try {
        $json = $resp.Content | ConvertFrom-Json
        if ($null -ne $json -and $json.starting -eq $true) { return 'starting' }
      } catch { }
      return 'ready'
    }
    return 'starting'
  } catch {
    $webResp = $_.Exception.Response
    if ($null -ne $webResp) {
      try {
        $code = [int]$webResp.StatusCode
        if ($code -eq 503) { return 'starting' }
      } catch { }
    }
    if (Test-PortOpen $HostAddr $PortNum) { return 'starting' }
    return 'down'
  }
}

function Get-AgentProcesses {
  $procs = @()
  try {
    $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop)
  } catch {
    $procs = @()
  }
  if ($KillMatch -ne '') {
    $altMatch = $KillMatch.Replace('/', '\')
    $fwdMatch = $KillMatch.Replace('\', '/')
    return @($procs | Where-Object {
      $_.CommandLine -and (
        $_.CommandLine -like $KillMatch -or
        $_.CommandLine -like $altMatch -or
        $_.CommandLine -like $fwdMatch
      )
    })
  }
  $entryKey = Normalize-PathKey $NodeEntry
  $repoKey = Normalize-PathKey $Repo
  $lockPid = Read-LockPid
  $picked = @()
  foreach ($p in $procs) {
    $cmdKey = Normalize-PathKey ([string]$p.CommandLine)
    $exeKey = Normalize-PathKey ([string]$p.ExecutablePath)
    if ($cmdKey -ne '' -and $cmdKey.Contains($entryKey)) {
      $picked += $p
      continue
    }
    if ($cmdKey -ne '' -and $cmdKey.Contains($repoKey) -and $cmdKey.Contains('dist\main.js')) {
      $picked += $p
      continue
    }
    if ($lockPid -gt 0 -and [int]$p.ProcessId -eq $lockPid -and $cmdKey.Contains('dist\main.js')) {
      $picked += $p
      continue
    }
    if ($exeKey -ne '' -and $exeKey.StartsWith($repoKey + '\') -and $cmdKey.Contains('dist\main.js')) {
      $picked += $p
      continue
    }
  }
  return $picked
}

function Get-ProcsByExePath([string]$ExePath) {
  if ([string]::IsNullOrWhiteSpace($ExePath)) { return @() }
  $full = [System.IO.Path]::GetFullPath($ExePath)
  $leaf = [System.IO.Path]::GetFileName($full)
  $escaped = $leaf.Replace("'", "''")
  $picked = @()
  $procs = @()
  try {
    $procs = @(Get-CimInstance Win32_Process -Filter "Name = '$escaped'" -ErrorAction Stop)
  } catch {
    $procs = @()
  }
  foreach ($p in $procs) {
    if (-not $p.ExecutablePath) { continue }
    try {
      if ([System.IO.Path]::GetFullPath($p.ExecutablePath) -ieq $full) {
        $picked += $p
      }
    } catch { }
  }
  return $picked
}

function Is-PidAlive([int]$ProcId) {
  if ($ProcId -le 0) { return $false }
  return ($null -ne (Get-Process -Id $ProcId -ErrorAction SilentlyContinue))
}

function Stop-And-Start-Gui {
  $script:finalGuiShape = 'Start-Process'
  $fullGui = [System.IO.Path]::GetFullPath($GuiExe)
  $guiProcs = @(Get-ProcsByExePath $fullGui)
  foreach ($g in $guiProcs) {
    Write-Trace "停界面 PID $($g.ProcessId)（$fullGui）"
    Stop-Process -Id ([int]$g.ProcessId) -Force -ErrorAction SilentlyContinue
  }
  if ($guiProcs.Count -gt 0) {
    $waitEnd = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $waitEnd) {
      $still = @($guiProcs | Where-Object { Is-PidAlive ([int]$_.ProcessId) })
      if ($still.Count -eq 0) { break }
      Start-Sleep -Milliseconds 150
    }
  }

  $guiDir = Split-Path -Parent $fullGui
  $sp = @{
    FilePath         = $fullGui
    WorkingDirectory = $guiDir
    PassThru         = $true
    ErrorAction      = 'Stop'
  }
  if ($GuiArgs -ne '') {
    $sp['ArgumentList'] = @($GuiArgs)
  }

  # 闸门：-GuiLog 与 -ScriptLog 同一个文件时跳过重定向，防止 .NET FileMode.Create 清空脚本自身留痕
  if ($GuiLog -ne '') {
    $sameAsScript = $false
    if ($ScriptLog -ne '') {
      try {
        $sameAsScript = ([System.IO.Path]::GetFullPath($GuiLog) -ieq [System.IO.Path]::GetFullPath($ScriptLog))
      } catch { }
    }
    if ($sameAsScript) {
      Write-Trace "界面重定向跳过：与脚本自己的 stdout 落点（$ScriptLog）是同一个文件"
    } else {
      $guiLogParent = Split-Path -Parent $GuiLog
      if ($guiLogParent -and -not (Test-Path -LiteralPath $guiLogParent)) {
        New-Item -ItemType Directory -Force -Path $guiLogParent | Out-Null
      }
      $sp['RedirectStandardOutput'] = $GuiLog
      $sp['RedirectStandardError'] = ($GuiLog + '.err')
    }
  }

  $proc = $null
  try {
    $proc = Start-Process @sp
  } catch {
    $script:finalGuiState = 'spawn-threw'
    $script:finalGuiPid = 0
    Write-Trace "界面拉起失败读数：界面拉起=spawn-threw · 形状=Start-Process · 错误=$($_.Exception.Message)"
    return $false
  }

  if ($null -eq $proc) {
    $script:finalGuiState = 'spawn-failed'
    $script:finalGuiPid = 0
    Write-Trace '界面拉起失败读数：界面拉起=spawn-failed · 形状=Start-Process'
    return $false
  }

  $pidNum = [int]$proc.Id
  $script:finalGuiPid = $pidNum

  # 复看 3 秒：区分“出现即退（含 0ms 瞬间退出）”与“稳定存活”
  $checkDeadline = (Get-Date).AddMilliseconds(3200)
  while ((Get-Date) -lt $checkDeadline) {
    try { $proc.Refresh() } catch { }
    if ($proc.HasExited) {
      $code = 0
      try { $code = [int]$proc.ExitCode } catch { }
      $script:finalGuiState = 'appeared-then-exited'
      Write-Trace "界面读数：界面拉起=appeared-then-exited · 形状=Start-Process · pid=$pidNum · 退出码 $code"
      return $false
    }
    Start-Sleep -Milliseconds 150
  }

  # 观察窗口句柄（最多额外 2 秒）
  $hasWindow = $false
  $winDeadline = (Get-Date).AddSeconds(2)
  while ((Get-Date) -lt $winDeadline) {
    try { $proc.Refresh() } catch { }
    if ($proc.HasExited) {
      $code = 0
      try { $code = [int]$proc.ExitCode } catch { }
      $script:finalGuiState = 'appeared-then-exited'
      Write-Trace "界面读数：界面拉起=appeared-then-exited · 形状=Start-Process · pid=$pidNum · 退出码 $code"
      return $false
    }
    $gp = Get-Process -Id $pidNum -ErrorAction SilentlyContinue
    if ($null -ne $gp -and $gp.MainWindowHandle -ne [IntPtr]::Zero) {
      $hasWindow = $true
      break
    }
    Start-Sleep -Milliseconds 200
  }

  if ($hasWindow) {
    $script:finalGuiState = 'alive'
    Write-Trace "界面读数：界面拉起=alive · 形状=Start-Process · pid=$pidNum"
  } else {
    $script:finalGuiState = 'alive-no-window'
    Write-Trace "界面读数：界面拉起=alive-no-window · 形状=Start-Process · pid=$pidNum"
  }
  return $true
}

# ── 主流程 ────────────────────────────────────────────────────────────────────
try {
  $guiDisplay = if ($GuiExe -ne '') { $GuiExe } else { '（空）' }
  Write-Trace "[回执] 脚本已启动 · 路径=repo-script · GuiExe=$guiDisplay · GuiOnly=$GuiOnly · DryRun=$DryRun"

  if ($DryRun) {
    $hits = @(Get-AgentProcesses)
    $hitPids = @($hits | ForEach-Object { [int]$_.ProcessId })
    $modeLabel = if ($KillMatch -eq '') { '按安装根锚定' } else { "自定义 KillMatch=$KillMatch" }
    Write-Trace ("空跑自检：$modeLabel · 此刻命中 " + $hitPids.Count + " 个 node.exe：[" + ($hitPids -join ',') + "]")
    $script:finalOk = $true
    $script:finalReason = 'ok'
    $script:finalPort = 'unknown'
    $script:exitCode = 0
    exit 0
  }

  if ($DelaySeconds -gt 0) {
    Start-Sleep -Seconds $DelaySeconds
  }

  $targetPort = Resolve-TargetPort
  $previousLockPid = Read-LockPid

  if ($GuiOnly) {
    $script:finalBackendPid = $previousLockPid
    $health = Probe-BackendHealth $ProbeHost $targetPort
    $script:finalPort = if ($health -eq 'ready') { 'ready' } elseif ($health -eq 'starting') { 'starting' } else { 'unknown' }
    if ($GuiExe -ne '') {
      $guiOk = Stop-And-Start-Gui
      if (-not $guiOk) {
        $script:finalOk = $false
        $script:finalReason = 'gui-failed'
        $script:exitCode = 1
        exit 1
      }
    }
    $script:finalOk = $true
    $script:finalReason = 'ok'
    $script:exitCode = 0
    exit 0
  }

  # 1. 停止本安装根的旧后端主进程（绝不碰 SnowLuma）
  $targets = @(Get-AgentProcesses)
  $oldPids = New-Object System.Collections.Generic.List[int]
  foreach ($p in $targets) {
    $pidVal = [int]$p.ProcessId
    if (-not $oldPids.Contains($pidVal)) { $oldPids.Add($pidVal) }
  }
  foreach ($oldPid in $oldPids) {
    Write-Trace "停主进程 PID $oldPid"
    Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
  }

  # 2. 等待旧实例全部退出；超时仍存活 ⇒ 拒绝拉起（old-not-gone）
  if ($oldPids.Count -gt 0) {
    $stopDeadline = (Get-Date).AddSeconds([Math]::Max(1, $WaitSeconds))
    $survivors = @()
    while ($true) {
      $survivors = @($oldPids | Where-Object { Is-PidAlive $_ })
      if ($survivors.Count -eq 0) { break }
      if ((Get-Date) -ge $stopDeadline) { break }
      Start-Sleep -Milliseconds 200
    }
    if ($survivors.Count -gt 0) {
      Write-Trace ("拒绝拉起（old-not-gone）：旧实例 [" + ($survivors -join ',') + "] 仍存活，一个进程都没拉起")
      $script:finalOk = $false
      $script:finalBackendPid = 0
      $script:finalPort = 'unknown'
      $script:finalReason = 'old-not-gone'
      $script:exitCode = 1
      exit 1
    }
  }

  if ([string]::IsNullOrEmpty($NodeExe) -or -not (Test-Path -LiteralPath $NodeExe)) {
    Write-Trace '找不到可用的 node.exe，无法拉起后端'
    $script:finalOk = $false
    $script:finalReason = 'spawn-failed'
    $script:exitCode = 1
    exit 1
  }

  # 3. 通过 WMI 脱离 job 对象拉起新后端
  $memFlag = if ($resolvedMaxOldSpaceMb -gt 0) { "--max-old-space-size=$resolvedMaxOldSpaceMb " } else { '' }
  $cmd = "cmd.exe /s /c `"`"$NodeExe`" ${memFlag}`"$NodeEntry`" > `"$OutLog`" 2> `"$ErrLog`"`""
  Write-Trace "拉起后端：$cmd"
  $si = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
  $si.ShowWindow = 0
  $created = $null
  try {
    $created = ([wmiclass]'Win32_Process').Create($cmd, $Repo, $si)
  } catch {
    $created = $null
  }
  if ($null -eq $created -or $created.ReturnValue -ne 0) {
    $ret = if ($null -eq $created) { 'exception' } else { [string]$created.ReturnValue }
    Write-Trace "WMI 启动失败（$ret），退回 Start-Process"
    try {
      $nodeArgList = @()
      if ($resolvedMaxOldSpaceMb -gt 0) { $nodeArgList += "--max-old-space-size=$resolvedMaxOldSpaceMb" }
      $nodeArgList += $NodeEntry
      Start-Process -FilePath $NodeExe -ArgumentList $nodeArgList -WorkingDirectory $Repo `
        -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog -WindowStyle Hidden -ErrorAction Stop | Out-Null
    } catch {
      Write-Trace "退回 Start-Process 也失败：$($_.Exception.Message)"
      $script:finalOk = $false
      $script:finalReason = 'spawn-failed'
      $script:exitCode = 1
      exit 1
    }
  }

  # 4. 等待 lock.json 换新 pid 且端口就绪
  $newPid = 0
  $portState = 'timeout'
  $readyDeadline = (Get-Date).AddSeconds([Math]::Max(2, $PortWaitSeconds))
  while ((Get-Date) -lt $readyDeadline) {
    $curPid = Read-LockPid
    if ($curPid -gt 0 -and $curPid -ne $previousLockPid -and (Is-PidAlive $curPid)) {
      if ($newPid -eq 0) {
        $newPid = $curPid
        Write-Trace "[实例] 后端已接管 pid=$newPid source=lock.json path=repo-script"
      }
    }
    $health = Probe-BackendHealth $ProbeHost $targetPort
    if ($health -eq 'ready') {
      $portState = 'ready'
      if ($newPid -gt 0) { break }
    } elseif ($health -eq 'starting') {
      $portState = 'starting-timeout'
    }
    Start-Sleep -Milliseconds 400
  }

  if ($newPid -eq 0) {
    $fallbackProcs = @(Get-AgentProcesses)
    if ($fallbackProcs.Count -gt 0) {
      $cand = [int]$fallbackProcs[0].ProcessId
      if ($cand -ne $previousLockPid) {
        $newPid = $cand
        Write-Trace "[实例] 后端已接管 pid=$newPid source=process-table path=repo-script"
      }
    }
  }

  $script:finalBackendPid = $newPid
  $script:finalPort = $portState

  # 5. 若请求包含界面，按全路径停旧并拉起新界面
  $guiOk = $true
  if ($GuiExe -ne '') {
    $guiOk = Stop-And-Start-Gui
  }

  if ($newPid -le 0) {
    $script:finalOk = $false
    $script:finalReason = 'lock-not-changed'
    $script:exitCode = 1
    exit 1
  }
  if ($portState -ne 'ready') {
    $script:finalOk = $false
    $script:finalReason = 'port-not-ready'
    $script:exitCode = 1
    exit 1
  }
  if (-not $guiOk) {
    $script:finalOk = $false
    $script:finalReason = 'gui-failed'
    $script:exitCode = 1
    exit 1
  }

  $script:finalOk = $true
  $script:finalReason = 'ok'
  $script:exitCode = 0
  Write-Trace '完成。（协议端 SnowLuma 由 agent 托管，不在本脚本的管辖范围）'
  exit 0
} finally {
  Write-EndOnce
}
