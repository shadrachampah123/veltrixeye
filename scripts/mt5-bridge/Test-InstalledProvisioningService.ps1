[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$serviceName = 'VeltrixEyeMT5Bridge'
$serviceDisplayName = 'VeltrixEye MT5 Bridge'
$serviceImage = ''
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$installScript = Join-Path $repoRoot 'scripts\mt5-bridge\Install-BridgeService.ps1'
$removeScript = Join-Path $repoRoot 'scripts\mt5-bridge\Remove-BridgeService.ps1'
$sourceBridge = Join-Path $repoRoot 'services\mt5-bridge'
$root = Join-Path $env:ProgramData ('VeltrixEye\verification-' + [guid]::NewGuid().ToString('N'))
$bridgeDirectory = Join-Path $root 'bridge'
$environmentDirectory = Join-Path $root 'python-env'
$configDirectory = Join-Path $root 'configuration'
$dataDirectory = Join-Path $root 'preserved-data'
$journalSentinel = Join-Path $dataDirectory 'journal-sentinel.sqlite3'
$backupSentinel = Join-Path $dataDirectory 'encrypted-backup-sentinel.bin'
$target = 'VeltrixEye/Verification/ci-' + [guid]::NewGuid().ToString('N')
$serviceAccount = 'NT SERVICE\VeltrixEyeMT5Bridge'
$serviceInstalled = $false
$credentialMayExist = $false
$probeUser = 'vepipe' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$probeUserCreated = $false
$runStartedAt = Get-Date
$syntheticSecret = [guid]::NewGuid().ToString('N') + '-synthetic-only'
$stage = 'preflight'
$script:startupDiagnostics = [Collections.Generic.List[string]]::new()
$script:startEventError = ''
$script:startEventSource = 'VeltrixEyeBridgeProcessStart-' + [guid]::NewGuid().ToString('N')
$script:startEventRegistered = $false
$script:startWatcher = $null
$script:observerProbeResult = '[not run]'
$script:serviceSidConfiguration = '[not captured]'
$script:startEventWasRegistered = $false
$script:startEventRegisteredAt = $null
$script:startEventSubscriptionId = $null
$script:startRequestIssuedAt = $null
$script:startFailureAt = $null
$script:startJob = $null
$script:startResult = $null
$script:serviceStateSnapshots = [Collections.Generic.List[object]]::new()
$script:observedProcessRecords = @{}
$script:observedStartPending = $false
$script:observedRunning = $false
$script:telemetryDirectory = Join-Path $env:RUNNER_TEMP 'veltrixeye-service-startup-telemetry'
$script:telemetryJsonl = Join-Path $script:telemetryDirectory 'startup-telemetry.jsonl'
$script:processTraceName = $null
$script:processTracePath = $null
$script:processTraceActive = $false
$script:nativeLoaderExecutable = $null
$script:nativeLoaderProcess = $null
$script:nativeLoaderPmlPath = $null
$script:nativeLoaderCaptureActive = $false
$script:nativeLoaderStopped = $false
$script:nativeLoaderExpectedImage = $null
$script:nativeLoaderSentinelPath = $null
$script:nativeLoaderCaptureStartedAtUtc = $null
$script:nativeLoaderCaptureVerifiedAtUtc = $null
$script:probeServiceName = $null
$script:probeServiceScript = $null
$script:probeServiceInstalled = $false
$script:startupEventsCollected = $false
$script:telemetrySummary = @()
$script:startRequestTelemetryRecorded = $false

function Write-Evidence([string]$Message) { Write-Output "[installed-provisioning-service] $Message" }
function Write-TelemetryRecord([hashtable]$Record) {
  try {
    if (-not $Record.ContainsKey('recordedAtUtc')) { $Record['recordedAtUtc'] = [DateTimeOffset]::UtcNow.ToString('o') }
    $json = $Record | ConvertTo-Json -Depth 12 -Compress
    Add-Content -LiteralPath $script:telemetryJsonl -Value $json -Encoding utf8
  } catch {
    Write-Warning ('Startup telemetry record could not be saved: ' + $_.Exception.GetType().Name)
  }
}
function Invoke-TelemetryCommand([string]$Executable, [string[]]$Arguments) {
  try {
    $output = @(& $Executable @Arguments 2>&1 | ForEach-Object { [string]$_ })
    $exitCode = $LASTEXITCODE
    return [pscustomobject]@{ Executable = $Executable; Arguments = $Arguments; ExitCode = $exitCode; Output = ($output -join "`n") }
  } catch {
    return [pscustomobject]@{ Executable = $Executable; Arguments = $Arguments; ExitCode = $null; Output = ('exception=' + $_.Exception.GetType().FullName + '; message=' + $_.Exception.Message) }
  }
}
function Capture-HostTelemetryBaseline {
  $auditReadStatuses = [Collections.Generic.List[string]]::new()
  foreach ($query in @(
    @{ Executable = 'auditpol.exe'; Arguments = @('/get', '/category:*') },
    @{ Executable = 'auditpol.exe'; Arguments = @('/get', '/subcategory:Logon') },
    @{ Executable = 'auditpol.exe'; Arguments = @('/get', '/subcategory:Process Creation') },
    @{ Executable = 'wevtutil.exe'; Arguments = @('gl', 'Security') },
    @{ Executable = 'wevtutil.exe'; Arguments = @('gl', 'System') },
    @{ Executable = 'wevtutil.exe'; Arguments = @('gl', 'Application') },
    @{ Executable = 'wevtutil.exe'; Arguments = @('gl', 'Microsoft-Windows-CodeIntegrity/Operational') },
    @{ Executable = 'wevtutil.exe'; Arguments = @('gl', 'Microsoft-Windows-AppLocker/EXE and DLL') },
    @{ Executable = 'wevtutil.exe'; Arguments = @('gl', 'Microsoft-Windows-User Profile Service/Operational') }
  )) {
    $result = Invoke-TelemetryCommand $query.Executable $query.Arguments
    Write-TelemetryRecord @{ kind = 'host-policy-or-channel-baseline'; executable = $result.Executable; arguments = $result.Arguments; exitCode = $result.ExitCode; output = $result.Output }
    if ($query.Executable -eq 'auditpol.exe') {
      $auditReadStatuses.Add(($query.Arguments -join ' ') + '=exit:' + $result.ExitCode)
      $auditTitle = ('Existing audit policy ' + ($query.Arguments -join ' ')).Replace('%', '%25').Replace(':', '%3A').Replace(',', '%2C')
      $auditMessage = ([string]$result.Output).Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Output ('::notice title=' + $auditTitle + '::exitCode=' + $result.ExitCode + '; ' + $auditMessage)
    }
  }
  try {
    $commandLineAuditPath = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit'
    $commandLineAudit = Get-ItemProperty -LiteralPath $commandLineAuditPath -Name ProcessCreationIncludeCmdLine_Enabled -ErrorAction SilentlyContinue
    $commandLineAuditPresent = [bool]($commandLineAudit -and $commandLineAudit.PSObject.Properties['ProcessCreationIncludeCmdLine_Enabled'])
    $commandLineAuditValue = if ($commandLineAuditPresent) { [int]$commandLineAudit.ProcessCreationIncludeCmdLine_Enabled } else { $null }
    Write-TelemetryRecord @{ kind = 'command-line-audit-policy-baseline'; registryPath = $commandLineAuditPath; valueName = 'ProcessCreationIncludeCmdLine_Enabled'; present = $commandLineAuditPresent; value = $commandLineAuditValue; changedByHarness = $false }
  } catch {
    Write-TelemetryRecord @{ kind = 'command-line-audit-policy-baseline'; available = $false; exceptionType = $_.Exception.GetType().FullName; message = $_.Exception.Message; changedByHarness = $false }
  }
  foreach ($logName in @('Security', 'System', 'Application', 'Microsoft-Windows-CodeIntegrity/Operational',
      'Microsoft-Windows-AppLocker/EXE and DLL', 'Microsoft-Windows-User Profile Service/Operational')) {
    try {
      $log = Get-WinEvent -ListLog $logName -ErrorAction Stop
      Write-TelemetryRecord @{ kind = 'event-channel-baseline'; logName = $log.LogName; isEnabled = $log.IsEnabled; recordCount = $log.RecordCount; logMode = [string]$log.LogMode; maximumSizeBytes = $log.MaximumSizeInBytes }
      Write-Output ('::notice title=Event channel baseline::' + $log.LogName + '; enabled=' + $log.IsEnabled + '; records=' + $log.RecordCount)
    } catch {
      Write-TelemetryRecord @{ kind = 'event-channel-baseline'; logName = $logName; available = $false; exceptionType = $_.Exception.GetType().FullName; message = $_.Exception.Message }
    }
  }
  Write-Evidence ('Startup telemetry directory: ' + $script:telemetryDirectory)
  Write-Evidence 'Captured existing audit policy and event-channel availability; audit policy was not modified.'
  $auditNotice = (($auditReadStatuses.ToArray()) -join '; ').Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
  Write-Output ('::notice title=Existing Windows audit policy::Read-only baseline captured before testing; no audit setting changed; ' + $auditNotice)
}
function Start-NativeDllLoaderTrace {
  $archivePath = Join-Path $script:telemetryDirectory 'ProcessMonitor.zip'
  $toolDirectory = Join-Path $script:telemetryDirectory 'procmon-tool'
  $script:nativeLoaderPmlPath = Join-Path $script:telemetryDirectory 'process-monitor-full.pml'
  $script:nativeLoaderSentinelPath = Join-Path $script:telemetryDirectory ('capture-probe-' + [guid]::NewGuid().ToString('N') + '.tmp')
  $downloadUri = 'https://download.sysinternals.com/files/ProcessMonitor.zip'
  try {
    Invoke-WebRequest -Uri $downloadUri -OutFile $archivePath -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $archivePath -DestinationPath $toolDirectory -Force
    $script:nativeLoaderExecutable = Join-Path $toolDirectory 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:nativeLoaderExecutable -PathType Leaf)) {
      throw 'Official Process Monitor archive did not contain Procmon64.exe.'
    }
    $signature = Get-AuthenticodeSignature -FilePath $script:nativeLoaderExecutable
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') {
      throw 'Process Monitor Authenticode signature was not valid for Microsoft Corporation.'
    }
    $version = (Get-Item -LiteralPath $script:nativeLoaderExecutable).VersionInfo.FileVersion
    # Capture unfiltered to a backing PML. PID selection happens only after the
    # service process has been observed and the complete PML has been exported.
    $arguments = @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', $script:nativeLoaderPmlPath)
    $script:nativeLoaderCaptureStartedAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
    $script:nativeLoaderProcess = Start-Process -FilePath $script:nativeLoaderExecutable `
      -ArgumentList $arguments -WindowStyle Hidden -PassThru
    $ready = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
      Start-Sleep -Milliseconds 250
      if (Test-Path -LiteralPath $script:nativeLoaderPmlPath -PathType Leaf) {
        $pml = Get-Item -LiteralPath $script:nativeLoaderPmlPath -ErrorAction Stop
        if ($pml.Length -gt 0) { $ready = $true; break }
      }
      if ($script:nativeLoaderProcess.HasExited) { throw ('Procmon exited before capture started; exitCode=' + $script:nativeLoaderProcess.ExitCode) }
    }
    if (-not $ready) { throw 'Procmon did not create a non-empty backing trace within 15 seconds.' }
    $script:nativeLoaderCaptureActive = $true
    $script:nativeLoaderExpectedImage = [string]$serviceImage
    Set-Content -LiteralPath $script:nativeLoaderSentinelPath -Value 'capture-active-probe' -NoNewline -Encoding ascii
    Remove-Item -LiteralPath $script:nativeLoaderSentinelPath -Force
    $script:nativeLoaderCaptureVerifiedAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
    Write-TelemetryRecord @{ kind = 'native-dll-loader-trace-start'; tool = 'Sysinternals Process Monitor'; version = $version; signer = $signature.SignerCertificate.Subject; signatureStatus = [string]$signature.Status; captureStartedAtUtc = $script:nativeLoaderCaptureStartedAtUtc; captureVerifiedAtUtc = $script:nativeLoaderCaptureVerifiedAtUtc; pmlPath = $script:nativeLoaderPmlPath; pmlBytesAtStart = (Get-Item -LiteralPath $script:nativeLoaderPmlPath).Length; sentinelPath = $script:nativeLoaderSentinelPath; expectedServiceImage = $script:nativeLoaderExpectedImage; active = $true; captureFilter = 'none; PID tree is selected after process creation'; commandLineAuditChanged = $false }
    Write-Evidence ('Unfiltered native Process Monitor backing-file capture is active before SCM start; signature verified; sentinel probe emitted; version=' + $version)
  } catch {
    Write-TelemetryRecord @{ kind = 'native-dll-loader-trace-start'; tool = 'Sysinternals Process Monitor'; active = $false; failureType = $_.Exception.GetType().FullName; failureMessage = [string]$_.Exception.Message; downloadUri = $downloadUri; pmlPath = $script:nativeLoaderPmlPath; commandLineAuditChanged = $false }
    throw ('Native DLL-loader diagnostics unavailable before service startup: ' + $_.Exception.Message)
  } finally {
    Remove-Item -LiteralPath $archivePath -Force -ErrorAction SilentlyContinue
  }
}
function Stop-NativeDllLoaderTrace {
  if ($script:nativeLoaderStopped -or -not $script:nativeLoaderExecutable) { return }
  $script:nativeLoaderStopped = $true
  $stoppedAt = [DateTimeOffset]::UtcNow.ToString('o')
  $fullCsv = Join-Path $script:telemetryDirectory 'process-monitor-export-full.csv'
  $filteredCsv = Join-Path $script:telemetryDirectory 'process-monitor-service-process-tree.csv'
  try {
    if ($script:nativeLoaderCaptureActive) {
      $stopOutput = @(& $script:nativeLoaderExecutable '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
      $stopExitCode = $LASTEXITCODE
      $script:nativeLoaderCaptureActive = $false
      if ($stopExitCode -ne 0) { throw ('Procmon terminate failed with exit code ' + $stopExitCode + ': ' + ($stopOutput -join '; ')) }
    }
    if (-not (Test-Path -LiteralPath $script:nativeLoaderPmlPath -PathType Leaf) -or (Get-Item -LiteralPath $script:nativeLoaderPmlPath).Length -le 0) {
      throw 'Procmon backing trace is missing or empty after capture stopped.'
    }
    $exportArguments = '/AcceptEula /Quiet /OpenLog "' + $script:nativeLoaderPmlPath + '" /SaveAs "' + $fullCsv + '"'
    $export = Start-Process -FilePath $script:nativeLoaderExecutable -ArgumentList $exportArguments -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $fullCsv -PathType Leaf)) {
      throw ('Procmon CSV export failed; exitCode=' + $export.ExitCode)
    }
    $pidHintsPath = Join-Path $script:telemetryDirectory 'service-process-pid-hints.json'
    $pidHints = @($script:observedProcessRecords.Values | Where-Object {
      $_.ProcessName -ieq 'pythonservice.exe' -or $_.ExecutablePath -match '(?i)pythonservice\.exe$'
    } | ForEach-Object { [int]$_.ProcessId } | Sort-Object -Unique)
    $pidHintsJson = ConvertTo-Json -InputObject ([int[]]$pidHints) -Compress
    Set-Content -LiteralPath $pidHintsPath -Value $pidHintsJson -Encoding ascii
    $filterScript = Join-Path $repoRoot 'scripts\mt5-bridge\filter_procmon_process_tree.py'
    $filterOutput = @(& $python $filterScript $fullCsv $filteredCsv $script:nativeLoaderExpectedImage $script:nativeLoaderSentinelPath $pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
    $filterExitCode = $LASTEXITCODE
    if ($filterExitCode -ne 0 -or $filterOutput.Count -eq 0) { throw ('PID-based Procmon evidence filtering failed; exitCode=' + $filterExitCode + '; ' + ($filterOutput -join '; ')) }
    $summary = ($filterOutput | Select-Object -Last 1) | ConvertFrom-Json -ErrorAction Stop
    $verified = ($summary.captureSentinelObserved -eq $true -and @($summary.rootPids).Count -gt 0 -and [int]$summary.targetEventCount -gt 0 -and (Test-Path -LiteralPath $filteredCsv -PathType Leaf))
    $status = if ($verified) { 'complete-target-pid-verified' } else { 'inconclusive-capture-or-target-process-not-observed' }
    Write-TelemetryRecord @{ kind = 'native-dll-loader-trace-result'; status = $status; tool = 'Sysinternals Process Monitor'; stoppedAtUtc = $stoppedAt; captureStartedAtUtc = $script:nativeLoaderCaptureStartedAtUtc; pmlPath = $script:nativeLoaderPmlPath; pmlBytes = (Get-Item -LiteralPath $script:nativeLoaderPmlPath).Length; pmlSha256 = (Get-FileHash -LiteralPath $script:nativeLoaderPmlPath -Algorithm SHA256).Hash; unfilteredSourceEventCount = [int]$summary.sourceEventCount; rootPids = @($summary.rootPids); processTreePids = @($summary.processTreePids); targetEventCount = [int]$summary.targetEventCount; operationCounts = $summary.operationCounts; captureSentinelObserved = [bool]$summary.captureSentinelObserved; csvPath = $filteredCsv; summaryPath = (Join-Path $script:telemetryDirectory 'process-monitor-summary.json'); csvColumns = @($summary.csvColumns); pidSelection = 'resolved after Process Start using exact executable in command line and independent WMI PID hints; child PIDs followed by Procmon Parent PID'; pmlPreserved = $true }
    Write-Evidence ('Process Monitor export analyzed by actual PID tree; root PIDs=' + (@($summary.rootPids) -join ',') + '; family events=' + $summary.targetEventCount + '; sentinel=' + $summary.captureSentinelObserved + '; PML preserved=' + $script:nativeLoaderPmlPath)
    Remove-Item -LiteralPath $fullCsv, $pidHintsPath -Force -ErrorAction SilentlyContinue
  } catch {
    Write-TelemetryRecord @{ kind = 'native-dll-loader-trace-result'; status = 'unavailable-or-unverified'; tool = 'Sysinternals Process Monitor'; stoppedAtUtc = $stoppedAt; exceptionType = $_.Exception.GetType().FullName; message = [string]$_.Exception.Message; pmlPath = $script:nativeLoaderPmlPath; pmlPreserved = [bool](Test-Path -LiteralPath $script:nativeLoaderPmlPath); filteredCsvPath = $filteredCsv }
    Write-Evidence ('Native Process Monitor PID-tree evidence could not be verified: ' + $_.Exception.GetType().Name + '; PML=' + $script:nativeLoaderPmlPath)
    Remove-Item -LiteralPath $fullCsv -Force -ErrorAction SilentlyContinue
  } finally {
    Remove-Item -LiteralPath (Join-Path $script:telemetryDirectory 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $script:telemetryDirectory 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  }
}
function Start-IndependentProcessTrace {
  $script:processTraceName = 'VeltrixEyeProc' + [guid]::NewGuid().ToString('N')
  $script:processTracePath = Join-Path $script:telemetryDirectory 'kernel-process.etl'
  $result = Invoke-TelemetryCommand 'logman.exe' @('start', $script:processTraceName, '-p', 'Microsoft-Windows-Kernel-Process', '0x10', '5', '-o', $script:processTracePath, '-ets')
  $script:processTraceActive = ($result.ExitCode -eq 0)
  Write-TelemetryRecord @{ kind = 'independent-process-trace-start'; provider = 'Microsoft-Windows-Kernel-Process'; keywordMask = '0x10'; level = 5; session = $script:processTraceName; path = $script:processTracePath; exitCode = $result.ExitCode; output = $result.Output; active = $script:processTraceActive }
  if ($script:processTraceActive) { Write-Evidence 'Independent Kernel-Process ETW trace started before the SCM start request.' }
  else { Write-Evidence ('Independent Kernel-Process ETW trace unavailable; logman exit=' + $result.ExitCode) }
}
function Stop-IndependentProcessTrace {
  if (-not $script:processTraceName) { return }
  if ($script:processTraceActive) {
    $result = Invoke-TelemetryCommand 'logman.exe' @('stop', $script:processTraceName, '-ets')
    Write-TelemetryRecord @{ kind = 'independent-process-trace-stop'; session = $script:processTraceName; exitCode = $result.ExitCode; output = $result.Output }
    if ($result.ExitCode -ne 0) {
      $retry = Invoke-TelemetryCommand 'logman.exe' @('stop', $script:processTraceName, '-ets')
      Write-TelemetryRecord @{ kind = 'independent-process-trace-stop-retry'; session = $script:processTraceName; exitCode = $retry.ExitCode; output = $retry.Output }
      if ($retry.ExitCode -ne 0) {
        $script:processTraceActive = $true
        Write-TelemetryRecord @{ kind = 'independent-process-trace-decode'; status = 'unavailable'; reason = 'ETW session stop failed twice; runner disposal is relied upon to end its ephemeral session.' }
        Remove-Item -LiteralPath $script:processTracePath -Force -ErrorAction SilentlyContinue
        return
      }
    }
    $script:processTraceActive = $false
  }
  if (-not (Test-Path -LiteralPath $script:processTracePath -PathType Leaf)) {
    Write-TelemetryRecord @{ kind = 'independent-process-trace-decode'; status = 'unavailable'; reason = 'ETL file was not produced.' }
    return
  }
  try {
    $matchedCount = 0
    $trackedProcessIds = @{}
    foreach ($traceEvent in Get-WinEvent -Path $script:processTracePath -Oldest -ErrorAction Stop) {
      $xml = [xml]$traceEvent.ToXml()
      $eventData = @{}
      foreach ($node in @($xml.Event.EventData.Data)) {
        if ($node.Name -and [string]$node.Name -notmatch '(?i)command.?line') { $eventData[[string]$node.Name] = [string]$node.InnerText }
      }
      $imageValues = @($eventData.GetEnumerator() | Where-Object { $_.Key -match '(?i)image|processname|filename' } | ForEach-Object { [string]$_.Value })
      $imageText = $imageValues -join ';'
      $pidValue = @($eventData.GetEnumerator() | Where-Object { $_.Key -match '^(?i:ProcessID|ProcessId|PID)$' } | Select-Object -First 1 | ForEach-Object { $_.Value }) | Select-Object -First 1
      $parentValue = @($eventData.GetEnumerator() | Where-Object { $_.Key -match '(?i)Parent.*ProcessID|ParentProcessId|CreatorProcessId' } | Select-Object -First 1 | ForEach-Object { $_.Value }) | Select-Object -First 1
      $matchesServiceImage = ($imageText -match '(?i)pythonservice\.exe|python\.exe' -or $imageText -like ('*' + $root + '*'))
      if ($matchesServiceImage -and $pidValue) { $trackedProcessIds[[string]$pidValue] = $true }
      if (-not $matchesServiceImage -and (-not $pidValue -or -not $trackedProcessIds.ContainsKey([string]$pidValue))) { continue }
      Write-TelemetryRecord @{ kind = 'independent-process-etw-event'; provider = [string]$traceEvent.ProviderName; eventId = [int]$traceEvent.Id; timeCreatedUtc = $traceEvent.TimeCreated.ToUniversalTime().ToString('o'); processId = $pidValue; parentProcessId = $parentValue; image = $imageText; eventData = $eventData }
      $etwNotice = ('UTC=' + $traceEvent.TimeCreated.ToUniversalTime().ToString('o') + '; eventID=' + $traceEvent.Id + '; PID=' + $pidValue + '; parentPID=' + $parentValue + '; image=' + $imageText).Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Output ('::notice title=Kernel process ETW event::' + $etwNotice)
      $matchedCount++
    }
    Write-TelemetryRecord @{ kind = 'independent-process-trace-decode'; status = 'complete'; matchedProcessEventCount = $matchedCount; path = $script:processTracePath }
    Write-Evidence ('Independent Kernel-Process ETW decode completed; matching events=' + $matchedCount)
  } catch {
    Write-TelemetryRecord @{ kind = 'independent-process-trace-decode'; status = 'unavailable'; path = $script:processTracePath; exceptionType = $_.Exception.GetType().FullName; message = $_.Exception.Message }
    Write-Evidence ('Independent Kernel-Process ETW decode unavailable: ' + $_.Exception.GetType().Name)
  } finally {
    Remove-Item -LiteralPath $script:processTracePath -Force -ErrorAction SilentlyContinue
  }
}
function Collect-WindowsStartupEvents {
  if ($script:startupEventsCollected) { return }
  $script:startupEventsCollected = $true
  Stop-IndependentProcessTrace
  $collectedAt = Get-Date
  $querySummary = [Collections.Generic.List[object]]::new()
  foreach ($logName in @('System', 'Application', 'Security', 'Microsoft-Windows-CodeIntegrity/Operational',
      'Microsoft-Windows-AppLocker/EXE and DLL', 'Microsoft-Windows-User Profile Service/Operational')) {
    try {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = $logName; StartTime = $runStartedAt; EndTime = $collectedAt } -ErrorAction Stop)
      $matchingCount = 0
      foreach ($event in $events) {
        $xml = [xml]$event.ToXml()
        $eventData = @{}
        foreach ($node in @($xml.Event.EventData.Data)) {
          if ($node.Name) { $eventData[[string]$node.Name] = [string]$node.InnerText }
        }
        $dataText = ($eventData.GetEnumerator() | ForEach-Object { [string]$_.Key + '=' + [string]$_.Value }) -join '; '
        $message = [string]$event.Message
        $searchText = $message + '; ' + $dataText + '; ' + [string]$event.ProviderName
        $relevant = $false
        if ($logName -eq 'System') {
          $relevant = (($event.ProviderName -match 'Service Control Manager' -and $event.Id -in @(7000,7001,7009,7011,7023,7024,7026,7027,7031,7034,7036,7038,7041,7045) -and ($searchText.Contains($serviceName) -or $searchText.Contains($serviceDisplayName))) -or
            $searchText.Contains($serviceName) -or $searchText.Contains($serviceDisplayName) -or ($serviceImage -and $searchText.Contains($serviceImage)) -or $searchText.Contains('pythonservice.exe') -or $searchText.Contains($pythonRuntimeDllName))
        } elseif ($logName -eq 'Security') {
          $logonType = [string]$eventData['LogonType']
          $targetUser = ([string]$eventData['TargetUserName'] + '\' + [string]$eventData['TargetDomainName'] + ';' + [string]$eventData['SubjectUserName'] + '\' + [string]$eventData['SubjectDomainName'])
          if ($event.Id -in @(4624,4625) -and $logonType -eq '5') { $relevant = $true }
          if ($event.Id -in @(4634,4647,4648,4672) -and ($targetUser -match '(?i)VeltrixEyeMT5Bridge|NT SERVICE')) { $relevant = $true }
          if ($event.Id -eq 4688) {
            $newImage = [string]$eventData['NewProcessName']
            if ($newImage -match '(?i)pythonservice\.exe|python\.exe' -or $newImage.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { $relevant = $true }
          }
        } else {
          $relevant = ($searchText -match ('(?i)VeltrixEyeMT5Bridge|pythonservice\.exe|' + [regex]::Escape($pythonRuntimeDllName) + '|Application Error|Windows Error Reporting|CodeIntegrity|AppLocker|User Profile Service'))
        }
        if (-not $relevant) { continue }
        $message = $message.Replace($syntheticSecret, '[REDACTED]')
        $record = @{
          kind = 'windows-event'; logName = $logName; provider = [string]$event.ProviderName
          eventId = [int]$event.Id; recordId = [long]$event.RecordId
          timeCreatedUtc = $event.TimeCreated.ToUniversalTime().ToString('o')
          level = [string]$event.LevelDisplayName; eventProcessId = [string]$xml.Event.System.Execution.ProcessID
          eventThreadId = [string]$xml.Event.System.Execution.ThreadID
          processId = [string]$eventData['NewProcessId']; parentProcessId = [string]$eventData['CreatorProcessId']
          executablePath = [string]$eventData['NewProcessName']; eventData = $eventData; message = $message
        }
        Write-TelemetryRecord $record
        $eventNoticeTitle = ('Windows event ' + $logName + ' ' + $event.ProviderName + ' ID ' + $event.Id + ' UTC ' + $event.TimeCreated.ToUniversalTime().ToString('o')).Replace('%', '%25').Replace(':', '%3A').Replace(',', '%2C')
        $eventNoticeBody = ('PID=' + $record.processId + '; parentPID=' + $record.parentProcessId + '; image=' + $record.executablePath + "`n" + $message).Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
        Write-Output ('::notice title=' + $eventNoticeTitle + '::' + $eventNoticeBody)
        $matchingCount++
      }
      $querySummary.Add([pscustomobject]@{ logName = $logName; status = 'queried'; matchedEvents = $matchingCount; totalEventsInWindow = $events.Count })
    } catch {
      $status = if ($_.Exception.GetType().Name -match 'NoMatchingEventsFound' -or $_.Exception.Message -match '(?i)no events were found') { 'no-events-in-window' } else { 'query-failed' }
      $querySummary.Add([pscustomobject]@{ logName = $logName; status = $status; exceptionType = $_.Exception.GetType().FullName; message = $_.Exception.Message })
      Write-TelemetryRecord @{ kind = 'windows-event-query'; logName = $logName; status = $status; exceptionType = $_.Exception.GetType().FullName; message = $_.Exception.Message }
    }
  }
  Write-TelemetryRecord @{ kind = 'windows-event-query-summary'; collectedAtUtc = $collectedAt.ToUniversalTime().ToString('o'); querySummary = @($querySummary.ToArray()) }
  $script:telemetrySummary = @($querySummary.ToArray())
  $queryOutcomeText = (($querySummary | ForEach-Object { $_.logName + ':' + $_.status + ':' + $_.matchedEvents }) -join ', ')
  Write-Evidence ('Collected related Windows event evidence; see JSONL telemetry artifact. Query outcomes=' + $queryOutcomeText)
  $traceOutcome = if ($script:processTraceName) { 'decoded/removed or unavailable; see ETW trace status record' } else { 'not started' }
  $notice = ($queryOutcomeText + '; Kernel-Process ETW=' + $traceOutcome).Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
  Write-Output ('::notice title=Windows startup telemetry collection::' + $notice)
}
function Invoke-PythonCapture([string]$Executable, [string[]]$Arguments) {
  $start = [Diagnostics.ProcessStartInfo]::new($Executable)
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  if (-not $process.Start()) { throw 'Python diagnostic process could not start.' }
  $stdoutTask = $process.StandardOutput.ReadToEndAsync()
  $stderrTask = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit(15000)) {
    try { $process.Kill($true) } catch { }
    throw 'Python diagnostic process exceeded its bounded deadline.'
  }
  $stdout = $stdoutTask.GetAwaiter().GetResult()
  $stderr = $stderrTask.GetAwaiter().GetResult()
  if ($process.ExitCode -ne 0) {
    $detail = (($stdout + ' ' + $stderr).Trim() -replace '[\r\n]+', ' ')
    if ($detail.Length -gt 300) { $detail = $detail.Substring(0, 300) }
    throw ("Python diagnostic process failed with exit code {0}: {1}" -f $process.ExitCode, $detail)
  }
  return $stdout.Trim()
}
function Wait-ServiceState([string]$State, [int]$TimeoutSeconds) {
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  do {
    $service = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue
    if ($service -and $service.State -eq $State) { return $service }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "Installed service did not reach expected state: $State"
}
function Invoke-InteractiveServiceHostDiagnostic {
  $interactiveIdentity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $startedAt = [DateTimeOffset]::UtcNow.ToString('o')
  $process = Start-Process -FilePath $serviceImage -WorkingDirectory (Join-Path $env:SystemRoot 'System32') -PassThru
  $interactivePid = [int]$process.Id
  $ownerName = '[process exited before identity query]'
  $processInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $interactivePid) -ErrorAction SilentlyContinue
  if ($processInfo) {
    $owner = Invoke-CimMethod -InputObject $processInfo -MethodName GetOwner -ErrorAction SilentlyContinue
    if ($owner) { $ownerName = if ($owner.Domain) { $owner.Domain + '\' + $owner.User } else { [string]$owner.User } }
  }
  $exited = $process.WaitForExit(15000)
  if (-not $exited) {
    Stop-Process -Id $interactivePid -Force -ErrorAction SilentlyContinue
    $process.WaitForExit(5000) | Out-Null
  }
  $exitCode = if ($process.HasExited) { [int]$process.ExitCode } else { $null }
  Write-TelemetryRecord @{ kind = 'interactive-pythonservice-comparison'; startedAtUtc = $startedAt; completedAtUtc = [DateTimeOffset]::UtcNow.ToString('o'); image = $serviceImage; arguments = @(); workingDirectory = (Join-Path $env:SystemRoot 'System32'); registryServiceName = $serviceName; registryRuntimeConfigurationSame = $true; identity = $interactiveIdentity; processOwner = $ownerName; processId = $interactivePid; completedWithinTimeout = [bool]$exited; exitCode = $exitCode; forcedTermination = (-not $exited); note = 'Same installed service-host image and service registry configuration; launched directly outside SCM under the administrator test identity.' }
  Write-Evidence ('Interactive same-image host comparison: PID=' + $interactivePid + '; owner=' + $ownerName + '; exited=' + $exited + '; exitCode=' + $exitCode + '; image=' + $serviceImage + '; config uses the installed service registry values.')
}
function Invoke-MinimalPywin32ServiceDiagnostic {
  $script:probeServiceName = 'VxPywinProbe' + [guid]::NewGuid().ToString('N').Substring(0, 8)
  $script:probeServiceScript = Join-Path $bridgeDirectory ($script:probeServiceName + '.py')
  if (Get-Service -Name $script:probeServiceName -ErrorAction SilentlyContinue) { throw 'Random minimal pywin32 probe service name unexpectedly exists.' }
  $probeCode = @"
import servicemanager
import win32event
import win32service
import win32serviceutil
class MinimalPywin32Probe(win32serviceutil.ServiceFramework):
    _svc_name_ = '$($script:probeServiceName)'
    _svc_display_name_ = '$($script:probeServiceName)'
    def __init__(self, args):
        super().__init__(args)
        self._stop_event = win32event.CreateEvent(None, 1, 0, None)
    def SvcStop(self):
        self.ReportServiceStatus(win32service.SERVICE_STOP_PENDING)
        win32event.SetEvent(self._stop_event)
    def SvcDoRun(self):
        servicemanager.LogInfoMsg('VeltrixEye minimal pywin32 diagnostic service started')
        win32event.WaitForSingleObject(self._stop_event, win32event.INFINITE)
if __name__ == '__main__':
    win32serviceutil.HandleCommandLine(MinimalPywin32Probe)
"@
  Set-Content -LiteralPath $script:probeServiceScript -Value $probeCode -Encoding ascii
  $probeInstallOutput = @(& $servicePython $script:probeServiceScript install 2>&1 | ForEach-Object { [string]$_ })
  $probeInstallExit = $LASTEXITCODE
  $probeService = Get-CimInstance Win32_Service -Filter "Name='$($script:probeServiceName)'" -ErrorAction SilentlyContinue
  $script:probeServiceInstalled = [bool]$probeService
  Write-TelemetryRecord @{ kind = 'minimal-pywin32-service-comparison'; phase = 'registered'; serviceName = $script:probeServiceName; installExitCode = $probeInstallExit; installOutput = ($probeInstallOutput -join '; '); image = [string]$probeService.PathName; interpreter = $servicePython; accountRequested = $serviceAccount; targetServiceIdentityPreserved = $serviceAccount }
  if ($probeInstallExit -ne 0 -or -not $probeService) { throw 'Minimal pywin32 diagnostic service did not register.' }
  # A virtual service account is name-bound: SCM rejects assigning the main
  # service's NT SERVICE\VeltrixEyeMT5Bridge identity to this differently
  # named diagnostic service (error 1057). Use the probe's own virtual account
  # for the host comparison; the real installed-service test below still proves
  # the designated production service identity end-to-end.
  $probeIdentity = 'NT SERVICE\' + $script:probeServiceName
  $configOutput = @(& sc.exe config $script:probeServiceName 'obj=' $probeIdentity 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
  $configExit = $LASTEXITCODE
  if ($configExit -ne 0) { throw ('Minimal pywin32 probe virtual-account configuration failed: ' + ($configOutput -join '; ')) }
  $sidOutput = @(& sc.exe sidtype $script:probeServiceName unrestricted 2>&1 | ForEach-Object { [string]$_ })
  $sidExit = $LASTEXITCODE
  if ($sidExit -ne 0) { throw ('Minimal pywin32 service SID configuration failed: ' + ($sidOutput -join '; ')) }
  $probeRegistryPath = "HKLM:\SYSTEM\CurrentControlSet\Services\$($script:probeServiceName)"
  $probeRuntimePath = 'PATH=' + $pythonBasePrefix
  New-ItemProperty -Path $probeRegistryPath -Name Environment -Value @($probeRuntimePath) `
    -PropertyType MultiString -Force | Out-Null
  Write-TelemetryRecord @{ kind = 'minimal-pywin32-service-comparison'; phase = 'configured'; serviceName = $script:probeServiceName; serviceIdentity = $probeIdentity; runtimeEnvironment = $probeRuntimePath; machinePathChanged = $false }
  Start-Service -Name $script:probeServiceName -ErrorAction Stop
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  do {
    $probeService = Get-CimInstance Win32_Service -Filter "Name='$($script:probeServiceName)'" -ErrorAction SilentlyContinue
    if ($probeService -and $probeService.State -eq 'Running') { break }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $deadline)
  if (-not $probeService -or $probeService.State -ne 'Running') { throw 'Minimal pywin32 service did not reach SCM Running.' }
  $probeProcess = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f [int]$probeService.ProcessId) -ErrorAction Stop
  $probeOwner = Invoke-CimMethod -InputObject $probeProcess -MethodName GetOwner -ErrorAction Stop
  $probeOwnerName = if ($probeOwner.Domain) { $probeOwner.Domain + '\' + $probeOwner.User } else { [string]$probeOwner.User }
  Write-TelemetryRecord @{ kind = 'minimal-pywin32-service-comparison'; phase = 'running'; serviceName = $script:probeServiceName; processId = [int]$probeService.ProcessId; processImage = [string]$probeProcess.ExecutablePath; serviceIdentity = [string]$probeService.StartName; processIdentity = $probeOwnerName; interpreter = $servicePython; pywin32Version = $pythonRuntimeEvidence; productionIdentityApplicable = $false; productionIdentityReason = 'SCM virtual service accounts are name-bound; a separate probe must use its own NT SERVICE account (1057 when assigning the production service identity)' }
  if ($probeService.StartName -cne $probeIdentity -or $probeOwnerName -cne $probeIdentity) { throw 'Minimal pywin32 service did not run under its own name-bound virtual service identity.' }
  Write-Evidence ('Minimal isolated pywin32 service reached SCM Running; PID=' + $probeService.ProcessId + '; owner=' + $probeOwnerName + '; image=' + $probeProcess.ExecutablePath + '; app and MT5 modules are not imported.')
  Write-Evidence ('Minimal pywin32 comparison uses ' + $probeIdentity + ' because SCM rejects using the production service''s name-bound virtual account on this differently named probe; the installed service is separately verified under ' + $serviceAccount + '.')
  Stop-Service -Name $script:probeServiceName -ErrorAction Stop
  $stopDeadline = [DateTime]::UtcNow.AddSeconds(20)
  do {
    $probeService = Get-CimInstance Win32_Service -Filter "Name='$($script:probeServiceName)'" -ErrorAction SilentlyContinue
    if ($probeService -and $probeService.State -eq 'Stopped') { break }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $stopDeadline)
  if (-not $probeService -or $probeService.State -ne 'Stopped') { throw 'Minimal pywin32 service did not stop cleanly.' }
  Write-TelemetryRecord @{ kind = 'minimal-pywin32-service-comparison'; phase = 'stopped'; serviceName = $script:probeServiceName; completedAtUtc = [DateTimeOffset]::UtcNow.ToString('o'); state = [string]$probeService.State }
}
function Invoke-ServicePipe([string]$Operation, [string]$Value = '') {
  $python = Join-Path $environmentDirectory 'Scripts\python.exe'
  if ($Operation -eq 'store') {
    $code = 'import sys;sys.path.insert(0,sys.argv[1]);from credential_provisioning import provision_from_operator;provision_from_operator(sys.argv[2],"text",sys.stdin.readline().rstrip())'
  } else {
    $code = 'import sys;sys.path.insert(0,sys.argv[1]);from credential_provisioning import delete_from_operator;delete_from_operator(sys.argv[2])'
  }
  $start = [Diagnostics.ProcessStartInfo]::new($python)
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.WorkingDirectory = $bridgeDirectory
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.ArgumentList.Add('-c')
  $start.ArgumentList.Add($code)
  $start.ArgumentList.Add($bridgeDirectory)
  $start.ArgumentList.Add($target)
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  if (-not $process.Start()) { throw 'Operator pipe client could not start.' }
  if ($Operation -eq 'store') { $process.StandardInput.WriteLine($Value) }
  $process.StandardInput.Close()
  if (-not $process.WaitForExit(15000)) {
    try { $process.Kill($true) } catch { }
    throw 'Operator pipe client exceeded its bounded deadline.'
  }
  if ($process.ExitCode -ne 0) { throw 'Operator pipe operation failed; command output is withheld.' }
}
function Receive-ServiceProcessStartEvent {
  try {
    return $script:startWatcher.WaitForNextEvent()
  } catch [System.Management.ManagementException] {
    $statusName = [string]$_.Exception.ErrorCode
    if ($statusName -match '(?i)timed.?out|timeout') { return $null }
    throw
  }
}
function Record-ServiceProcessStartEvent($ProcessStartEvent) {
  $startedPid = [int]$ProcessStartEvent.ProcessID
  $processCreatedAt = '[WMI timestamp unavailable]'
  if ($ProcessStartEvent.TIME_CREATED) {
    try { $processCreatedAt = [DateTime]::FromFileTimeUtc([long]$ProcessStartEvent.TIME_CREATED).ToString('o') } catch { }
  }
  $startedProcess = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $startedPid) -ErrorAction SilentlyContinue
  $startedOwner = if ($startedProcess) { Invoke-CimMethod -InputObject $startedProcess -MethodName GetOwner -ErrorAction SilentlyContinue } else { $null }
  $startedUser = if ($startedOwner -and $startedOwner.Domain) { $startedOwner.Domain + '\' + $startedOwner.User } elseif ($startedOwner) { $startedOwner.User } else { '[process exited before identity query]' }
  $startedImage = if ($startedProcess -and $startedProcess.ExecutablePath) { ([string]$startedProcess.ExecutablePath).Replace($root, '[TEST_ROOT]') } else { '[process exited before image query]' }
  if (-not $script:observedProcessRecords.ContainsKey($startedPid)) {
    $script:observedProcessRecords[$startedPid] = [pscustomobject]@{
      ProcessName = [string]$ProcessStartEvent.ProcessName; ProcessId = $startedPid
      IdentityMatchesServiceAccount = $(if ($startedUser -like '*\*') { $startedUser -ieq $serviceAccount } else { $null })
      ParentProcessId = [int]$ProcessStartEvent.ParentProcessID; ProcessCreatedAtUtc = $processCreatedAt
      FirstObservedAtUtc = [DateTimeOffset]::UtcNow.ToString('o'); ExecutablePath = $startedImage
      Identity = $startedUser; AliveAtFirstObservation = [bool]$startedProcess
      LastSeenAtUtc = $(if ($startedProcess) { [DateTimeOffset]::UtcNow.ToString('o') } else { $null })
      ExitedAtUtc = $(if (-not $startedProcess) { [DateTimeOffset]::UtcNow.ToString('o') } else { $null })
    }
    Write-Evidence ("Process-start event: createdUTC={0}; observedUTC={1}; name={2}; pid={3}; parentPid={4}; image={5}; identity={6}; aliveAtObservation={7}" -f
      $processCreatedAt, $script:observedProcessRecords[$startedPid].FirstObservedAtUtc,
      $ProcessStartEvent.ProcessName, $startedPid, $ProcessStartEvent.ParentProcessID, $startedImage, $startedUser, [bool]$startedProcess)
    Write-TelemetryRecord @{ kind = 'wmi-process-start'; provider = 'Win32_ProcessStartTrace'; eventCreatedAtUtc = $processCreatedAt; observedAtUtc = $script:observedProcessRecords[$startedPid].FirstObservedAtUtc; processName = [string]$ProcessStartEvent.ProcessName; processId = $startedPid; parentProcessId = [int]$ProcessStartEvent.ParentProcessID; executablePath = $startedImage; identity = $startedUser; observerRegisteredAtUtc = $script:startEventRegisteredAt; startRequestAtUtc = $script:startRequestIssuedAt }
    $wmiNotice = ('createdUTC=' + $processCreatedAt + '; observedUTC=' + $script:observedProcessRecords[$startedPid].FirstObservedAtUtc + '; image=' + $startedImage + '; PID=' + $startedPid + '; parentPID=' + $ProcessStartEvent.ParentProcessID + '; identity=' + $startedUser).Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
    Write-Output ('::notice title=WMI process-start event::' + $wmiNotice)
  }
}
function Assert-InstalledAcls {
  $serviceSid = ([Security.Principal.NTAccount]::new($serviceAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
  $allowedSids = @($serviceSid, 'S-1-5-18', 'S-1-5-32-544')
  $forbiddenSids = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545')
  foreach ($item in @(
    @{ Path = $bridgeDirectory; Required = [Security.AccessControl.FileSystemRights]::ReadAndExecute },
    @{ Path = $environmentDirectory; Required = [Security.AccessControl.FileSystemRights]::ReadAndExecute },
    @{ Path = $configPath; Required = [Security.AccessControl.FileSystemRights]::Read }
  )) {
    $acl = Get-Acl -LiteralPath $item.Path
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $sids = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (@($sids | Where-Object { $_ -in $forbiddenSids }).Count -gt 0) {
      throw "Installer left a broad principal on a protected path: $($item.Path)"
    }
    if (@($sids | Where-Object { $_ -notin $allowedSids }).Count -gt 0) {
      throw "Installer introduced an unexpected ACL principal on a protected path: $($item.Path)"
    }
    $serviceRules = @($rules | Where-Object {
      $_.IdentityReference.Value -eq $serviceSid -and $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow
    })
    if ($serviceRules.Count -eq 0 -or -not (($serviceRules[0].FileSystemRights -band $item.Required) -eq $item.Required)) {
      throw "Service identity is missing required least-privilege access: $($item.Path)"
    }
  }
  foreach ($directory in @($bridgeDirectory, $environmentDirectory)) {
    foreach ($file in Get-ChildItem -LiteralPath $directory -File -Recurse -Force) {
      $fileAcl = Get-Acl -LiteralPath $file.FullName
      $fileRules = @($fileAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
      $fileSids = @($fileRules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
      if (@($fileSids | Where-Object { $_ -in $forbiddenSids }).Count -gt 0 -or
          @($fileSids | Where-Object { $_ -notin $allowedSids }).Count -gt 0) {
        throw 'Installer left an unexpected or broad principal on a protected deployment file.'
      }
      $serviceFileRules = @($fileRules | Where-Object {
        $_.IdentityReference.Value -eq $serviceSid -and $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow
      })
      $requiredFileRights = [Security.AccessControl.FileSystemRights]::ReadAndExecute
      if ($serviceFileRules.Count -eq 0 -or -not (($serviceFileRules[0].FileSystemRights -band $requiredFileRights) -eq $requiredFileRights)) {
        throw 'Installer did not grant the service SID read/execute access to every protected deployment file.'
      }
    }
  }
  Write-Evidence ("Installer filesystem ACLs verified for service SID {0}; broad user principals absent." -f $serviceSid)
}
function Assert-PipeAcl {
  $python = Join-Path $environmentDirectory 'Scripts\python.exe'
  $code = @'
import sys
import win32con, win32file, win32pipe, win32security
name = r"\\.\pipe\VeltrixEyeMT5Bridge.CredentialProvision.v1"
pipe = win32file.CreateFile(name, win32con.GENERIC_READ | win32con.GENERIC_WRITE | 0x00020000, 0, None, win32con.OPEN_EXISTING, 0, None)
try:
    sd = win32security.GetSecurityInfo(pipe, getattr(win32security, "SE_KERNEL_OBJECT", 6), win32security.DACL_SECURITY_INFORMATION)
    dacl = sd.GetSecurityDescriptorDacl()
    actual = set()
    for index in range(dacl.GetAceCount()):
        ace = dacl.GetAce(index)
        if ace[0][0] != win32security.ACCESS_ALLOWED_ACE_TYPE:
            raise SystemExit("unexpected named-pipe ACL ACE type")
        actual.add(win32security.ConvertSidToStringSid(ace[1]))
    expected = set()
    for account in ("NT AUTHORITY\\SYSTEM", "BUILTIN\\Administrators", "NT SERVICE\\VeltrixEyeMT5Bridge"):
        sid, _, _ = win32security.LookupAccountName(None, account)
        expected.add(win32security.ConvertSidToStringSid(sid))
    if actual != expected:
        raise SystemExit("named-pipe DACL principal set differs from the intended service/admin/system ACL")
    print("DACL principals: " + ",".join(sorted(actual)))
finally:
    pipe.Close()
'@
  $start = [Diagnostics.ProcessStartInfo]::new($python)
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.WorkingDirectory = $bridgeDirectory
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.ArgumentList.Add('-c')
  $start.ArgumentList.Add($code)
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  if (-not $process.Start()) { throw 'Named-pipe ACL inspection process could not start.' }
  if (-not $process.WaitForExit(10000)) { try { $process.Kill($true) } catch { }; throw 'Named-pipe ACL inspection timed out.' }
  if ($process.ExitCode -ne 0) { throw 'Actual named-pipe DACL inspection failed; details withheld.' }
  Write-Evidence ('Named-pipe DACL verified: ' + $process.StandardOutput.ReadToEnd().Trim())

  $remoteCode = @'
import sys
import pywintypes, win32con, win32file, win32pipe
win32pipe.WaitNamedPipe(r"\\.\pipe\VeltrixEyeMT5Bridge.CredentialProvision.v1", 5000)
name = r"\\localhost\pipe\VeltrixEyeMT5Bridge.CredentialProvision.v1"
try:
    handle = win32file.CreateFile(name, win32con.GENERIC_READ | win32con.GENERIC_WRITE, 0, None, win32con.OPEN_EXISTING, 0, None)
except pywintypes.error as exc:
    if exc.winerror != 5:  # ERROR_ACCESS_DENIED is expected from PIPE_REJECT_REMOTE_CLIENTS.
        raise SystemExit("loopback UNC pipe denial did not return ERROR_ACCESS_DENIED")
    print("loopback UNC remote-style client denied with ERROR_ACCESS_DENIED")
else:
    handle.Close()
    raise SystemExit("loopback UNC remote-style client unexpectedly opened the pipe")
'@
  $start = [Diagnostics.ProcessStartInfo]::new($python)
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.WorkingDirectory = $bridgeDirectory
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.ArgumentList.Add('-c')
  $start.ArgumentList.Add($remoteCode)
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  if (-not $process.Start()) { throw 'Remote-style named-pipe probe could not start.' }
  if (-not $process.WaitForExit(10000)) { try { $process.Kill($true) } catch { }; throw 'Remote-style named-pipe probe timed out.' }
  if ($process.ExitCode -ne 0) { throw 'Remote-style named-pipe rejection was not confirmed; details withheld.' }
  Write-Evidence ($process.StandardOutput.ReadToEnd().Trim())
}
function Assert-UnprivilegedClientRejected {
  $password = ConvertTo-SecureString ([guid]::NewGuid().ToString('N') + 'aA1!') -AsPlainText -Force
  New-LocalUser -Name $probeUser -Password $password -AccountNeverExpires -UserMayNotChangePassword | Out-Null
  $script:probeUserCreated = $true
  $probeCode = @'
$ErrorActionPreference = 'Stop'
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', 'VeltrixEyeMT5Bridge.CredentialProvision.v1', [IO.Pipes.PipeDirection]::InOut)
try {
  $pipe.Connect(4000)
  $body = [Text.Encoding]::UTF8.GetBytes('{"protocol":"veltrixeye.mt5-bridge.credential-provision.v1","target":"PROBE_TARGET","kind":"text","secret":"non-secret-authorization-probe"}')
  $header = [BitConverter]::GetBytes([uint32]$body.Length)
  $pipe.Write($header, 0, $header.Length); $pipe.Write($body, 0, $body.Length); $pipe.Flush()
  $responseHeader = New-Object byte[] 4; $read = $pipe.Read($responseHeader, 0, 4)
  if ($read -ne 4) { exit 12 }
  $length = [BitConverter]::ToUInt32($responseHeader, 0)
  $responseBody = New-Object byte[] $length; $offset = 0
  while ($offset -lt $length) { $count = $pipe.Read($responseBody, $offset, $length - $offset); if ($count -le 0) { exit 13 }; $offset += $count }
  $pipe.Write([byte[]](6), 0, 1); $pipe.Flush()
  $response = [Text.Encoding]::UTF8.GetString($responseBody) | ConvertFrom-Json
  if ($response.ok -eq $false) { exit 0 }
  exit 14
} catch [UnauthorizedAccessException] { exit 0 }
  catch [IO.IOException] { if (($_.Exception.HResult -band 0xffff) -eq 5) { exit 0 }; exit 15 }
  finally { $pipe.Dispose() }
'@.Replace('PROBE_TARGET', $target)
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($probeCode))
  $pwsh = (Get-Command pwsh.exe -ErrorAction Stop).Source
  $start = [Diagnostics.ProcessStartInfo]::new($pwsh)
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.UserName = $probeUser
  $start.Domain = $env:COMPUTERNAME
  $start.Password = $password
  $start.LoadUserProfile = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.ArgumentList.Add('-NoProfile')
  $start.ArgumentList.Add('-NonInteractive')
  $start.ArgumentList.Add('-EncodedCommand')
  $start.ArgumentList.Add($encoded)
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  if (-not $process.Start()) { throw 'Unprivileged named-pipe probe could not start.' }
  if (-not $process.WaitForExit(15000)) { try { $process.Kill($true) } catch { }; throw 'Unprivileged named-pipe probe timed out.' }
  if ($process.ExitCode -ne 0) { throw "Unprivileged client was not rejected as expected (safe exit code $($process.ExitCode))." }
  Write-Evidence 'Unprivileged local client was rejected by the pipe DACL or administrator/elevation check.'
}

New-Item -ItemType Directory -Path $script:telemetryDirectory -Force | Out-Null
Capture-HostTelemetryBaseline
try {
  $stage = 'preflight repository sources'
  if (-not (Test-Path -LiteralPath $sourceBridge -PathType Container)) {
    throw "Bridge source directory is missing: $sourceBridge"
  }
  foreach ($file in @('bridge.py', 'credential_provisioning.py', 'journal_backup.py',
      'provision_credential.py', 'service_runtime.py', 'windows_service.py')) {
    $sourceFile = Join-Path $sourceBridge $file
    if (-not (Test-Path -LiteralPath $sourceFile -PathType Leaf)) {
      throw "Required bridge source file is missing: $sourceFile"
    }
  }
  foreach ($script in @($installScript, $removeScript)) {
    if (-not (Test-Path -LiteralPath $script -PathType Leaf)) {
      throw "Required installer script is missing from resolved repository root: $script"
    }
  }
  Write-Evidence ("Resolved repository root and validated bridge source files: {0}" -f $repoRoot)

  $stage = 'prepare isolated directories and package'
  if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) { throw 'Ephemeral runner already has a bridge service; refusing to overwrite it.' }
  New-Item -ItemType Directory -Path $bridgeDirectory, $environmentDirectory, $configDirectory, $dataDirectory -Force | Out-Null
  Copy-Item -Path (Join-Path $sourceBridge '*.py') -Destination $bridgeDirectory
  Set-Content -LiteralPath $journalSentinel -Value 'journal-preservation-sentinel' -NoNewline -Encoding ascii
  Set-Content -LiteralPath $backupSentinel -Value 'backup-preservation-sentinel' -NoNewline -Encoding ascii
  $python = (Get-Command python.exe -ErrorAction Stop).Source
  & $python -m venv $environmentDirectory
  if ($LASTEXITCODE -ne 0) { throw 'Isolated service Python environment creation failed.' }
  $servicePython = Join-Path $environmentDirectory 'Scripts\python.exe'
  $stage = 'install isolated Windows dependencies'
  & $servicePython -m pip install --disable-pip-version-check --no-input 'pywin32==306'
  if ($LASTEXITCODE -ne 0) { throw 'Provisioning-only service dependencies failed to install.' }
  $pythonInfoCode = 'import importlib.metadata, sys, win32service; print("python=" + sys.version.split()[0] + "; pywin32_version=" + importlib.metadata.version("pywin32") + "; pywin32_path=" + str(win32service.__file__) + "; base_prefix=" + sys.base_prefix)'
  $pythonRuntimeEvidence = Invoke-PythonCapture $servicePython @('-c', $pythonInfoCode)
  $runtimeResolver = Join-Path $repoRoot 'scripts\mt5-bridge\Resolve-PythonRuntime.py'
  $runtimeLayoutJson = Invoke-PythonCapture $servicePython @($runtimeResolver)
  $runtimeLayout = $runtimeLayoutJson | ConvertFrom-Json -ErrorAction Stop
  $pythonBasePrefix = [IO.Path]::GetFullPath([string]$runtimeLayout.base_prefix)
  $basePythonDll = [IO.Path]::GetFullPath([string]$runtimeLayout.python_dll)
  $pythonRuntimeDllName = [IO.Path]::GetFileName($basePythonDll)
  if (-not (Test-Path -LiteralPath $basePythonDll -PathType Leaf) -or
      [IO.Path]::GetDirectoryName($basePythonDll) -ine $pythonBasePrefix) {
    throw 'Selected Python runtime DLL is missing or does not resolve from the selected sys.base_prefix.'
  }
  Write-TelemetryRecord @{ kind = 'python-runtime-layout'; selectedInterpreter = $servicePython; venvRoot = $environmentDirectory; basePrefix = $pythonBasePrefix; basePythonDll = $basePythonDll; basePythonDllExists = $true; pythonRuntimeEvidence = $pythonRuntimeEvidence }
  $serviceModulePreflight = Invoke-PythonCapture $servicePython @('-c', 'import sys; sys.path.insert(0, sys.argv[1]); import windows_service; print("windows_service import succeeded")', $bridgeDirectory)

  $config = [ordered]@{
    BRIDGE_STARTUP_MODE = 'provisioning-only'
    BRIDGE_SERVICE_ACCOUNT = $serviceAccount
    BRIDGE_PROVISIONING_ONLY_TARGET = $target
    BRIDGE_MUTATIONS_ENABLED = 'false'
  }
  $configPath = Join-Path $configDirectory 'bridge-provisioning-only.json'
  $config | ConvertTo-Json -Compress | Set-Content -LiteralPath $configPath -Encoding ascii

  $os = Get-CimInstance Win32_OperatingSystem
  $hostIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $hostPrincipal = [Security.Principal.WindowsPrincipal]::new($hostIdentity)
  $hostIsAdministrator = $hostPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  Write-TelemetryRecord @{ kind = 'diagnostic-host'; runnerImageOS = $env:ImageOS; runnerImageVersion = $env:ImageVersion; windowsCaption = $os.Caption; windowsVersion = $os.Version; windowsBuild = $os.BuildNumber; osArchitecture = $os.OSArchitecture; computerName = $env:COMPUTERNAME; currentIdentity = $hostIdentity.Name; administrator = $hostIsAdministrator; githubRunId = $env:GITHUB_RUN_ID; githubSha = $env:GITHUB_SHA; environment = 'fresh per-job windows-2022 hosted runner; disposable job VM' }
  Write-Evidence ("Diagnostic VM: {0} ({1}, build {2}, {3}); identity={4}; administrator={5}; runnerImage={6}/{7}" -f $os.Caption, $os.Version, $os.BuildNumber, $os.OSArchitecture, $hostIdentity.Name, $hostIsAdministrator, $env:ImageOS, $env:ImageVersion)
  if (-not $hostIsAdministrator) { throw 'Fresh Windows diagnostic runner does not have administrator access.' }
  Write-Evidence 'Mode: provisioning-only; no broker/server, terminal, TLS listener, journal, or execution settings supplied.'
  $firewallRuleId = 'VeltrixEyeMT5Bridge-mTLS-allowlist'
  $firewallBefore = @(Get-NetFirewallRule | Select-Object -ExpandProperty Name | Sort-Object -Unique)
  $machinePathBefore = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  if (@($firewallBefore | Where-Object { $_ -eq $firewallRuleId }).Count -ne 0) {
    throw 'Owned bridge firewall rule unexpectedly existed before installation.'
  }

  $stage = 'run project service installer'
  $installStartedAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
  Write-TelemetryRecord @{ kind = 'service-install-sequence'; phase = 'begin'; startedAtUtc = $installStartedAtUtc; sourceRevision = $env:GITHUB_SHA; installer = $installScript; serviceIdentity = $serviceAccount; mode = 'provisioning-only'; interpreter = $servicePython; bridgeDirectory = $bridgeDirectory; environmentDirectory = $environmentDirectory; configPath = $configPath }
  $previousInstallerDiagnostics = $env:VELTRIXEYE_INSTALLER_DIAGNOSTICS
  $env:VELTRIXEYE_INSTALLER_DIAGNOSTICS = '1'
  try {
    & $installScript -BridgeDirectory $bridgeDirectory -ConfigFile $configPath -PythonExecutable $servicePython -ServiceAccount $serviceAccount
  } finally {
    if ($null -eq $previousInstallerDiagnostics) {
      Remove-Item Env:VELTRIXEYE_INSTALLER_DIAGNOSTICS -ErrorAction SilentlyContinue
    } else {
      $env:VELTRIXEYE_INSTALLER_DIAGNOSTICS = $previousInstallerDiagnostics
    }
  }
  $serviceInstalled = $true
  $service = Get-CimInstance Win32_Service -Filter "Name='$serviceName'"
  $serviceRegistryPath = "HKLM:\SYSTEM\CurrentControlSet\Services\$serviceName"
  $serviceEnvironment = @(Get-ItemPropertyValue -LiteralPath $serviceRegistryPath -Name Environment -ErrorAction Stop)
  $expectedServicePath = 'PATH=' + $pythonBasePrefix
  if ($serviceEnvironment.Count -ne 1 -or $serviceEnvironment[0] -cne $expectedServicePath) {
    throw 'Per-service runtime PATH does not exactly match the selected interpreter sys.base_prefix.'
  }
  if ([Environment]::GetEnvironmentVariable('Path', 'Machine') -cne $machinePathBefore) {
    throw 'Installer changed the machine-wide PATH; refusing to continue.'
  }
  Write-TelemetryRecord @{ kind = 'service-runtime-environment'; registryValue = 'Environment'; registryType = 'REG_MULTI_SZ'; pathValue = $serviceEnvironment[0]; matchesSelectedBasePrefix = $true; machinePathUnchanged = $true }
  Write-Evidence ('SCM service-specific PATH is scoped to selected sys.base_prefix=' + $pythonBasePrefix + '; machine-wide PATH is unchanged.')
  Write-TelemetryRecord @{ kind = 'service-install-sequence'; phase = 'registered'; completedAtUtc = [DateTimeOffset]::UtcNow.ToString('o'); startedAtUtc = $installStartedAtUtc; serviceImage = [string]$service.PathName; serviceIdentity = [string]$service.StartName; serviceState = [string]$service.State; serviceType = [string]$service.ServiceType }
  $rootAcl = Get-Acl -LiteralPath $root
  $rootRule = [Security.AccessControl.FileSystemAccessRule]::new($serviceAccount, 'ReadAndExecute',
    [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
    [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
  $rootAcl.SetAccessRule($rootRule)
  Set-Acl -LiteralPath $root -AclObject $rootAcl
  $service = Get-CimInstance Win32_Service -Filter "Name='$serviceName'"
  if (-not $service -or $service.StartName -cne $serviceAccount) { throw 'SCM registered service identity did not match the configured virtual service identity.' }
  Write-Evidence ("Installer registered service identity: {0}" -f $service.StartName)
  Assert-InstalledAcls

  $stage = 'collect pre-start SCM diagnostics'
  # Capture non-secret configuration and access facts immediately before SCM
  # start, so a Win32 error can be separated into caller ACL, launch, logon,
  # file access, registry access, or profile initialization failures.
  $serviceSid = ([Security.Principal.NTAccount]::new($serviceAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
  foreach ($verb in @('qc', 'qsidtype', 'sdshow', 'qfailure')) {
    $lines = @(& sc.exe $verb $serviceName 2>&1)
    $status = $LASTEXITCODE
    $text = ($lines | ForEach-Object { [string]$_ }) -join '; '
    $text = $text.Replace($root, '[TEST_ROOT]')
    $script:startupDiagnostics.Add(("sc {0} exit={1}: {2}" -f $verb, $status, $text))
    if ($verb -eq 'qsidtype') { $script:serviceSidConfiguration = $text }
  }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  $script:startupDiagnostics.Add(("Caller token: isSystem={0}; adminEnabled={1}; interactive={2}" -f
    $identity.IsSystem, $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator),
    (@($identity.Groups | ForEach-Object { $_.Value }) -contains 'S-1-5-4')))

  $service = Get-CimInstance Win32_Service -Filter "Name='$serviceName'"
  $serviceImage = [string]$service.PathName
  $serviceImage = $serviceImage.Trim('"')
  $script:startupDiagnostics.Add(("Service SCM fields: type={0}; startMode={1}; startName={2}; imageExists={3}" -f
    $service.ServiceType, $service.StartMode, $service.StartName,
    (Test-Path -LiteralPath $serviceImage -PathType Leaf)))
  foreach ($filePath in @($root, $bridgeDirectory, $environmentDirectory, $configDirectory, $serviceImage, $servicePython, $configPath, $pythonBasePrefix, $basePythonDll)) {
    if (Test-Path -LiteralPath $filePath) {
      $fileAcl = Get-Acl -LiteralPath $filePath
      $allFileAces = @($fileAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
      $serviceAce = @($allFileAces | Where-Object {
        $_.IdentityReference.Value -eq $serviceSid -and $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow
      })
      $rights = if ($serviceAce.Count -gt 0) { ($serviceAce | ForEach-Object { '{0};inherited={1}' -f $_.FileSystemRights, $_.IsInherited }) -join ',' } else { 'no service-SID allow ACE' }
      $relevantSids = @($serviceSid, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-32-545', 'S-1-5-11', 'S-1-1-0')
      $otherAces = ($allFileAces | Where-Object { $_.IdentityReference.Value -in $relevantSids } |
        ForEach-Object { '{0}:{1}:{2}:inherited={3}' -f $_.IdentityReference.Value, $_.AccessControlType, $_.FileSystemRights, $_.IsInherited }) -join ','
      if ($otherAces.Length -gt 600) { $otherAces = $otherAces.Substring(0, 600) + '[TRUNCATED]' }
      $shownPath = $filePath.Replace($root, '[TEST_ROOT]')
      $owner = $fileAcl.Owner
      $script:startupDiagnostics.Add(("File ACL: {0}; owner={1}; serviceSID={2}; relevant={3}" -f $shownPath, $owner, $rights, $otherAces))
    } else {
      $script:startupDiagnostics.Add(("File missing before SCM start: {0}" -f $filePath.Replace($root, '[TEST_ROOT]')))
    }
  }
  $registryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\VeltrixEyeMT5Bridge\Parameters'
  $registryAcl = Get-Acl -LiteralPath $registryPath
  $registryAce = @($registryAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
    Where-Object { $_.IdentityReference.Value -eq $serviceSid -and $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow })
  $registryRights = if ($registryAce.Count -gt 0) { ($registryAce | ForEach-Object { [string]$_.RegistryRights }) -join ',' } else { 'no explicit service-SID allow ACE' }
  $script:startupDiagnostics.Add(("Parameters registry ACL: serviceSID={0}" -f $registryRights))
  $serviceRegistry = Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue
  $parameterRegistry = Get-ItemProperty -LiteralPath $registryPath -ErrorAction SilentlyContinue
  foreach ($name in @('PythonClass', 'PythonPath', 'PythonPathStr', 'PythonHome', 'ConfigFile')) {
    if ($name -eq 'PythonClass') {
      $classKeyPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\VeltrixEyeMT5Bridge\PythonClass'
      $classKey = Get-Item -LiteralPath $classKeyPath -ErrorAction SilentlyContinue
      $value = if ($classKey) { [string]$classKey.GetValue('') } else { '[missing PythonClass registry subkey]' }
    } else {
      $value = if ($parameterRegistry -and $parameterRegistry.PSObject.Properties[$name]) { [string]$parameterRegistry.$name } elseif ($serviceRegistry -and $serviceRegistry.PSObject.Properties[$name]) { [string]$serviceRegistry.$name } else { '[missing]' }
    }
    $value = $value.Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]')
    $script:startupDiagnostics.Add(("Service registry allowlisted value: {0}={1}" -f $name, $value))
  }
  $profile = Get-CimInstance Win32_UserProfile -ErrorAction SilentlyContinue | Where-Object { $_.SID -eq $serviceSid }
  if ($profile) {
    $script:startupDiagnostics.Add(("Service profile before start: path={0}; loaded={1}; status={2}" -f
      $profile.LocalPath, $profile.Loaded, $profile.Status))
  } else {
    $script:startupDiagnostics.Add('Service profile before start: no Win32_UserProfile entry exists for the service SID.')
  }
  $script:startupDiagnostics.Add(('Python service runtime before ACL tightening: ' + $pythonRuntimeEvidence.Replace($root, '[TEST_ROOT]')))
  $script:startupDiagnostics.Add(('Python service module preflight: ' + $serviceModulePreflight))
  Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class VeltrixEyeScmProbe{[DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern IntPtr OpenSCManager(string machine,string database,uint access);[DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern IntPtr OpenService(IntPtr scm,string name,uint access);[DllImport("advapi32.dll",SetLastError=true)]static extern bool CloseServiceHandle(IntPtr handle);public static int OpenServiceStart(string name){IntPtr scm=OpenSCManager(null,null,1);if(scm==IntPtr.Zero)return Marshal.GetLastWin32Error();IntPtr service=OpenService(scm,name,16);int error=service==IntPtr.Zero?Marshal.GetLastWin32Error():0;if(service!=IntPtr.Zero)CloseServiceHandle(service);CloseServiceHandle(scm);return error;}}'
  $openServiceError = [VeltrixEyeScmProbe]::OpenServiceStart($serviceName)
  $openServiceResult = if ($openServiceError -eq 0) { 'granted' } else { 'denied winerror=' + $openServiceError }
  $script:startupDiagnostics.Add(('Current-token OpenService(SERVICE_START): ' + $openServiceResult))
  foreach ($item in $script:startupDiagnostics) { Write-Evidence $item }

  $stage = 'register service process observer'
  Start-IndependentProcessTrace
  # System.Management's synchronous WMI watcher is queried before issuing the
  # SCM request. A successful event or bounded timeout confirms the query is
  # active; unlike a catch-time process snapshot, it retains short-lived starts.
  Add-Type -AssemblyName System.Management -ErrorAction Stop
  $processQuery = [System.Management.WqlEventQuery]::new(
    "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'")
  $script:startWatcher = [System.Management.ManagementEventWatcher]::new($processQuery)
  $script:startWatcher.Options.Timeout = [TimeSpan]::FromMilliseconds(100)
  $observerProbeEvent = Receive-ServiceProcessStartEvent
  $script:startEventRegistered = $true
  $script:startEventWasRegistered = $true
  $script:observerProbeResult = if ($observerProbeEvent) { 'event delivered during active-subscription probe' } else { 'WMI query accepted; bounded wait timed out normally' }
  if ($observerProbeEvent) {
    Write-Evidence ("Observer pre-start baseline event: name={0}; pid={1}; parentPid={2}; eventTime={3}." -f
      $observerProbeEvent.ProcessName, $observerProbeEvent.ProcessID, $observerProbeEvent.ParentProcessID, $observerProbeEvent.TIME_CREATED)
  }
  if ($observerProbeEvent) { Write-TelemetryRecord @{ kind = 'wmi-observer-probe-event'; provider = 'Win32_ProcessStartTrace'; processName = [string]$observerProbeEvent.ProcessName; processId = [int]$observerProbeEvent.ProcessID; parentProcessId = [int]$observerProbeEvent.ParentProcessID; eventTime = [string]$observerProbeEvent.TIME_CREATED } }
  $script:startEventRegisteredAt = [DateTimeOffset]::UtcNow.ToString('o')
  $script:startEventSubscriptionId = '[System.Management watcher]'
  Write-Evidence ("WMI process-start observer verified at UTC {0}; probe={1}; query={2}." -f
    $script:startEventRegisteredAt, $script:observerProbeResult, $processQuery.QueryString)
  Write-TelemetryRecord @{ kind = 'wmi-observer-active'; registeredAtUtc = $script:startEventRegisteredAt; probe = $script:observerProbeResult; query = $processQuery.QueryString }

  $captureServiceState = {
    $observedAt = [DateTimeOffset]::UtcNow.ToString('o')
    $current = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue
    if (-not $current) { return $null }
    $snapshot = [pscustomobject]@{
      ObservedAtUtc = $observedAt
      State = [string]$current.State
      StartType = [string]$current.StartMode
      StartName = [string]$current.StartName
      ServiceType = [string]$current.ServiceType
      ServiceSidConfiguration = [string]$script:serviceSidConfiguration
      ProcessId = [int]$current.ProcessId
      Win32ExitCode = [uint32]$current.ExitCode
      ServiceSpecificExitCode = [uint32]$current.ServiceSpecificExitCode
      CheckPoint = [uint32]$current.CheckPoint
      WaitHint = [uint32]$current.WaitHint
    }
    if ($snapshot.State -eq 'Start Pending') { $script:observedStartPending = $true }
    if ($snapshot.State -eq 'Running') { $script:observedRunning = $true }
    $previousState = if ($script:serviceStateSnapshots.Count) { $script:serviceStateSnapshots[$script:serviceStateSnapshots.Count - 1].State } else { '' }
    if ($snapshot.State -cne $previousState) {
      $script:serviceStateSnapshots.Add($snapshot)
      Write-Evidence ("SCM state transition observed: UTC={0}; State={1}; StartType={2}; StartName={3}; Type={4}; ServiceSid={5}; PID={6}; Win32ExitCode={7}; ServiceSpecificExitCode={8}; CheckPoint={9}; WaitHint={10}" -f
        $snapshot.ObservedAtUtc, $snapshot.State, $snapshot.StartType, $snapshot.StartName, $snapshot.ServiceType, $snapshot.ServiceSidConfiguration,
        $snapshot.ProcessId, $snapshot.Win32ExitCode, $snapshot.ServiceSpecificExitCode, $snapshot.CheckPoint, $snapshot.WaitHint)
      Write-TelemetryRecord @{ kind = 'scm-state-transition'; observedAtUtc = $snapshot.ObservedAtUtc; state = $snapshot.State; startMode = $snapshot.StartType; startName = $snapshot.StartName; serviceType = $snapshot.ServiceType; serviceSid = $snapshot.ServiceSidConfiguration; processId = $snapshot.ProcessId; win32ExitCode = $snapshot.Win32ExitCode; serviceSpecificExitCode = $snapshot.ServiceSpecificExitCode; checkPoint = $snapshot.CheckPoint; waitHint = $snapshot.WaitHint }
      $stateNotice = ('UTC=' + $snapshot.ObservedAtUtc + '; state=' + $snapshot.State + '; startMode=' + $snapshot.StartType + '; startName=' + $snapshot.StartName + '; type=' + $snapshot.ServiceType + '; serviceSID=' + $snapshot.ServiceSidConfiguration + '; PID=' + $snapshot.ProcessId + '; Win32ExitCode=' + $snapshot.Win32ExitCode + '; ServiceSpecificExitCode=' + $snapshot.ServiceSpecificExitCode + '; checkpoint=' + $snapshot.CheckPoint + '; waitHint=' + $snapshot.WaitHint).Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Output ('::notice title=SCM state transition::' + $stateNotice)
    }
    return $snapshot
  }
  $null = & $captureServiceState

  $stage = 'start native loader diagnostics immediately before SCM start'
  Start-NativeDllLoaderTrace
  $stage = 'start installed service'
  $script:startJob = Start-Job -ArgumentList $serviceName -ScriptBlock {
    param($name)
    $requestedAt = [DateTimeOffset]::UtcNow.ToString('o')
    [pscustomobject]@{ RecordType = 'StartRequest'; StartRequestedAtUtc = $requestedAt }
    try {
      Start-Service -Name $name -ErrorAction Stop
      [pscustomobject]@{ RecordType = 'StartResult'; Succeeded = $true; StartRequestedAtUtc = $requestedAt; CompletedAtUtc = [DateTimeOffset]::UtcNow.ToString('o'); Type = ''; Chain = @() }
    } catch {
      $chain = [Collections.Generic.List[string]]::new()
      $current = $_.Exception
      while ($current) {
        $nativeCode = if ($current -is [System.ComponentModel.Win32Exception]) { $current.NativeErrorCode } else { $null }
        $message = ([string]$current.Message -replace '[\r\n]+', ' ')
        $stack = ([string]$current.StackTrace -replace '[\r\n]+', ' ')
        $chain.Add(('type={0}; HResult={1}; NativeErrorCode={2}; message={3}; stack={4}' -f
          $current.GetType().FullName, $current.HResult, $nativeCode, $message, $stack))
        $current = $current.InnerException
      }
      [pscustomobject]@{ RecordType = 'StartResult'; Succeeded = $false; StartRequestedAtUtc = $requestedAt; CompletedAtUtc = [DateTimeOffset]::UtcNow.ToString('o'); Type = $_.Exception.GetType().FullName; Chain = @($chain.ToArray()) }
    }
  }
  $script:startRequestIssuedAt = [DateTimeOffset]::UtcNow.ToString('o')
  Write-Evidence ("SCM Start-Service job created at UTC {0}; observer was active beforehand." -f $script:startRequestIssuedAt)
  Write-TelemetryRecord @{ kind = 'scm-start-job-launched'; jobCreatedAtUtc = $script:startRequestIssuedAt; observerRegisteredAtUtc = $script:startEventRegisteredAt; observerProbe = $script:observerProbeResult; processTraceActive = $script:processTraceActive }
  $startDeadline = [DateTimeOffset]::UtcNow.AddSeconds(135)
  while ($script:startJob.State -notin @('Completed', 'Failed', 'Stopped') -and [DateTimeOffset]::UtcNow -lt $startDeadline) {
    $null = & $captureServiceState
    foreach ($startNotice in @(Receive-Job -Job $script:startJob -Keep -ErrorAction SilentlyContinue | Where-Object { $_ -is [pscustomobject] -and $_.RecordType -eq 'StartRequest' })) {
      $script:startRequestIssuedAt = [string]$startNotice.StartRequestedAtUtc
      if (-not $script:startRequestTelemetryRecorded) {
        Write-TelemetryRecord @{ kind = 'scm-start-request'; requestedAtUtc = $script:startRequestIssuedAt; observerRegisteredAtUtc = $script:startEventRegisteredAt; observerProbe = $script:observerProbeResult }
        Write-Output ('::notice title=SCM start request timestamp::Start-Service call entered at UTC ' + $script:startRequestIssuedAt + '; observer active since ' + $script:startEventRegisteredAt)
        $script:startRequestTelemetryRecorded = $true
      }
    }
    if ($script:startEventRegistered) {
      $newProcessEvent = Receive-ServiceProcessStartEvent
      if ($newProcessEvent) { Record-ServiceProcessStartEvent $newProcessEvent }
    }
    $processInventoryAvailable = $false
    $allPythonProcesses = @()
    try {
      $allPythonProcesses = @(Get-CimInstance Win32_Process -Filter "Name='pythonservice.exe' OR Name='python.exe'" -ErrorAction Stop)
      $processInventoryAvailable = $true
    } catch {
      Write-Evidence ('Process liveness inventory unavailable at UTC ' + [DateTimeOffset]::UtcNow.ToString('o') + '; type=' + $_.Exception.GetType().Name)
    }
    $currentlyAlive = @{}
    foreach ($knownPythonProcess in $allPythonProcesses) { $currentlyAlive[[int]$knownPythonProcess.ProcessId] = $true }
    $candidateProcesses = @($allPythonProcesses | Where-Object {
      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($environmentDirectory, [StringComparison]::OrdinalIgnoreCase)
    })
    foreach ($processInfo in $candidateProcesses) {
      $candidatePid = [int]$processInfo.ProcessId
      if (-not $script:observedProcessRecords.ContainsKey($candidatePid)) {
        $processOwner = Invoke-CimMethod -InputObject $processInfo -MethodName GetOwner -ErrorAction SilentlyContinue
        $processUser = if ($processOwner.Domain) { $processOwner.Domain + '\' + $processOwner.User } else { [string]$processOwner.User }
        $script:observedProcessRecords[$candidatePid] = [pscustomobject]@{
          ProcessName = [string]$processInfo.Name; ProcessId = $candidatePid
          IdentityMatchesServiceAccount = $processUser -ieq $serviceAccount; ParentProcessId = [int]$processInfo.ParentProcessId
          ProcessCreatedAtUtc = '[WMI event unavailable]'; FirstObservedAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
          ExecutablePath = ([string]$processInfo.ExecutablePath).Replace($root, '[TEST_ROOT]')
          Identity = $processUser; AliveAtFirstObservation = $true; LastSeenAtUtc = [DateTimeOffset]::UtcNow.ToString('o'); ExitedAtUtc = $null
        }
        Write-Evidence ("Service process snapshot: UTC={0}; name={1}; pid={2}; parentPid={3}; image={4}; identity={5}; alive=true" -f
          $script:observedProcessRecords[$candidatePid].FirstObservedAtUtc, $processInfo.Name, $candidatePid, $processInfo.ParentProcessId,
          $script:observedProcessRecords[$candidatePid].ExecutablePath, $processUser)
      } else {
        $script:observedProcessRecords[$candidatePid].LastSeenAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
      }
    }
    foreach ($observedPid in @($script:observedProcessRecords.Keys)) {
      $record = $script:observedProcessRecords[$observedPid]
      if ($processInventoryAvailable -and $record.LastSeenAtUtc -and -not $currentlyAlive.ContainsKey([int]$observedPid) -and -not $record.ExitedAtUtc) {
        $record.ExitedAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        Write-Evidence ("Observed service process exited: UTC={0}; pid={1}; lastSeenUTC={2}." -f $record.ExitedAtUtc, $record.ProcessId, $record.LastSeenAtUtc)
      }
    }
    Start-Sleep -Milliseconds 200
  }
  if ($script:startJob.State -notin @('Completed', 'Failed', 'Stopped')) {
    Stop-Job -Job $script:startJob -ErrorAction SilentlyContinue
    $script:startFailureAt = [DateTimeOffset]::UtcNow.ToString('o')
    throw 'SCM service start request exceeded the bounded diagnostic wait.'
  }
  $jobRecords = @(Receive-Job -Job $script:startJob -ErrorAction SilentlyContinue | Where-Object { $_ -is [pscustomobject] })
  $script:startResult = @($jobRecords | Where-Object { $_.RecordType -eq 'StartResult' }) | Select-Object -Last 1
  $startNotice = @($jobRecords | Where-Object { $_.RecordType -eq 'StartRequest' }) | Select-Object -Last 1
  if ($startNotice) { $script:startRequestIssuedAt = [string]$startNotice.StartRequestedAtUtc }
  Remove-Job -Job $script:startJob -Force -ErrorAction SilentlyContinue
  $script:startJob = $null
  # Drain events already queued by WMI before stopping the watcher.
  if ($script:startEventRegistered) {
    while ($true) {
      $queuedProcessEvent = Receive-ServiceProcessStartEvent
      if (-not $queuedProcessEvent) { break }
      Record-ServiceProcessStartEvent $queuedProcessEvent
    }
  }
  if ($script:startResult) {
    $script:startRequestIssuedAt = [string]$script:startResult.StartRequestedAtUtc
    $script:startFailureAt = if ($script:startResult.Succeeded) { $null } else { [string]$script:startResult.CompletedAtUtc }
    Write-Evidence ("Start-Service call entered at UTC {0}; completed at UTC {1}; succeeded={2}." -f
      $script:startResult.StartRequestedAtUtc, $script:startResult.CompletedAtUtc, $script:startResult.Succeeded)
    Write-TelemetryRecord @{ kind = 'scm-start-result'; requestedAtUtc = $script:startResult.StartRequestedAtUtc; completedAtUtc = $script:startResult.CompletedAtUtc; succeeded = $script:startResult.Succeeded; exceptionType = $script:startResult.Type; exceptionChain = @($script:startResult.Chain) }
    $startResultNotice = ('requestedUTC=' + $script:startResult.StartRequestedAtUtc + '; completedUTC=' + $script:startResult.CompletedAtUtc + '; succeeded=' + $script:startResult.Succeeded + '; exceptionType=' + $script:startResult.Type + '; exceptionChain=' + (@($script:startResult.Chain) -join ' -> ')).Replace($syntheticSecret, '[REDACTED]').Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
    Write-Output ('::notice title=SCM start result::' + $startResultNotice)
    foreach ($exceptionEntry in $script:startResult.Chain) {
      $safeEntry = ([string]$exceptionEntry).Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]')
      Write-Evidence ('Start-Service exception: ' + $safeEntry)
    }
  }
  $null = & $captureServiceState
  $script:startEventRegistered = $false
  if (-not $script:startResult -or -not $script:startResult.Succeeded) {
    $script:startFailureAt = if ($script:startFailureAt) { $script:startFailureAt } else { [DateTimeOffset]::UtcNow.ToString('o') }
    $failedService = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue
    if ($failedService) {
      Write-Evidence ("SCM failed-start status at UTC {0}: State={1}; StartMode={2}; StartName={3}; ServiceType={4}; ProcessId={5}; Win32ExitCode={6}; ServiceSpecificExitCode={7}; startPendingObservedByPolling={8}; runningObservedByPolling={9}" -f
        $script:startFailureAt, $failedService.State, $failedService.StartMode, $failedService.StartName, $failedService.ServiceType,
        $failedService.ProcessId, $failedService.ExitCode, $failedService.ServiceSpecificExitCode, $script:observedStartPending, $script:observedRunning)
    }
  }
  $startResult = $script:startResult
  if (-not $startResult -or -not $startResult.Succeeded) {
    $chainText = if ($startResult -and $startResult.Chain) { @($startResult.Chain) -join ' -> ' } else { 'no structured exception details returned' }
    $startFailure = if ($startResult) { ($startResult.Type + ': ' + $chainText).Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]') } else { 'SCM start job returned no structured result.' }
    try { Invoke-InteractiveServiceHostDiagnostic } catch { Write-TelemetryRecord @{ kind = 'interactive-pythonservice-comparison'; status = 'unavailable'; exceptionType = $_.Exception.GetType().FullName; message = [string]$_.Exception.Message } }
    try { Invoke-MinimalPywin32ServiceDiagnostic } catch { Write-TelemetryRecord @{ kind = 'minimal-pywin32-service-comparison'; status = 'failed-or-unavailable'; serviceName = $script:probeServiceName; exceptionType = $_.Exception.GetType().FullName; message = [string]$_.Exception.Message } }
    throw $startFailure
  }
  $service = Wait-ServiceState 'Running' 30
  $serviceProcess = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f [int]$service.ProcessId) -ErrorAction SilentlyContinue
  if (-not $serviceProcess) { throw 'SCM reported Running without a queryable service process.' }
  $serviceOwner = Invoke-CimMethod -InputObject $serviceProcess -MethodName GetOwner -ErrorAction Stop
  $ownerName = if ($serviceOwner.Domain) { $serviceOwner.Domain + '\' + $serviceOwner.User } else { $serviceOwner.User }
  Write-Evidence ("Installed process identity: pid={0}; owner={1}; image={2}" -f $service.ProcessId, $ownerName, $serviceProcess.ExecutablePath.Replace($root, '[TEST_ROOT]'))
  if ($ownerName -cne $serviceAccount) { throw 'Running service process owner did not match the configured virtual service identity.' }
  $runtimeSelectionEvents = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $runStartedAt } -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -match 'loaded-python-dll-selection' })
  if (-not @($runtimeSelectionEvents | Where-Object { $_.Message -match 'matches-selected-base-prefix=true' }).Count) {
    throw 'Running service did not report loading the selected Python runtime DLL from its actual sys.base_prefix.'
  }
  Write-Evidence ('Installed process loaded its Python runtime DLL from selected sys.base_prefix=' + $pythonBasePrefix + '; SCM owner is the intended virtual service identity.')
  Write-Evidence 'Installed service started; provisioning startup also validates the service SID in the actual process token before creating its pipe.'
  $stage = 'run minimal pywin32 comparison under a matching virtual service identity'
  Invoke-MinimalPywin32ServiceDiagnostic
  $stage = 'verify named-pipe DACL and remote-client rejection'
  Assert-PipeAcl
  $stage = 'verify unprivileged local-client rejection'
  Assert-UnprivilegedClientRejected

  $credentialMayExist = $true
  $stage = 'synthetic Credential Manager store and read-back'
  Invoke-ServicePipe 'store' $syntheticSecret
  Write-Evidence 'Synthetic credential CredWrite and exact CredRead read-back succeeded inside the installed service process; target and bytes matched (value withheld).'

  $stopWatch = [Diagnostics.Stopwatch]::StartNew()
  $stage = 'bounded service stop'
  Stop-Service -Name $serviceName -ErrorAction Stop
  $null = Wait-ServiceState 'Stopped' 20
  $stopWatch.Stop()
  if ($stopWatch.Elapsed.TotalSeconds -gt 15) { throw 'Installed provisioning service shutdown exceeded 15 seconds.' }
  Write-Evidence ("Bounded service stop completed in {0} ms." -f $stopWatch.ElapsedMilliseconds)

  Start-Service -Name $serviceName
  $service = Wait-ServiceState 'Running' 30
  Invoke-ServicePipe 'store' $syntheticSecret
  Write-Evidence 'Controlled service restart recovered the provisioning pipe and repeated service-context Credential Manager read-back.'

  $oldPid = [int]$service.ProcessId
  if ($oldPid -le 0) { throw 'Running service process ID was unavailable for controlled-failure recovery test.' }
  Stop-Process -Id $oldPid -Force -ErrorAction Stop
  $recoveryDeadline = [DateTime]::UtcNow.AddSeconds(45)
  $recovered = $null
  do {
    Start-Sleep -Milliseconds 500
    $candidate = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue
    if ($candidate -and $candidate.State -eq 'Running' -and [int]$candidate.ProcessId -gt 0 -and [int]$candidate.ProcessId -ne $oldPid) {
      $recovered = $candidate
      break
    }
  } while ([DateTime]::UtcNow -lt $recoveryDeadline)
  if (-not $recovered) { throw 'SCM did not recover the service after controlled process failure within 45 seconds.' }
  Invoke-ServicePipe 'store' $syntheticSecret
  Write-Evidence 'SCM recovered the installed service after controlled process termination; new service process passed identity validation and Credential Manager read-back.'

  $stage = 'synthetic Credential Manager cleanup'
  Invoke-ServicePipe 'delete'
  $credentialMayExist = $false
  Write-Evidence 'Synthetic Credential Manager target deleted by the installed service and verified absent with CredRead under the service identity.'

  $firewallAfter = @(Get-NetFirewallRule | Select-Object -ExpandProperty Name | Sort-Object -Unique)
  $firewallChanges = @(Compare-Object -ReferenceObject $firewallBefore -DifferenceObject $firewallAfter)
  if ($firewallChanges.Count -ne 0) { throw 'Provisioning-only installer changed the Windows firewall rule set.' }
  Write-Evidence 'Windows firewall rule set remained unchanged; no bridge firewall rule was created.'

  $leakedFiles = @()
  foreach ($file in Get-ChildItem -LiteralPath $root -File -Recurse -Force) {
    $text = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($file.FullName))
    if ($text.Contains($syntheticSecret)) { $leakedFiles += $file.FullName }
  }
  if ($leakedFiles.Count -gt 0) { throw 'Synthetic credential value appeared in a file under the isolated test root.' }
  foreach ($processInfo in Get-CimInstance Win32_Process) {
    if ($processInfo.CommandLine -and $processInfo.CommandLine.Contains($syntheticSecret)) {
      throw 'Synthetic credential value appeared in a process command line.'
    }
  }
  foreach ($entry in [Environment]::GetEnvironmentVariables('Process').GetEnumerator()) {
    if ([string]$entry.Value -and ([string]$entry.Value).Contains($syntheticSecret)) {
      throw 'Synthetic credential value appeared in the verification process environment.'
    }
  }
  $loggedSecret = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $runStartedAt } -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -and $_.Message.Contains($syntheticSecret) })
  if ($loggedSecret.Count -gt 0) { throw 'Synthetic credential value appeared in application event logs.' }
  Write-Evidence 'Synthetic value absent from test-root files, process command lines, process environment, and Application event logs.'

  Stop-Service -Name $serviceName -ErrorAction Stop
  $null = Wait-ServiceState 'Stopped' 20
  & $removeScript -PythonExecutable $servicePython -BridgeDirectory $bridgeDirectory
  $serviceInstalled = $false
  if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) { throw 'Installer removal left the service registered.' }
  $firewallFinal = @(Get-NetFirewallRule | Select-Object -ExpandProperty Name | Sort-Object -Unique)
  if (@(Compare-Object -ReferenceObject $firewallBefore -DifferenceObject $firewallFinal).Count -ne 0) {
    throw 'Installer removal did not restore the original Windows firewall rule set.'
  }
  if ([Environment]::GetEnvironmentVariable('Path', 'Machine') -cne $machinePathBefore) {
    throw 'Machine-wide PATH differs from its pre-test value after service removal.'
  }
  if (-not (Test-Path -LiteralPath $journalSentinel) -or -not (Test-Path -LiteralPath $backupSentinel)) {
    throw 'Service removal did not preserve journal/backup sentinel data.'
  }
  Write-Evidence 'Actual installer removal deleted service registration/configuration and preserved journal and backup sentinel files.'
} catch {
  $failureMessage = ('FAILURE during ' + $stage + ': ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
  $failureMessage = $failureMessage.Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]')
  Write-Evidence $failureMessage
  $stackMessage = ([string]$_.ScriptStackTrace).Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]')
  if ($stackMessage) {
    $stackAnnotation = $stackMessage.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
    Write-Output ('::error title=Installed service PowerShell stack::' + $stackAnnotation)
  }
  if ($stage -in @('start installed service', 'collect pre-start SCM diagnostics')) {
    try {
      $processDetails = @()
      $matchingProcesses = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($environmentDirectory, [StringComparison]::OrdinalIgnoreCase) })
      foreach ($processInfo in $matchingProcesses) {
        $processOwner = Invoke-CimMethod -InputObject $processInfo -MethodName GetOwner -ErrorAction SilentlyContinue
        $processUser = if ($processOwner.Domain) { $processOwner.Domain + '\' + $processOwner.User } else { $processOwner.User }
        $processDetails += ('pid={0}; owner={1}; image={2}' -f $processInfo.ProcessId, $processUser,
          ([string]$processInfo.ExecutablePath).Replace($root, '[TEST_ROOT]'))
      }
      if ($processDetails.Count -eq 0) { $processDetails = @('no process under the isolated environment path was present at catch time') }
      $processAnnotation = ($processDetails -join ' | ').Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Output ('::error title=Installed service process snapshot::' + $processAnnotation)
      $serviceSid = ([Security.Principal.NTAccount]::new($serviceAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
      $profile = Get-CimInstance Win32_UserProfile -ErrorAction SilentlyContinue | Where-Object { $_.SID -eq $serviceSid }
      if ($profile) {
        Write-Output ('::error title=Service profile snapshot::' + ('path={0}; loaded={1}; status={2}' -f $profile.LocalPath, $profile.Loaded, $profile.Status))
      } else {
        Write-Output '::error title=Service profile snapshot::no Win32_UserProfile entry for the configured service SID'
      }
      Write-Evidence ('Pre-start SCM evidence was recorded before the start request; count=' + $script:startupDiagnostics.Count)
      try {
        $baseDll = $basePythonDll
        foreach ($path in @($pythonBasePrefix, $baseDll)) {
          if (Test-Path -LiteralPath $path) {
            $acl = Get-Acl -LiteralPath $path
            $access = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
              Where-Object { $_.IdentityReference.Value -in @($serviceSid, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-32-545', 'S-1-5-11', 'S-1-1-0') } |
              ForEach-Object { '{0}:{1}:{2}' -f $_.IdentityReference.Value, $_.AccessControlType, $_.FileSystemRights }) -join ','
            Write-Output ('::error title=Python base runtime ACL::' + ('path={0}; owner={1}; entries={2}' -f $path, $acl.Owner, $access))
          }
        }
        foreach ($name in @('PythonClass', 'PythonPath', 'PythonPathStr', 'PythonHome', 'ConfigFile')) {
          if ($name -eq 'PythonClass') {
            $classKeyPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\VeltrixEyeMT5Bridge\PythonClass'
            $classKey = Get-Item -LiteralPath $classKeyPath -ErrorAction SilentlyContinue
            $value = if ($classKey) { [string]$classKey.GetValue('') } else { '[missing PythonClass registry subkey]' }
          } else {
            $value = if ($parameterRegistry -and $parameterRegistry.PSObject.Properties[$name]) { [string]$parameterRegistry.$name } elseif ($serviceRegistry -and $serviceRegistry.PSObject.Properties[$name]) { [string]$serviceRegistry.$name } else { '[missing]' }
          }
          $value = $value.Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]')
          Write-Output ('::error title=Service Python registry value::' + ($name + '=' + $value))
        }
      } catch {
        Write-Output ('::error title=Startup ACL and registry details::collection failed: ' + $_.Exception.GetType().Name)
      }
      Write-Output ('::error title=Service startup timestamps::observerRegisteredAtUtc={0}; startRequestAtUtc={1}; failureAtUtc={2}; observerWasRegistered={3}; observerError={4}; subscriptionId={5}; startPendingObservedByPolling={6}; runningObservedByPolling={7}' -f
        $script:startEventRegisteredAt, $script:startRequestIssuedAt, $script:startFailureAt, $script:startEventWasRegistered,
        $script:startEventError, $script:startEventSubscriptionId, $script:observedStartPending, $script:observedRunning)
      foreach ($stateSnapshot in $script:serviceStateSnapshots) {
        Write-Output ('::error title=SCM service state transition::' + ('UTC={0}; State={1}; StartType={2}; StartName={3}; Type={4}; ServiceSid={5}; PID={6}; Win32ExitCode={7}; ServiceSpecificExitCode={8}; CheckPoint={9}; WaitHint={10}' -f
          $stateSnapshot.ObservedAtUtc, $stateSnapshot.State, $stateSnapshot.StartType, $stateSnapshot.StartName,
          $stateSnapshot.ServiceType, $stateSnapshot.ServiceSidConfiguration, $stateSnapshot.ProcessId,
          $stateSnapshot.Win32ExitCode, $stateSnapshot.ServiceSpecificExitCode, $stateSnapshot.CheckPoint, $stateSnapshot.WaitHint))
      }
      foreach ($processRecord in $script:observedProcessRecords.Values) {
        $recordText = ('name={0}; pid={1}; parentPid={2}; createdUTC={3}; firstObservedUTC={4}; image={5}; identity={6}; identityMatchesServiceAccount={7}; aliveAtFirstObservation={8}; lastSeenUTC={9}; exitedUTC={10}' -f
          $processRecord.ProcessName, $processRecord.ProcessId, $processRecord.ParentProcessId, $processRecord.ProcessCreatedAtUtc,
          $processRecord.FirstObservedAtUtc, $processRecord.ExecutablePath, $processRecord.Identity,
          $processRecord.IdentityMatchesServiceAccount, $processRecord.AliveAtFirstObservation, $processRecord.LastSeenAtUtc, $processRecord.ExitedAtUtc)
        $recordText = $recordText.Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]')
        Write-Output ('::error title=Observed service process::' + $recordText)
      }
      $observedProcesses = ('observerWasRegistered={0}; observerRegisteredAtUtc={1}; observerError={2}; processCreationCount={3}' -f
        $script:startEventWasRegistered, $script:startEventRegisteredAt, $script:startEventError, $script:observedProcessRecords.Count)
      $observedProcesses = $observedProcesses.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Output ('::error title=Service process startup history::' + $observedProcesses)
      $exceptionDetails = @()
      $currentException = $_.Exception
      while ($currentException) {
        $nativeCode = if ($currentException -is [System.ComponentModel.Win32Exception]) {
          $currentException.NativeErrorCode
        } else { $currentException.HResult }
        $innerMessage = ([string]$currentException.Message).Replace($syntheticSecret, '[REDACTED]')
        if ($innerMessage.Length -gt 300) { $innerMessage = $innerMessage.Substring(0, 300) }
        $exceptionDetails += ('{0} code={1}: {2}' -f $currentException.GetType().Name, $nativeCode, $innerMessage)
        $currentException = $currentException.InnerException
      }
      if ($script:startResult -and $script:startResult.Chain) {
        $exceptionDetails += [string[]]$script:startResult.Chain
      }
      $exceptionAnnotation = ($exceptionDetails -join ' -> ').Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]').Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Output ('::error title=Service start exception chain::' + $exceptionAnnotation)
      $serviceDiagnostics = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue
      if ($serviceDiagnostics) {
        $serviceStatus = 'SCM snapshot: State={0}; StartMode={1}; StartName={2}; ServiceType={3}; ProcessId={4}; Win32ExitCode={5}; ServiceSpecificExitCode={6}; CheckPoint={7}; WaitHint={8}' -f `
          $serviceDiagnostics.State, $serviceDiagnostics.StartMode, $serviceDiagnostics.StartName, $serviceDiagnostics.ServiceType,
          $serviceDiagnostics.ProcessId, $serviceDiagnostics.ExitCode, $serviceDiagnostics.ServiceSpecificExitCode,
          $serviceDiagnostics.CheckPoint, $serviceDiagnostics.WaitHint
        Write-Output ('::error title=Installed service SCM state::' + $serviceStatus)
        $serviceSecurity = @(& sc.exe sdshow $serviceName 2>&1) -join '; '
        $serviceSecurity = $serviceSecurity.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
        Write-Output ('::error title=Installed service security descriptor::' + $serviceSecurity)
      }
      $eventDetails = @()
      $eventQueryFailures = @()
      $eventCollectionEndedAt = Get-Date
      foreach ($logName in @('System', 'Application', 'Microsoft-Windows-CodeIntegrity/Operational',
          'Microsoft-Windows-AppLocker/EXE and DLL', 'Microsoft-Windows-User Profile Service/Operational')) {
        try {
          $events = @(Get-WinEvent -FilterHashtable @{ LogName = $logName; StartTime = $runStartedAt; EndTime = $eventCollectionEndedAt } -ErrorAction Stop |
            Where-Object {
              ($_.ProviderName -match 'Service Control Manager' -and ($_.Id -in @(7000, 7001, 7009, 7011, 7023, 7024, 7026, 7027, 7031, 7034, 7036, 7038, 7041, 7045) -or ($_.Message -and $_.Message.Contains($serviceName)))) -or
              ($_.ProviderName -match 'Python|User Profile|CodeIntegrity|AppLocker|Application Error|Windows Error Reporting|.NET Runtime' -and ($_.Level -le 3 -or $_.Id -in @(1500, 1509, 1511, 1515, 1530, 1534, 3033, 3077, 8004))) -or
              ($_.Message -and ($_.Message.Contains($serviceName) -or $_.Message.Contains($serviceImage) -or $_.Message.Contains('pythonservice.exe') -or $_.Message.Contains($pythonRuntimeDllName)))
            } | Sort-Object TimeCreated -Descending | Select-Object -First 20)
          foreach ($event in $events) {
            $message = ([string]$event.Message).Replace($syntheticSecret, '[REDACTED]').Replace($root, '[TEST_ROOT]')
            if ($message.Length -gt 1500) { $message = $message.Substring(0, 1500) + '[TRUNCATED]' }
            $eventDetails += ('{0} {1} UTC={2} EventID={3} Level={4}: {5}' -f $logName, $event.ProviderName, $event.TimeCreated.ToUniversalTime().ToString('o'), $event.Id, $event.LevelDisplayName, $message)
          }
        } catch {
          $eventQueryFailures += ($logName + ':' + $_.Exception.GetType().Name)
        }
      }
      if ($eventDetails.Count -gt 0) {
        foreach ($eventDetail in $eventDetails) { Write-Evidence ('Windows event: ' + $eventDetail) }
        Write-Output ('::error title=Installed service event summary::matchingEventCount={0}; queryFailureCount={1}; collectedAtUtc={2}' -f $eventDetails.Count, $eventQueryFailures.Count, $eventCollectionEndedAt.ToUniversalTime().ToString('o'))
      } else {
        Write-Evidence 'No matching SCM/Python Application or System events were found in readable selected logs.'
      }
      if ($eventQueryFailures.Count -gt 0) {
        Write-Output ('::error title=Windows event log query failures::' + ($eventQueryFailures -join '; '))
      }
    } catch {
      Write-Evidence 'Windows event-log diagnostics could not be read.'
    }
  }
  $annotationMessage = $failureMessage.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
  Write-Output ('::error title=Installed provisioning service failure::' + $annotationMessage)
  throw
} finally {
  try { Collect-WindowsStartupEvents } catch { Write-TelemetryRecord @{ kind = 'windows-event-collection-failure'; exceptionType = $_.Exception.GetType().FullName; message = $_.Exception.Message } }
  if ($script:startJob) {
    if ($script:startJob.State -notin @('Completed', 'Failed', 'Stopped')) { Stop-Job -Job $script:startJob -ErrorAction SilentlyContinue }
    Remove-Job -Job $script:startJob -Force -ErrorAction SilentlyContinue
    $script:startJob = $null
  }
  if ($script:startWatcher) {
    try { $script:startWatcher.Stop() } catch { }
    try { $script:startWatcher.Dispose() } catch { }
    $script:startWatcher = $null
  }
  $script:startEventRegistered = $false
  $stage = 'bounded cleanup'
  $cleanupComplete = $true
  $registeredService = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
  if ($credentialMayExist -and -not $registeredService) { $cleanupComplete = $false }
  if ($registeredService) {
    try {
      if ($credentialMayExist) {
        if ($registeredService.Status -ne 'Running') {
          Start-Service -Name $serviceName -ErrorAction Stop
          $null = Wait-ServiceState 'Running' 20
        }
        Invoke-ServicePipe 'delete'
        $script:credentialMayExist = $false
      }
    } catch { $cleanupComplete = $false }
    try {
      $registeredService = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
      if ($registeredService -and $registeredService.Status -ne 'Stopped') {
        Stop-Service -Name $serviceName -Force -ErrorAction Stop
        $null = Wait-ServiceState 'Stopped' 20
      }
      if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
        & $removeScript -PythonExecutable (Join-Path $environmentDirectory 'Scripts\python.exe') -BridgeDirectory $bridgeDirectory | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'service removal command failed' }
      }
    } catch { $cleanupComplete = $false }
  }
  if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) { $cleanupComplete = $false }
  if ($script:probeServiceName) {
    try {
      $probeRegistered = Get-Service -Name $script:probeServiceName -ErrorAction SilentlyContinue
      if ($probeRegistered -and $probeRegistered.Status -ne 'Stopped') {
        Stop-Service -Name $script:probeServiceName -Force -ErrorAction Stop
        $probeStopDeadline = [DateTime]::UtcNow.AddSeconds(20)
        do {
          $probeRegistered = Get-Service -Name $script:probeServiceName -ErrorAction SilentlyContinue
          if (-not $probeRegistered -or $probeRegistered.Status -eq 'Stopped') { break }
          Start-Sleep -Milliseconds 250
        } while ([DateTime]::UtcNow -lt $probeStopDeadline)
      }
      if (Get-Service -Name $script:probeServiceName -ErrorAction SilentlyContinue) {
        if ($script:probeServiceScript -and (Test-Path -LiteralPath $script:probeServiceScript -PathType Leaf)) {
          & $servicePython $script:probeServiceScript remove | Out-Null
          if ($LASTEXITCODE -ne 0) { throw 'Minimal pywin32 diagnostic service removal failed.' }
        }
        if (Get-Service -Name $script:probeServiceName -ErrorAction SilentlyContinue) {
          & sc.exe delete $script:probeServiceName | Out-Null
          if ($LASTEXITCODE -ne 0) { throw 'Minimal pywin32 diagnostic service deletion failed.' }
        }
      }
      if (Get-Service -Name $script:probeServiceName -ErrorAction SilentlyContinue) { throw 'Minimal pywin32 diagnostic service remains registered.' }
      $script:probeServiceInstalled = $false
      Write-TelemetryRecord @{ kind = 'minimal-pywin32-service-comparison'; phase = 'cleanup'; serviceName = $script:probeServiceName; completedAtUtc = [DateTimeOffset]::UtcNow.ToString('o'); removed = $true }
    } catch {
      $cleanupComplete = $false
      Write-TelemetryRecord @{ kind = 'minimal-pywin32-service-comparison'; phase = 'cleanup'; serviceName = $script:probeServiceName; removed = $false; exceptionType = $_.Exception.GetType().FullName; message = [string]$_.Exception.Message }
    }
  }
  if ($script:probeServiceScript) { Remove-Item -LiteralPath $script:probeServiceScript -Force -ErrorAction SilentlyContinue }
  try { Stop-NativeDllLoaderTrace } catch { Write-TelemetryRecord @{ kind = 'native-dll-loader-trace-finally-failure'; exceptionType = $_.Exception.GetType().FullName; message = $_.Exception.Message } }
  if ($probeUserCreated) {
    Remove-LocalUser -Name $probeUser -ErrorAction SilentlyContinue
    if (Get-LocalUser -Name $probeUser -ErrorAction SilentlyContinue) { $cleanupComplete = $false }
  }
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
  if ($cleanupComplete) {
    Write-Evidence 'Ephemeral service, local probe account, package, and temporary files cleaned up.'
    Write-Output '::notice title=Installed-service cleanup::Ephemeral service, probe account, and test files cleanup completed.'
  } else {
    Write-Error 'Ephemeral verification cleanup was incomplete; inspect the disposable runner state before disposal.'
    Write-Output '::error title=Installed-service cleanup::Ephemeral test cleanup was incomplete.'
  }
}
