param(
  [string]$BackgroundPath = (Join-Path (Split-Path -Parent $PSScriptRoot) "background.js"),
  [string]$ContentPath = (Join-Path (Split-Path -Parent $PSScriptRoot) "content.js"),
  [string]$DashboardJsPath = (Join-Path (Split-Path -Parent $PSScriptRoot) "dashboard.js"),
  [string]$DashboardHtmlPath = (Join-Path (Split-Path -Parent $PSScriptRoot) "dashboard.html"),
  [string]$SuitePath = (Join-Path $PSScriptRoot "test-suite.js"),
  [switch]$Quiet,
  [switch]$JsonOutput
)

$ErrorActionPreference = "Stop"

$chromeExe = "C:\Program Files\Google\Chrome\Application\chrome.exe"
if (-not (Test-Path -LiteralPath $chromeExe)) {
  throw "Chrome bulunamadi: $chromeExe"
}

foreach ($p in @($BackgroundPath, $ContentPath, $DashboardJsPath, $DashboardHtmlPath, $SuitePath)) {
  if (-not (Test-Path -LiteralPath $p)) {
    throw "Test dosyasi bulunamadi: $p"
  }
}

function ConvertTo-SafeJsonScriptContent([string]$text) {
  $json = ConvertTo-Json -InputObject $text -Compress
  return $json.Replace("</script>", "<\/script>").Replace("</SCRIPT>", "<\/SCRIPT>")
}

$bgJson = ConvertTo-SafeJsonScriptContent ([System.IO.File]::ReadAllText($BackgroundPath, [System.Text.Encoding]::UTF8))
$csJson = ConvertTo-SafeJsonScriptContent ([System.IO.File]::ReadAllText($ContentPath, [System.Text.Encoding]::UTF8))
$djJson = ConvertTo-SafeJsonScriptContent ([System.IO.File]::ReadAllText($DashboardJsPath, [System.Text.Encoding]::UTF8))
$dhJson = ConvertTo-SafeJsonScriptContent ([System.IO.File]::ReadAllText($DashboardHtmlPath, [System.Text.Encoding]::UTF8))
$suiteSource = [System.IO.File]::ReadAllText($SuitePath, [System.Text.Encoding]::UTF8)

$runId = [guid]::NewGuid().ToString("N").Substring(0, 10)
$runnerHtmlPath = Join-Path $env:TEMP "tirtakip_test_runner_$runId.html"
$profileDir = Join-Path $env:TEMP "tirtakip_chrome_$runId"

$htmlContent = @"
<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8">
  <title>TirTakip Test Harness</title>
</head>
<body>
  <pre id="test-report">{"ok":false,"error":"Testler tamamlanamadi"}</pre>
  <script id="src-background" type="application/json">$bgJson</script>
  <script id="src-content" type="application/json">$csJson</script>
  <script id="src-dashboard-js" type="application/json">$djJson</script>
  <script id="src-dashboard-html" type="application/json">$dhJson</script>
  <script>
$suiteSource
  </script>
</body>
</html>
"@

try {
  [System.IO.File]::WriteAllText($runnerHtmlPath, $htmlContent, [System.Text.Encoding]::UTF8)
  $uri = [System.Uri]::new($runnerHtmlPath).AbsoluteUri

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $chromeExe
  $psi.Arguments = "--headless=new --disable-gpu --no-sandbox --user-data-dir=`"$profileDir`" --virtual-time-budget=25000 --dump-dom `"$uri`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8

  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $null = $proc.StandardError.ReadToEnd()
  if (-not $proc.WaitForExit(25000)) {
    try { $proc.Kill() } catch {}
    throw "Headless Chrome test kosucusu zaman asimina ugradi."
  }

  $match = [regex]::Match($stdout, '<pre id="test-report">(.*?)</pre>', [System.Text.RegularExpressions.RegexOptions]::Singleline)
  if (-not $match.Success) {
    throw "Test raporu DOM icinde bulunamadi. ExitCode=$($proc.ExitCode)"
  }

  $decodedJson = [System.Net.WebUtility]::HtmlDecode($match.Groups[1].Value)
  $report = $decodedJson | ConvertFrom-Json

  if ($JsonOutput) {
    Write-Output ($report | ConvertTo-Json -Depth 6 -Compress)
  } elseif (-not $Quiet) {
    foreach ($item in $report.results) {
      if ($item.status -eq "PASS") {
        Write-Output "[PASS] $($item.name) ($($item.durationMs) ms)"
      } else {
        Write-Output "[FAIL] $($item.name) -> $($item.error)"
      }
    }
    Write-Output ""
    Write-Output "Ozet: $($report.passed)/$($report.total) test gecti, $($report.failed) basarisiz."
  }

  if ($report.failed -gt 0 -or -not $report.ok) {
    exit 1
  }
  exit 0
} finally {
  Remove-Item -LiteralPath $runnerHtmlPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue
}
