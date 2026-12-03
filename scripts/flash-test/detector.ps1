# Flash detector for the Wallsong desktop flash test (runs outside the app).
#
# Every 100 ms it captures the whole screen and checks a grid of pixels (every 6 px, not
# averaged, so thin strips at monitor edges count too). When more than 0.5% of them are
# magenta-ish (R>200, G<60, B>200) it logs a FLASH with a millisecond timestamp (local time,
# same clock as desktop.log) and saves a snapshot. Set the Windows wallpaper to solid magenta
# first (wallpaper.ps1 -Magenta) so any glimpse of it is caught.
#
#   powershell -File detector.ps1 -Seconds 960 -Out "$env:LOCALAPPDATA\Wallsong\flash-test\before"
#
# -Strict only counts pixels within 10 of pure #FF00FF (the test wallpaper), so Wallsong's own
# pink/magenta content (the edge glow in album colours, artwork) can't be mistaken for a flash.
param(
  [int]$Seconds = 960,
  [string]$Out = "$env:LOCALAPPDATA\Wallsong\flash-test\run",
  [int]$PeriodMs = 100,
  [int]$Step = 6,
  [switch]$Strict
)

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class FlashDetector {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

  static string Stamp() { return DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff"); }

  public static int Run(string outDir, int seconds, int periodMs, int step, bool strict) {
    // Loose (as specified): R>200, G<60, B>200. Strict: within 10 of #FF00FF.
    int rMin = strict ? 245 : 201, gMax = strict ? 10 : 59, bMin = strict ? 245 : 201;
    SetProcessDpiAwarenessContext(new IntPtr(-4)); // per-monitor v2: physical pixels
    int x = GetSystemMetrics(76), y = GetSystemMetrics(77), w = GetSystemMetrics(78), h = GetSystemMetrics(79);
    string shots = Path.Combine(outDir, "shots");
    Directory.CreateDirectory(shots);
    var log = new StreamWriter(Path.Combine(outDir, "flashes.log"), true);
    log.AutoFlush = true;
    log.WriteLine(Stamp() + " START screen " + w + "x" + h + " at " + x + "," + y + ", every " + periodMs + " ms, grid " + step + " px, " + seconds + " s, " + (strict ? "strict (#FF00FF +-10)" : "loose (R>200 G<60 B>200)"));

    var bmp = new Bitmap(w, h, PixelFormat.Format32bppRgb);
    var g = Graphics.FromImage(bmp);
    var px = new int[w * h];
    int frames = 0, flashFrames = 0, flashEvents = 0, errors = 0, saved = 0;
    bool inFlash = false;
    DateTime flashStart = DateTime.MinValue;
    double captureMsTotal = 0, captureMsMax = 0;
    var end = DateTime.Now.AddSeconds(seconds);
    var nextBeat = DateTime.Now.AddSeconds(60);
    var sw = new System.Diagnostics.Stopwatch();

    while (DateTime.Now < end) {
      sw.Restart();
      try {
        g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
      } catch (Exception e) {
        // The lock screen and UAC prompts can't be captured.
        errors++;
        if (errors <= 20) log.WriteLine(Stamp() + " capture error: " + e.Message);
        Thread.Sleep(periodMs);
        continue;
      }
      double captureMs = sw.Elapsed.TotalMilliseconds;
      captureMsTotal += captureMs;
      captureMsMax = Math.Max(captureMsMax, captureMs);
      frames++;

      var data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      Marshal.Copy(data.Scan0, px, 0, w * h);
      bmp.UnlockBits(data);
      int total = 0, hits = 0, minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1;
      for (int yy = 0; yy < h; yy += step) {
        int row = yy * w;
        for (int xx = 0; xx < w; xx += step) {
          int p = px[row + xx];
          int r = (p >> 16) & 255, gg = (p >> 8) & 255, b = p & 255;
          total++;
          if (r >= rMin && gg <= gMax && b >= bMin) {
            hits++;
            if (xx < minX) minX = xx;
            if (xx > maxX) maxX = xx;
            if (yy < minY) minY = yy;
            if (yy > maxY) maxY = yy;
          }
        }
      }
      double frac = (double)hits / total;
      bool flash = frac > 0.005;
      if (flash) {
        flashFrames++;
        if (!inFlash) { flashEvents++; flashStart = DateTime.Now; }
        log.WriteLine(Stamp() + " FLASH " + (frac * 100).ToString("0.00") + "% magenta, area " + minX + "," + minY + " - " + maxX + "," + maxY);
        if (saved < 300) {
          saved++;
          using (var small = new Bitmap(640, 360)) {
            using (var sg = Graphics.FromImage(small)) {
              sg.InterpolationMode = InterpolationMode.Bilinear;
              sg.DrawImage(bmp, 0, 0, 640, 360);
            }
            small.Save(Path.Combine(shots, "flash_" + flashEvents.ToString("000") + "_" + DateTime.Now.ToString("HHmmss_fff") + ".png"), ImageFormat.Png);
          }
        }
      } else if (inFlash) {
        log.WriteLine(Stamp() + " flash ended after " + (DateTime.Now - flashStart).TotalMilliseconds.ToString("0") + " ms");
      }
      inFlash = flash;

      if (DateTime.Now >= nextBeat) {
        nextBeat = DateTime.Now.AddSeconds(60);
        log.WriteLine(Stamp() + " heartbeat: " + frames + " frames, " + flashFrames + " flash frames, avg capture " + (captureMsTotal / frames).ToString("0.0") + " ms");
      }
      int rest = periodMs - (int)sw.ElapsedMilliseconds;
      if (rest > 0) Thread.Sleep(rest);
    }
    log.WriteLine(Stamp() + " END " + frames + " frames, " + flashFrames + " flash frames in " + flashEvents + " flashes, " + errors + " capture errors, capture avg " + (captureMsTotal / Math.Max(1, frames)).ToString("0.0") + " ms max " + captureMsMax.ToString("0.0") + " ms");
    log.Close();
    return flashEvents;
  }
}
"@

New-Item -ItemType Directory -Force $Out | Out-Null
$n = [FlashDetector]::Run($Out, $Seconds, $PeriodMs, $Step, [bool]$Strict)
"flashes: $n (details in $Out\flashes.log)"
