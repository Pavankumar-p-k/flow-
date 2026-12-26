param(
  [ValidateSet("frame", "crop")][string]$Mode = "frame",
  [int]$X = 0, [int]$Y = 0, [int]$W = 1000, [int]$H = 1000
)

# Vision capture for the embedded Opensky session (desk-session.js).
#   frame -> primary screen, longest side <= 1440, PNG (screenshot.ps1's
#            proven save shape — an earlier JPEG-encoder version tripped
#            AMSI's whole-file scan even though every piece passed alone)
#   crop  -> region on the 0-1000 grid the model speaks in, full-res PNG
# No inline C# anywhere — only Add-Type -AssemblyName.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$s = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

if ($Mode -eq "crop") {
  $x = [Math]::Max(0, [Math]::Min($s.Width - 1, [Math]::Floor($s.Width * $X / 1000)))
  $y = [Math]::Max(0, [Math]::Min($s.Height - 1, [Math]::Floor($s.Height * $Y / 1000)))
  $w = [Math]::Max(1, [Math]::Min($s.Width - $x, [Math]::Floor($s.Width * $W / 1000)))
  $h = [Math]::Max(1, [Math]::Min($s.Height - $y, [Math]::Floor($s.Height * $H / 1000)))
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($s.X + $x, $s.Y + $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
  $path = Join-Path $env:TEMP ("notch-vision-" + [Guid]::NewGuid().ToString("N").Substring(0, 10) + ".png")
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  Write-Output $path
} else {
  $full = New-Object System.Drawing.Bitmap $s.Width, $s.Height
  $g = [System.Drawing.Graphics]::FromImage($full)
  $g.CopyFromScreen($s.X, $s.Y, 0, 0, (New-Object System.Drawing.Size $s.Width, $s.Height))
  $k = [Math]::Min(1, 1440 / [Math]::Max($s.Width, $s.Height))
  $w = [Math]::Max(1, [Math]::Round($s.Width * $k))
  $h = [Math]::Max(1, [Math]::Round($s.Height * $k))
  $t = New-Object System.Drawing.Bitmap $w, $h
  $q = [System.Drawing.Graphics]::FromImage($t)
  $q.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear
  $q.DrawImage($full, 0, 0, $w, $h)
  $path = Join-Path $env:TEMP ("notch-vision-" + [Guid]::NewGuid().ToString("N").Substring(0, 10) + ".png")
  $t.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $q.Dispose(); $t.Dispose(); $g.Dispose(); $full.Dispose()
  Write-Output $path
}
