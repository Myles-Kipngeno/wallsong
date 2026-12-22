# Saves, swaps and restores the real Windows wallpaper around the desktop flash test.
#
#   wallpaper.ps1 -Save      remember the current wallpaper (kept if already saved)
#   wallpaper.ps1 -Magenta   set a solid #FF00FF wallpaper (so any flash is easy to detect)
#   wallpaper.ps1 -Restore   put the saved wallpaper back
#   wallpaper.ps1 -Show      print what's set now
param([switch]$Save, [switch]$Magenta, [switch]$Restore, [switch]$Show)

$dir = Join-Path $env:LOCALAPPDATA "Wallsong\flash-test"
New-Item -ItemType Directory -Force $dir | Out-Null
$backup = Join-Path $dir "real-wallpaper.json"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WallpaperApi {
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool SystemParametersInfo(uint action, uint param, string value, uint flags);
  public static bool Set(string path) { return SystemParametersInfo(0x14, 0, path, 0x3); } // SPI_SETDESKWALLPAPER, update ini + broadcast
}
"@

function Get-WallpaperState {
  $d = Get-ItemProperty 'HKCU:\Control Panel\Desktop'
  $w = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Wallpapers' -ErrorAction SilentlyContinue
  [pscustomobject]@{
    Wallpaper      = $d.WallPaper
    WallpaperStyle = $d.WallpaperStyle
    TileWallpaper  = $d.TileWallpaper
    BackgroundType = $w.BackgroundType
  }
}

if ($Show) { Get-WallpaperState | Format-List }

if ($Save) {
  if (Test-Path $backup) {
    "Keeping the wallpaper saved earlier: $backup"
  } else {
    $state = Get-WallpaperState
    $state | ConvertTo-Json | Set-Content -Encoding UTF8 $backup
    # Windows' own copy of the current picture, in case the original file goes away.
    $cached = Join-Path $env:APPDATA "Microsoft\Windows\Themes\TranscodedWallpaper"
    if (Test-Path $cached) { Copy-Item $cached (Join-Path $dir "TranscodedWallpaper.jpg") -Force }
    "Saved the real wallpaper ($($state.Wallpaper)) to $backup"
  }
}

if ($Magenta) {
  Add-Type -AssemblyName System.Drawing
  $file = Join-Path $dir "magenta.bmp"
  $bmp = New-Object System.Drawing.Bitmap 64, 64
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::FromArgb(255, 255, 0, 255))
  $g.Dispose()
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Bmp)
  $bmp.Dispose()
  Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name WallpaperStyle -Value "2"  # stretch
  Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name TileWallpaper -Value "0"
  if ([WallpaperApi]::Set($file)) { "Wallpaper is now solid magenta ($file)" } else { "Couldn't set the magenta wallpaper" }
}

if ($Restore) {
  if (-not (Test-Path $backup)) { "No saved wallpaper at $backup"; return }
  $b = Get-Content $backup -Raw | ConvertFrom-Json
  $path = $b.Wallpaper
  if (-not $path -or -not (Test-Path $path)) {
    $path = Join-Path $dir "TranscodedWallpaper.jpg"
    "Original picture missing, using Windows' cached copy: $path"
  }
  Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name WallpaperStyle -Value ([string]$b.WallpaperStyle)
  Set-ItemProperty 'HKCU:\Control Panel\Desktop' -Name TileWallpaper -Value ([string]$b.TileWallpaper)
  if ([WallpaperApi]::Set($path)) {
    "Restored the real wallpaper: $path"
    Remove-Item $backup
  } else {
    "Couldn't restore the wallpaper; the backup stays at $backup"
  }
}
