# Elune page renderer (Windows only, no extra dependencies).
# Renders PDF pages to PNG files with the built-in Windows.Data.Pdf API so a
# pretrained OCR engine (Tesseract) can read them. Emits one JSON object per line:
#   {"page":N,"file":"C:\\...\\page-N.png"}   or   {"page":N,"error":"..."}
#   {"done":true,"pages":TOTAL}              at the end
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File render-pages-windows.ps1 -Pdf <path> -OutDir <dir> [-From 1] [-To N] [-Width 2000]
param(
  [Parameter(Mandatory = $true)][string]$Pdf,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [int]$From = 1,
  [int]$To = 0,
  [int]$Width = 2000
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]

$asTaskOp = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
function Await($op, [Type]$t) { $task = $asTaskOp.MakeGenericMethod($t).Invoke($null, @($op)); if (-not $task.Wait(60000)) { throw "timeout waiting for $($t.Name)" }; $task.Result }
function AwaitAction($action) { $task = $asTaskAction.Invoke($null, @($action)); if (-not $task.Wait(60000)) { throw "timeout waiting for action" } }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync((Resolve-Path $Pdf).Path)) ([Windows.Storage.StorageFile])
$doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
$total = [int]$doc.PageCount
if ($To -le 0 -or $To -gt $total) { $To = $total }
if ($From -lt 1) { $From = 1 }

for ($p = $From; $p -le $To; $p++) {
  try {
    $page = $doc.GetPage([uint32]($p - 1))
    $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    $opts = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
    $opts.DestinationWidth = [uint32]$Width
    AwaitAction ($page.RenderToStreamAsync($stream, $opts))   # PNG is the default encoder
    $out = Join-Path $OutDir ("page-{0}.png" -f $p)
    $read = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream.GetInputStreamAt(0))
    $fs = [System.IO.File]::Create($out)
    $read.CopyTo($fs)
    $fs.Dispose(); $read.Dispose(); $stream.Dispose(); $page.Dispose()
    Write-Output (@{ page = $p; file = $out } | ConvertTo-Json -Compress)
  } catch {
    Write-Output (@{ page = $p; error = $_.Exception.Message } | ConvertTo-Json -Compress)
  }
}
Write-Output (@{ done = $true; pages = $total } | ConvertTo-Json -Compress)
[Console]::Out.Flush()
[Environment]::Exit(0)
