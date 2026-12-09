# Soak driver for the Wallsong desktop flash test. Run it next to detector.ps1, against a
# DEBUG build of Wallsong (it drives the app through the debug-only test-commands file).
#
# Over -Minutes it: plays a queue and skips a song every 20 s, presses Win+D twice every
# minute, toggles the desktop icons, opens Settings > Personalization once, turns the lyrics
# off and on, changes the lyric style, and (with -Lock) locks the PC once - someone has to
# unlock it. Every action is logged with a millisecond timestamp, plus Wallsong's CPU use.
# Your settings (style, lyrics, desktop icons) are put back at the end.
param(
  [int]$Minutes = 15,
  [string]$Out = "$env:LOCALAPPDATA\Wallsong\flash-test\run",
  [string]$Query = "Daft Punk",
  [switch]$Lock
)

$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force $Out | Out-Null
$soakLog = Join-Path $Out "soak.log"
$cmdFile = Join-Path $env:LOCALAPPDATA "Wallsong\test-commands.jsonl"
$utf8 = New-Object System.Text.UTF8Encoding $false

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SoakInput {
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool LockWorkStation();
  public static void WinD() {
    keybd_event(0x5B, 0, 0, UIntPtr.Zero); keybd_event(0x44, 0, 0, UIntPtr.Zero);
    keybd_event(0x44, 0, 2, UIntPtr.Zero); keybd_event(0x5B, 0, 2, UIntPtr.Zero);
  }
}
"@

function Log([string]$m) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff') $m"
  [System.IO.File]::AppendAllText($soakLog, "$line`r`n", $utf8)
  Write-Host $line
}

# Appends a command for Wallsong's watchdog (read once a second), swapping the file in whole.
function Send-Cmd($obj) {
  $line = $obj | ConvertTo-Json -Compress -Depth 10
  $existing = if (Test-Path $cmdFile) { [System.IO.File]::ReadAllText($cmdFile) } else { "" }
  $tmp = "$cmdFile.tmp"
  [System.IO.File]::WriteAllText($tmp, "$existing$line`n", $utf8)
  Move-Item $tmp $cmdFile -Force
  Log "command $line"
}

# Wallsong's processes: the app (not its icon guard) and its WebView2 processes.
function Get-WallsongPids {
  Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "wallsong.exe" -and $_.CommandLine -notmatch "--icon-guard") -or
    ($_.Name -eq "msedgewebview2.exe" -and $_.CommandLine -match "webview-exe-name=wallsong\.exe")
  } | Select-Object -ExpandProperty ProcessId
}
$cores = [Environment]::ProcessorCount
$cpuPrev = @{}
$cpuAt = Get-Date
function Sample-Cpu {
  $now = Get-Date
  $total = 0.0
  $app = 0.0
  foreach ($procId in Get-WallsongPids) {
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    $t = $p.TotalProcessorTime.TotalMilliseconds
    if ($cpuPrev.ContainsKey($procId)) {
      $pct = ($t - $cpuPrev[$procId]) / ($now - $script:cpuAt).TotalMilliseconds / $cores * 100
      $total += $pct
      if ($p.ProcessName -eq "wallsong") { $app += $pct }
    }
    $cpuPrev[$procId] = $t
  }
  $script:cpuAt = $now
  return @($total, $app)
}

$settingsFile = Join-Path $env:APPDATA "app.wallsong.desktop\settings.json"
$orig = Get-Content $settingsFile -Raw | ConvertFrom-Json
$origStyle = $orig.lyrics.style
$origVisible = $orig.lyrics.visible
$origIcons = if ($orig.general.desktopIcons) { $orig.general.desktopIcons } else { "dock" }
$otherIcons = if ($origIcons -eq "desktop") { "dock" } else { "desktop" }
$monitors = (Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorBasicDisplayParams -ErrorAction SilentlyContinue | Measure-Object).Count

Log "SOAK START $Minutes min; style=$origStyle lyrics=$origVisible icons=$origIcons monitors=$monitors"
# Everything out of the way, so the whole desktop is visible to the detector.
(New-Object -ComObject Shell.Application).MinimizeAll()
Log "minimised all windows"
Send-Cmd @{ searchPlay = $Query }
Start-Sleep -Seconds 4
Send-Cmd @{ ws = @{ type = "volume"; value = 35 } }

$styles = @("cascade", "tape", "orbit", "slam", "stack", "mixed")
$styleIndex = 0
$start = Get-Date
$end = $start.AddMinutes($Minutes)
$done = @{}
function Once([string]$key, [int]$atSecond, [double]$elapsed) {
  if ($elapsed -ge $atSecond -and -not $done.ContainsKey($key)) { $done[$key] = $true; return $true }
  return $false
}
$lastSkip = 0
$lastWinD = 0
$lastCpu = 0
[void](Sample-Cpu)

while ((Get-Date) -lt $end) {
  $s = ((Get-Date) - $start).TotalSeconds

  if ($s - $lastSkip -ge 20) { $lastSkip = $s; Send-Cmd @{ ws = @{ type = "next" } } }

  if ($s - $lastWinD -ge 60) {
    $lastWinD = $s
    Log "Win+D (1 of 2)"; [SoakInput]::WinD()
    Start-Sleep -Milliseconds 1500
    Log "Win+D (2 of 2)"; [SoakInput]::WinD()
  }

  if (Once "icons1" 95 $s) { Send-Cmd @{ settings = @{ general = @{ desktopIcons = $otherIcons } } } }
  if (Once "icons2" 155 $s) { Send-Cmd @{ settings = @{ general = @{ desktopIcons = $origIcons } } } }
  if (Once "icons3" 455 $s) { Send-Cmd @{ settings = @{ general = @{ desktopIcons = $otherIcons } } } }
  if (Once "icons4" 515 $s) { Send-Cmd @{ settings = @{ general = @{ desktopIcons = $origIcons } } } }

  if (Once "personalization" 215 $s) { Log "open Settings > Personalization"; Start-Process "ms-settings:personalization" }
  if (Once "personalization-close" 232 $s) {
    Log "close Settings"
    Get-Process SystemSettings -ErrorAction SilentlyContinue | Stop-Process -Force
    (New-Object -ComObject Shell.Application).MinimizeAll()
  }

  if (Once "lyrics-off" 275 $s) { Send-Cmd @{ settings = @{ lyrics = @{ visible = $false } } } }
  if (Once "lyrics-on" 305 $s) { Send-Cmd @{ settings = @{ lyrics = @{ visible = $true } } } }

  foreach ($at in 335, 395, 575, 635, 695, 755) {
    if (Once "style$at" $at $s) {
      $style = $styles[$styleIndex % $styles.Count]; $styleIndex++
      Send-Cmd @{ settings = @{ lyrics = @{ style = $style } } }
    }
  }

  if ($monitors -gt 1) {
    if (Once "roles1" 610 $s) { Log "two screens: switch the second screen's role in Settings > Displays by hand if needed" }
  } elseif (Once "roles-skip" 610 $s) { Log "one screen: display roles skipped" }

  if ($Lock -and (Once "lock" 800 $s)) { Log "LOCK (someone must unlock)"; [void][SoakInput]::LockWorkStation() }

  if ($s - $lastCpu -ge 30) {
    $lastCpu = $s
    $cpu = Sample-Cpu
    Log ("cpu: wallsong+webview2 {0:N1}% (wallsong.exe {1:N1}%) of all {2} cores" -f $cpu[0], $cpu[1], $cores)
  }

  Start-Sleep -Milliseconds 500
}

# Put your settings back.
Send-Cmd @{ settings = @{ lyrics = @{ style = $origStyle; visible = $origVisible }; general = @{ desktopIcons = $origIcons } } }
Log "SOAK END"
