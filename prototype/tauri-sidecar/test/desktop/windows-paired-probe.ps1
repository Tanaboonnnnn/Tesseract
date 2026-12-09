param(
  [Parameter(Mandatory=$true)][string] $Binary,
  [Parameter(Mandatory=$true)][string] $Title,
  [Parameter(Mandatory=$true)][int] $Port,
  [Parameter(Mandatory=$true)][string] $Build
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ($env:CI -ne 'true' -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Only a disposable hosted CI runner is supported'
}
$dir = Split-Path -Parent $Binary
try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $uia = $true
} catch {
  $uia = $false
}
Add-Type -AssemblyName System.Net.Http
$http = [Net.Http.HttpClient]::new()
$http.Timeout = [TimeSpan]::FromMilliseconds(150)
$address = "http://127.0.0.1:$Port/api/session"
$apiMs = $windowMs = $uiMs = $null
$uiaNote = if ($uia) { 'Home content marker not observed in the native accessibility tree' } else { 'UI Automation assembly unavailable' }
$onboarded=$false
$clock = [Diagnostics.Stopwatch]::StartNew()
$p = Start-Process -FilePath $Binary -WorkingDirectory $dir -PassThru
try {
  # MainWindowHandle alone is not a first-screen metric.
  while ($clock.ElapsedMilliseconds -lt 30000) {
    $p.Refresh()
    if ($Title -eq 'Tesseract Desktop Candidate' -and $p.MainWindowTitle -eq 'Set up Tesseract Desktop Candidate' -and !$onboarded) {
      # The paired metric starts after the one-time, untimed setup decision.
      & (Join-Path $PSScriptRoot 'windows-import-wizard.ps1') -OwnedPid $p.Id -Mode fresh
      $onboarded=$true
      $clock.Restart()
    }
    if ($p.HasExited) { throw 'Installed process exited before the launch probe completed' }
    if ($null -eq $apiMs) {
      $result = $null
      try { $result = $http.GetStringAsync($address).GetAwaiter().GetResult() } catch {}
      if ($result) {
        $session = ConvertFrom-Json -InputObject $result
        if ($session.app -ne 'tesseract' -or !$session.ok -or !$session.local -or
          $session.desktop.build -ne $Build -or $session.desktop.version -ne '0.6.8-rc.3' -or
          $session.desktop.launchId -notmatch '^[a-f0-9-]{36}$') {
          throw 'Unexpected service on the isolated port'
        }
        $apiMs = $clock.ElapsedMilliseconds
      }
    }
    if ($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle -eq $Title) {
      if ($null -eq $windowMs) { $windowMs = $clock.ElapsedMilliseconds }
      if ($uia -and $null -eq $uiMs) {
        try {
          $element = [Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
          # Default Home Dashboard's "View all" navigation appears only after
          # overview data renders; fall back to Fieldbook's loaded heading.
          foreach ($marker in @('View all', 'Your workspace')) {
            $condition = [Windows.Automation.PropertyCondition]::new(
              [Windows.Automation.AutomationElement]::NameProperty, $marker)
            $item = $element.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
            if ($item -and $item.Current.IsEnabled -and !$item.Current.IsOffscreen) {
              $uiMs = $clock.ElapsedMilliseconds
              $uiaNote = $marker
              break
            }
          }
        } catch {
          $uiaNote = 'Native UI Automation not readable on this runner'
        }
      }
    }
    if ($null -ne $apiMs -and $null -ne $windowMs -and (!$uia -or $null -ne $uiMs)) { break }
    Start-Sleep -Milliseconds 35
  }
  if ($null -eq $apiMs -or $null -eq $windowMs -or $p.Path -ne $Binary) {
    throw ('Missing or unowned API/window timing: ' + $Title)
  }
  Start-Sleep -Milliseconds 5000
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty Name
  $all = @(Get-CimInstance Win32_Process)
  $owned = @{}
  $own = $all | Where-Object { $_.ProcessId -eq $p.Id -and $_.ExecutablePath -eq $Binary }
  if ($null -eq $own) { throw 'Process identity changed before idle sampling' }
  $owned[[int]$p.Id] = $own
  for ($pass = 0; $pass -lt 12; $pass++) {
    $changed = $false
    foreach ($process in $all) {
      $parentId = [int]$process.ParentProcessId
      $childId = [int]$process.ProcessId
      if (!$owned.ContainsKey($childId) -and $owned.ContainsKey($parentId) -and
          $process.CreationDate -ge $owned[$parentId].CreationDate) {
        $owned[$childId] = $process
        $changed = $true
      }
    }
    if (!$changed) { break }
  }
  $private = @{}
  try {
    foreach ($sample in (Get-CimInstance Win32_PerfFormattedData_PerfProc_Process)) {
      if ($sample.PSObject.Properties['WorkingSetPrivate'] -and $null -ne $sample.WorkingSetPrivate) {
        $private[[int]$sample.IDProcess] = [int64]$sample.WorkingSetPrivate
      }
    }
  } catch {}
  $samples = @(foreach ($process in $owned.Values) {
    $id = [int]$process.ProcessId
    $kind = if ($id -eq $p.Id) { 'shell' }
      elseif ($process.ExecutablePath -eq "$dir\tesseract-sidecar.exe") { 'launcher-or-guardian' }
      elseif ($process.ExecutablePath -eq "$dir\p5\node\node.exe") { 'bundled-node' }
      elseif ($process.Name -eq 'msedgewebview2.exe') { 'webview2' }
      else { 'other-descendant' }
    # Do not attribute private values when WMI rows could describe an exited/reused PID.
    $same = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $id) -ErrorAction SilentlyContinue
    if ($null -eq $same -or $process.CreationDate -ne $same.CreationDate) { continue }
    [pscustomobject]@{
      class = $kind; pid = $id; workingSetBytes = [int64]$process.WorkingSetSize
      privateWorkingSetBytes = if ($private.ContainsKey($id)) { $private[$id] } else { $null }
    }
  })
  if (!(($samples.class) -contains 'bundled-node')) { throw 'Bundled Node could not be attributed independently' }
  [pscustomobject]@{ port = $Port; apiMs = $apiMs; hwndMs = $windowMs; usableHomeMs = $uiMs; usableHomeEvidence = $uiaNote; idleAfterMs = 5000; cpu = $cpu; memory = $samples } |
    ConvertTo-Json -Depth 5 -Compress
} finally {
  $http.Dispose()
  $p.Refresh()
  if (!$p.HasExited) {
    try {
      if (!$p.CloseMainWindow() -or !$p.WaitForExit(18000)) { throw 'Owned window did not close normally' }
    } finally {
      $p.Refresh()
      if (!$p.HasExited) { $p.Kill(); $p.WaitForExit(5000) }
    }
  }
  $p.Dispose()
}
