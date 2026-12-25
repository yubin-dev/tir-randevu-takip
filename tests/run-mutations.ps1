param(
  [string]$ThresholdFile = ""
)

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$runTestsScript = Join-Path $PSScriptRoot "run-tests.ps1"

$files = @{
  background = Join-Path $projectRoot "background.js"
  content    = Join-Path $projectRoot "content.js"
  dashboard  = Join-Path $projectRoot "dashboard.js"
}

foreach ($entry in $files.GetEnumerator()) {
  if (-not (Test-Path -LiteralPath $entry.Value)) {
    throw "Kaynak dosya bulunamadi: $($entry.Value)"
  }
}

$mutants = @(
  # background.js (17 mutant)
  @{ id = "M01"; file = "background"; desc = "gunAlinabilir > 0 kontrolunu kaldir (Hamzabeyli tuzagi)"; find = "const isDayBookable = gunKalan > 0 && gunAlinabilir > 0;"; replace = "const isDayBookable = gunKalan > 0;" },
  @{ id = "M02"; file = "background"; desc = "HTTP 400/404 -> not_open_yet kontrolunu kir"; find = "if (response.status === 400 || response.status === 404)"; replace = "if (false)" },
  @{ id = "M03"; file = "background"; desc = "HTTP 429 RATE_LIMITED yakalamasini kir"; find = "if (response.status === 429)"; replace = "if (false)" },
  @{ id = "M04"; file = "background"; desc = "HTTP 403 / non-JSON BLOCKED kontrolunu kir"; find = 'if (response.status === 403 || !contentType.toLowerCase().includes("application/json"))'; replace = "if (false)" },
  @{ id = "M05"; file = "background"; desc = "runPollCycle global backoffUntil engelini kir"; find = "// Tüm tetikleyicilerde (manual dahil) aktif 429/403 bekleme süresine kesinlikle uy`r`n    if (backoffUntil > Date.now()) {"; replace = "// Tüm tetikleyicilerde (manual dahil) aktif 429/403 bekleme süresine kesinlikle uy`r`n    if (false) {" },
  @{ id = "M06"; file = "background"; desc = "Kademeli 429 artisi yerine backoffStreak=1 sabitle"; find = "backoffStreak += 1;`r`n      const waitMs = getBackoffDurationMs(backoffStreak);`r`n      backoffUntil = Date.now() + waitMs;"; replace = "backoffStreak = 1;`r`n      const waitMs = getBackoffDurationMs(backoffStreak);`r`n      backoffUntil = Date.now() + waitMs;" },
  @{ id = "M07"; file = "background"; desc = "computeScheduleDiff baseline kontrolunu kir"; find = 'if (!prevSchedule || prevSchedule.source !== "live")'; replace = "if (false)" },
  @{ id = "M08"; file = "background"; desc = "computeScheduleDiff 0->1 dayTransition bayragini kir"; find = "const dayTransition = prevCount === 0 && nextSchedule.availableCount > 0;"; replace = "const dayTransition = false;" },
  @{ id = "M09"; file = "background"; desc = "lastNotifiedSignature ayni imza susturmasini kir"; find = "if (lastNotifiedSignature[vehicle.id] === currentSignature)"; replace = "if (false)" },
  @{ id = "M10"; file = "background"; desc = "0 bos saat oldugunda imza sifirlama mantigini kir"; find = "if (nextSchedule.availableCount === 0)"; replace = "if (false)" },
  @{ id = "M11"; file = "background"; desc = "5 dk slot bildirim soguma suresini devre disi birak"; find = "return nowMs - lastTs >= SLOT_COOLDOWN_MS;"; replace = "return true;" },
  @{ id = "M12"; file = "background"; desc = "Gercek arac varken demo araclari canli taramadan dislama kuralini kir"; find = "      if (hasRealVehicles && isDemoVehicle(vehicle)) {`r`n        continue;`r`n      }`r`n      if (vehicle.targetDate < todayIso)"; replace = "      if (false) {`r`n        continue;`r`n      }`r`n      if (vehicle.targetDate < todayIso)" },
  @{ id = "M13"; file = "background"; desc = "pollingPaused iken alarm/midnight durdurma kuralini kir"; find = 'if (pollingPaused && (trigger === "alarm" || trigger === "midnight"))'; replace = "if (false)" },
  @{ id = "M14"; file = "background"; desc = "GET_PENDING_SELECTION tek kullanimlik silme isleminden vazgec"; find = "delete pending[tabId];"; replace = "/* mutated: kept pending */" },
  @{ id = "M15"; file = "background"; desc = "GET_PENDING_SELECTION 90 sn TTL suresi dolma kontrolunu kir"; find = "if (Date.now() - (entry.createdAt || 0) > PENDING_SELECTION_TTL_MS)"; replace = "if (false)" },
  @{ id = "M16"; file = "background"; desc = "CLEAR_SIMULATION gercek takvimi simulatedBackups icinden geri yuklemeyi kir"; find = "const restored = simulatedBackups[key] || null;"; replace = "const restored = null;" },
  @{ id = "M17"; file = "background"; desc = "runMidnightNewDayCheck ayni gun tekrar calisma engelini kir"; find = "if (!force && initial[STORAGE_KEYS.LAST_MIDNIGHT_RUN] === todayIso)"; replace = "if (false)" },

  # content.js (4 mutant)
  @{ id = "M18"; file = "content"; desc = "/randevu/al disindaki sayfalarda cikis kuralini kir"; find = 'if (!window.location.pathname.startsWith("/randevu/al"))'; replace = "if (false)" },
  @{ id = "M19"; file = "content"; desc = "#sayfaKutu (Turnstile) gorunurluk durdurucusunu kir"; find = 'return style.display !== "none" && style.visibility !== "hidden" && box.offsetParent !== null;'; replace = "return false;" },
  @{ id = "M20"; file = "content"; desc = "slot-dolu / disabled slot tiklama engelini kir"; find = 'if (slotBtn.disabled || slotBtn.classList.contains("slot-dolu"))'; replace = "if (false)" },
  @{ id = "M21"; file = "content"; desc = "Tiklama sonrasi aria-pressed dogrulama kontrolunu kir"; find = '  await sleep(250);' + "`r`n" + '  if (slotBtn.getAttribute("aria-pressed") !== "true")'; replace = '  await sleep(250);' + "`r`n" + '  if (false)' },

  # dashboard.js (3 mutant)
  @{ id = "M22"; file = "dashboard"; desc = "Simulasyon slotuna tiklayinca canli site acmama kuralini kir"; find = "    if (isSimulated) {"; replace = "    if (false) {" },
  @{ id = "M23"; file = "dashboard"; desc = "Mukerrer (plaka+kapi+tarih) arac ekleme kontrolunu kir"; find = "  if (duplicate) {"; replace = "  if (false) {" },
  @{ id = "M24"; file = "dashboard"; desc = "handleClearDemoVehicles yalnizca demo silme filtresini kir"; find = "state.vehicles = state.vehicles.filter((v) => !demoIds.has(v.id));"; replace = "state.vehicles = [];" }
)

$origContents = @{}
foreach ($key in $files.Keys) {
  $origContents[$key] = [System.IO.File]::ReadAllText($files[$key], [System.Text.Encoding]::UTF8)
}

$tempMutantDir = Join-Path $env:TEMP ("tirtakip_mutants_" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tempMutantDir | Out-Null

$killed = 0
$survived = 0
$invalid = 0
$summaryRows = @()

try {
  foreach ($m in $mutants) {
    $src = $origContents[$m.file]
    $findNorm = $m.find
    $replNorm = $m.replace

    # Satir sonu LF/CRLF uyumlulugu
    if ($src.IndexOf($findNorm, [System.StringComparison]::Ordinal) -lt 0) {
      $findLf = $findNorm.Replace("`r`n", "`n")
      if ($src.IndexOf($findLf, [System.StringComparison]::Ordinal) -ge 0) {
        $findNorm = $findLf
        $replNorm = $replNorm.Replace("`r`n", "`n")
      }
    }

    $count = ([regex]::Matches($src, [regex]::Escape($findNorm))).Count
    if ($count -ne 1) {
      $invalid += 1
      Write-Output "[INVALID] $($m.id) ($($m.file)): pattern match count=$count -> $($m.desc)"
      $summaryRows += [pscustomobject]@{ Id = $m.id; File = $m.file; Status = "INVALID"; Killers = ""; Desc = $m.desc }
      continue
    }

    $mutatedText = $src.Replace($findNorm, $replNorm)
    $mutantFilePath = Join-Path $tempMutantDir "$($m.id)_$($m.file).js"
    [System.IO.File]::WriteAllText($mutantFilePath, $mutatedText, [System.Text.Encoding]::UTF8)

    $bgArg = if ($m.file -eq "background") { $mutantFilePath } else { $files.background }
    $csArg = if ($m.file -eq "content") { $mutantFilePath } else { $files.content }
    $djArg = if ($m.file -eq "dashboard") { $mutantFilePath } else { $files.dashboard }

    $rawJson = & powershell -NoProfile -ExecutionPolicy Bypass -File $runTestsScript `
      -BackgroundPath $bgArg `
      -ContentPath $csArg `
      -DashboardJsPath $djArg `
      -JsonOutput 2>$null

    $exitCode = $LASTEXITCODE
    $failedNames = @()
    if ($rawJson) {
      try {
        $parsed = ($rawJson -join "`n") | ConvertFrom-Json
        $failedNames = @($parsed.results | Where-Object { $_.status -eq "FAIL" } | ForEach-Object { ($_.name -split ":")[0] })
      } catch {
        $failedNames = @("PARSE_CRASH")
      }
    }

    if ($exitCode -ne 0 -or $failedNames.Count -gt 0) {
      $killed += 1
      $killerStr = ($failedNames | Select-Object -First 4) -join ", "
      Write-Output "[KILLED]   $($m.id) ($($m.file)): $($m.desc) -> Yakalayan: [$killerStr]"
      $summaryRows += [pscustomobject]@{ Id = $m.id; File = $m.file; Status = "KILLED"; Killers = $killerStr; Desc = $m.desc }
    } else {
      $survived += 1
      Write-Output "[SURVIVED] $($m.id) ($($m.file)): $($m.desc)"
      $summaryRows += [pscustomobject]@{ Id = $m.id; File = $m.file; Status = "SURVIVED"; Killers = ""; Desc = $m.desc }
    }
  }

  $validTotal = $killed + $survived
  $score = if ($validTotal -gt 0) { [math]::Round(($killed / $validTotal) * 100, 1) } else { 0 }

  Write-Output ""
  Write-Output "================ MUTASYON TESTI OZETI ================"
  Write-Output "Toplam Mutant : $($mutants.Count) (Gecerli: $validTotal, Gecersiz: $invalid)"
  Write-Output "Oldurulen     : $killed"
  Write-Output "Kurtulan      : $survived"
  Write-Output "Mutasyon Skoru: %$score"

  if ($ThresholdFile -ne "") {
    $thrPath = Join-Path $projectRoot $ThresholdFile
    $thr = Get-Content -LiteralPath $thrPath -Raw | ConvertFrom-Json
    $breakAt = [double]$thr.thresholds.break
    Write-Output "Esik (break): %$breakAt"
    if ($invalid -gt 0 -or $score -lt $breakAt) {
      Write-Output "KAPI KIRILDI: skor %$score < esik %$breakAt"
      exit 1
    }
    exit 0
  }

  if ($invalid -gt 0 -or $survived -gt 0) {
    exit 1
  }
  exit 0
} finally {
  Remove-Item -LiteralPath $tempMutantDir -Recurse -Force -ErrorAction SilentlyContinue
}
