<#
  托盘图标生成脚本。
  功能：用 System.Drawing 绘制多个尺寸的简洁日志图标，并组装成 Windows ICO。
#>

Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Drawing

<#
  绘制单个尺寸的 PNG 图标。
  参数：
    Size  图标像素尺寸。
    Path  PNG 输出路径。
#>
function New-TrayPng {
  param(
    [int]$Size,
    [string]$Path
  )

  $bitmap = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $background = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 14, 21, 28))
  $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 45, 61, 74), [Math]::Max(1.5, 2 * $Size / 256.0))
  $accentBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 53, 194, 161))
  $lineBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 230, 237, 243))
  $mutedBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 139, 152, 165))
  $shapePath = $null

  try {
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.Clear([System.Drawing.Color]::Transparent)

    $scale = $Size / 256.0
    $margin = 16 * $scale
    $innerSize = $Size - (2 * $margin)
    $rect = New-Object System.Drawing.RectangleF -ArgumentList @(
      $margin,
      $margin,
      $innerSize,
      $innerSize
    )
    $radius = [Math]::Max(6, [Math]::Min(44, $Size * 0.18))
    $shapePath = New-RoundedRectanglePath -Rect $rect -Radius $radius

    $graphics.FillPath($background, $shapePath)
    $graphics.DrawPath($borderPen, $shapePath)

    $innerLeft = $Size * 0.28
    $innerRight = $Size * 0.72
    $lineHeight = [Math]::Max(1.5, 3 * $scale)
    $y1 = $Size * 0.42
    $y2 = $Size * 0.50
    $y3 = $Size * 0.58

    $graphics.FillRectangle($accentBrush, $innerLeft, $y1, ($innerRight - $innerLeft) * 0.62, $lineHeight)
    $graphics.FillRectangle($lineBrush, $innerLeft, $y2, ($innerRight - $innerLeft) * 0.82, $lineHeight)
    $graphics.FillRectangle($mutedBrush, $innerLeft, $y3, ($innerRight - $innerLeft) * 0.46, $lineHeight)

    $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  }
  finally {
    if ($shapePath) { $shapePath.Dispose() }
    $mutedBrush.Dispose()
    $lineBrush.Dispose()
    $accentBrush.Dispose()
    $borderPen.Dispose()
    $background.Dispose()
    $graphics.Dispose()
    $bitmap.Dispose()
  }
}

<#
  创建圆角矩形路径。
  参数：
    Rect   圆角矩形范围。
    Radius 圆角半径。
  返回：
    System.Drawing.Drawing2D.GraphicsPath
#>
function New-RoundedRectanglePath {
  param(
    [System.Drawing.RectangleF]$Rect,
    [float]$Radius
  )

  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $diameter = $Radius * 2
  $path.AddArc($Rect.X, $Rect.Y, $diameter, $diameter, 180, 90)
  $path.AddArc($Rect.Right - $diameter, $Rect.Y, $diameter, $diameter, 270, 90)
  $path.AddArc($Rect.Right - $diameter, $Rect.Bottom - $diameter, $diameter, $diameter, 0, 90)
  $path.AddArc($Rect.X, $Rect.Bottom - $diameter, $diameter, $diameter, 90, 90)
  $path.CloseFigure()
  return $path
}

<#
  把 PNG 列表组装为多尺寸 ICO。
  参数：
    PngPaths PNG 文件路径数组。
    Sizes   与 PngPaths 对应的尺寸数组。
    IconPath ICO 输出路径。
#>
function New-IconFile {
  param(
    [string[]]$PngPaths,
    [int[]]$Sizes,
    [string]$IconPath
  )

  $fileStream = New-Object System.IO.FileStream($IconPath, [System.IO.FileMode]::Create)
  $writer = New-Object System.IO.BinaryWriter($fileStream)
  $imageData = [System.Collections.Generic.List[byte[]]]::new()

  try {
    foreach ($pngPath in $PngPaths) {
      $imageData.Add([System.IO.File]::ReadAllBytes($pngPath))
    }

    $writer.Write([UInt16]0)
    $writer.Write([UInt16]1)
    $writer.Write([UInt16]$imageData.Count)

    $offset = 6 + 16 * $imageData.Count
    for ($index = 0; $index -lt $imageData.Count; $index++) {
      $size = $Sizes[$index]
      $dimension = if ($size -ge 256) { 0 } else { $size }
      $writer.Write([byte]$dimension)
      $writer.Write([byte]$dimension)
      $writer.Write([byte]0)
      $writer.Write([byte]0)
      $writer.Write([UInt16]1)
      $writer.Write([UInt16]32)
      $writer.Write([UInt32]$imageData[$index].Length)
      $writer.Write([UInt32]$offset)
      $offset += $imageData[$index].Length
    }

    foreach ($bytes in $imageData) {
      $writer.Write($bytes)
    }
  }
  finally {
    $writer.Dispose()
    $fileStream.Dispose()
  }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
$assetsDir = Join-Path $projectRoot 'desktop-tray\assets'
$sizes = @(16, 24, 32, 48, 64, 128, 256)

New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null

$pngPaths = [System.Collections.Generic.List[string]]::new()
foreach ($size in $sizes) {
  $pngPath = Join-Path $env:TEMP "lark-channel-tray-$size.png"
  New-TrayPng -Size $size -Path $pngPath
  $pngPaths.Add($pngPath)
}

New-IconFile -PngPaths $pngPaths.ToArray() -Sizes $sizes -IconPath (Join-Path $assetsDir 'icon.ico')

foreach ($pngPath in $pngPaths) {
  Remove-Item -LiteralPath $pngPath -Force
}
