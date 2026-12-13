[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$script:tests = [Collections.Generic.List[object]]::new()
$script:cleanup = [ordered]@{ syntheticSecretsRedacted = 0; binaryWithSyntheticSecretRemoved = $false }
$script:failures = [Collections.Generic.List[string]]::new()
$script:diagPath = Join-Path $env:RUNNER_TEMP ('vx-diagnostic-harness-' + $env:GITHUB_RUN_ID)
if (Test-Path -LiteralPath $script:diagPath) { throw 'Refusing a pre-existing independent harness evidence directory.' }
$script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$script:serviceOwnershipMarker = [guid]::NewGuid().ToString('N')
$script:probeUser = 'vxdh' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$script:serviceScript = Join-Path $script:diagPath 'harmless_service.py'
$script:childScript = Join-Path $script:diagPath 'harmless_child.py'
$script:sourceName = 'Python Service'
$script:sourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\Python Service'
$script:sourceCreatedByTest = $false
$script:serviceInstallAttempted = $false
$script:serviceInstalledByTest = $false
$script:probeUserCreatedByTest = $false
$script:procmonExe = $null
$script:procmonStarted = $false
$script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
$script:syntheticSecret = [guid]::NewGuid().ToString('N') + '-synthetic-only'
$script:writeFailureObserved = $false
  $script:unrelatedPid = $null
  $script:unrelatedProcess = $null
  $script:scmPid = $null
$script:childPid = $null
$script:serviceSid = $null
$script:pythonExe = (Get-Command python.exe -ErrorAction Stop).Source
$script:pythonServiceExe = $null
$script:machinePathBefore = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$script:pmlPath = Join-Path $script:diagPath 'process-monitor-full.pml'
$script:fullCsvPath = Join-Path $script:diagPath 'process-monitor-export-full.csv'
$script:filteredCsvPath = Join-Path $script:diagPath 'process-monitor-service-process-tree.csv'
$script:summaryPath = Join-Path $script:diagPath 'process-monitor-summary.json'
$script:wmiEvidencePath = Join-Path $script:diagPath 'wmi-process-attribution.json'
$script:manifestPath = Join-Path $script:diagPath 'evidence-manifest.json'
$script:reportPath = Join-Path $script:diagPath 'validation-report.json'
$script:pidHintsPath = Join-Path $script:diagPath 'service-process-pid-hints.json'
$script:sentinelPath = Join-Path $script:diagPath ('capture-probe-' + [guid]::NewGuid().ToString('N') + '.tmp')
$script:probeExe = Join-Path $script:diagPath 'unauthorized-write-probe.ps1'
$script:cleanupActions = [Collections.Generic.List[object]]::new()

function Add-TestResult([string]$Name, [bool]$Passed, [string]$Detail) {
  $record = [ordered]@{ name = $Name; passed = $Passed; detail = $Detail; completedAtUtc = [DateTimeOffset]::UtcNow.ToString('o') }
  $script:tests.Add($record)
  if (-not $Passed) { $script:failures.Add($Name + ': ' + $Detail) }
  Write-Host (('[{0}] {1}: {2}' -f $(if ($Passed) { 'PASS' } else { 'FAIL' }), $Name, $Detail))
}
function Invoke-Test([string]$Name, [scriptblock]$Action) {
  try {
    $detail = & $Action
    Add-TestResult $Name $true ([string]$detail)
  } catch {
    $safe = $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')
    Add-TestResult $Name $false $safe
  }
}
function Write-DurableText([string]$Path, [string]$Text) {
  $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Text)
  $stream = [IO.FileStream]::new($Path, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
}
function Write-DiagnosticRecord([string]$Path, [string]$Text) {
  try { Write-DurableText $Path $Text } catch {
    $script:writeFailureObserved = $true
    throw ('DIAGNOSTIC_WRITE_FAILED: ' + $_.Exception.GetType().Name)
  }
}
function Test-FileContainsSecret([string]$Path, [string]$Secret) {
  $stream = [IO.File]::OpenRead($Path)
  $buffer = [byte[]]::new(65536)
  $carry = [byte[]]::new(0)
  $overlap = [Math]::Max(16, $Secret.Length * 2 + 4)
  try {
    while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
      $window = [byte[]]::new($carry.Length + $read)
      if ($carry.Length) { [Array]::Copy($carry, 0, $window, 0, $carry.Length) }
      [Array]::Copy($buffer, 0, $window, $carry.Length, $read)
      $wideFound = [Text.Encoding]::Unicode.GetString($window).Contains($Secret)
      if (-not $wideFound -and $window.Length -gt 1) {
        $wideFound = [Text.Encoding]::Unicode.GetString($window, 1, $window.Length - 1).Contains($Secret)
      }
      if ([Text.Encoding]::UTF8.GetString($window).Contains($Secret) -or $wideFound) { return $true }
      $keep = [Math]::Min($overlap, $window.Length)
      $carry = [byte[]]::new($keep)
      if ($keep) { [Array]::Copy($window, $window.Length - $keep, $carry, 0, $keep) }
    }
  } finally { $stream.Dispose() }
  return $false
}
function Set-ExactDiagnosticAcl([string]$Path, [bool]$Directory, [string[]]$SidValues) {
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  if (@($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])).Count -gt 0) {
    throw 'Refusing a test directory/file with pre-existing explicit ACEs.'
  }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sidValue in $SidValues) {
    $sid = [Security.Principal.SecurityIdentifier]::new($sidValue)
    if ($Directory) {
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl,
        [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [Security.AccessControl.PropagationFlags]::None,
        [Security.AccessControl.AccessControlType]::Allow)
    } else {
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl,
        [Security.AccessControl.AccessControlType]::Allow)
    }
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $Path -AclObject $acl -ErrorAction Stop
  Assert-ExactDiagnosticAcl $Path $SidValues $Directory
}
function Assert-ExactDiagnosticAcl([string]$Path, [string[]]$SidValues, [bool]$Directory = $false) {
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $expected = @($SidValues | Sort-Object -Unique)
  $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
  if ($Directory -and -not $acl.AreAccessRulesProtected) { throw 'Diagnostic directory DACL unexpectedly inherits permissions.' }
  if ($rules.Count -ne $expected.Count -or ($actual -join ',') -cne ($expected -join ',') -or
      @($rules | Where-Object { $_.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $_.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl }).Count -gt 0) {
    throw ('ACL does not equal exact allowlist: ' + [IO.Path]::GetFileName($Path))
  }
}
function Set-EventSource([string]$RegistryPath, [string]$MessageFile, [string]$SourceLabel) {
  if (Test-Path -LiteralPath $RegistryPath) { throw ('Refusing pre-existing test Event Log source: ' + $SourceLabel) }
  New-Item -Path $RegistryPath -ErrorAction Stop | Out-Null
  $script:cleanupActions.Add([ordered]@{ resource = 'event-source'; name = $SourceLabel; path = $RegistryPath; messageFile = $MessageFile; createdByTest = $true; removed = $false })
  New-ItemProperty -Path $RegistryPath -Name EventMessageFile -Value $MessageFile -PropertyType String -ErrorAction Stop | Out-Null
  New-ItemProperty -Path $RegistryPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  $properties = Get-ItemProperty -LiteralPath $RegistryPath -ErrorAction Stop
  if ([string]$properties.EventMessageFile -ine $MessageFile -or [int]$properties.TypesSupported -ne 7) {
    throw ('Event Log source registration verification failed: ' + $SourceLabel)
  }
}
function Remove-OwnedEventSource([string]$RegistryPath, [string]$MessageFile, [string]$SourceLabel, [bool]$Owned) {
  if (-not $Owned) { return $false }
  if (-not (Test-Path -LiteralPath $RegistryPath)) { throw ('Owned Event Log source disappeared before cleanup: ' + $SourceLabel) }
  $properties = Get-ItemProperty -LiteralPath $RegistryPath -ErrorAction Stop
  $extra = @($properties.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' -and $_.Name -notin @('EventMessageFile', 'TypesSupported') })
  $hasMessageFile = $properties.PSObject.Properties.Name -contains 'EventMessageFile'
  $hasTypesSupported = $properties.PSObject.Properties.Name -contains 'TypesSupported'
  if ($extra.Count -gt 0 -or ($hasMessageFile -and [string]$properties.EventMessageFile -ine $MessageFile) -or
      ($hasTypesSupported -and [int]$properties.TypesSupported -ne 7)) {
    throw ('Owned Event Log source changed; refusing to remove it: ' + $SourceLabel)
  }
  Remove-Item -LiteralPath $RegistryPath -Recurse -Force -ErrorAction Stop
  if (Test-Path -LiteralPath $RegistryPath) { throw ('Owned Event Log source remained after cleanup: ' + $SourceLabel) }
  foreach ($item in $script:cleanupActions) { if ($item.name -eq $SourceLabel) { $item.removed = $true } }
  return $true
}
function Get-ProcmonCsvPath([string]$ServiceImage, [string]$Sentinel, [string[]]$PidHints) {
  $pythonFilter = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
  $pidJson = ConvertTo-Json -InputObject ([int[]]$PidHints) -Compress
  Write-DurableText $script:pidHintsPath $pidJson
  $output = @(& $script:pythonExe $pythonFilter $script:fullCsvPath $script:filteredCsvPath $ServiceImage $Sentinel $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
  if ($LASTEXITCODE -ne 0 -or $output.Count -eq 0) { throw ('Procmon PID filter failed: exit=' + $LASTEXITCODE) }
  $summary = ($output | Select-Object -Last 1) | ConvertFrom-Json -ErrorAction Stop
  Write-DurableText $script:summaryPath ($summary | ConvertTo-Json -Depth 10)
  return $summary
}
function Test-ProcmonSameImagePidExclusion {
  $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
  $fixtureDir = Join-Path $script:diagPath 'procmon-fixture'
  New-Item -ItemType Directory -Path $fixtureDir -ErrorAction Stop | Out-Null
  $source = Join-Path $fixtureDir 'same-image-procmon-fixture.csv'
  $destination = Join-Path $fixtureDir 'same-image-procmon-filtered.csv'
  $hintsPath = Join-Path $fixtureDir 'same-image-procmon-hints.json'
  $targetPid = 41201
  $unrelatedPid = 41202
  $sentinel = Join-Path $fixtureDir 'same-image-capture-sentinel.tmp'
  $exe = $script:pythonServiceExe
  @(
    [pscustomobject]@{ 'Time of Day' = '10:00:00'; 'Process Name' = 'powershell.exe'; PID = '100'; Operation = 'CreateFile'; Path = $sentinel; Result = 'SUCCESS'; Detail = 'Open' }
    [pscustomobject]@{ 'Time of Day' = '10:00:01'; 'Process Name' = 'pythonservice.exe'; PID = [string]$targetPid; Operation = 'Process Start'; Path = $exe; Result = 'SUCCESS'; Detail = ('Parent PID: 100, Command line: "' + $exe + '"') }
    [pscustomobject]@{ 'Time of Day' = '10:00:02'; 'Process Name' = 'pythonservice.exe'; PID = [string]$unrelatedPid; Operation = 'Process Start'; Path = $exe; Result = 'SUCCESS'; Detail = ('Parent PID: 100, Command line: "' + $exe + '"') }
    [pscustomobject]@{ 'Time of Day' = '10:00:03'; 'Process Name' = 'pythonservice.exe'; PID = [string]$targetPid; Operation = 'Load Image'; Path = (Join-Path (Split-Path $script:pythonExe -Parent) 'python311.dll'); Result = 'SUCCESS'; Detail = 'Image Base' }
    [pscustomobject]@{ 'Time of Day' = '10:00:04'; 'Process Name' = 'pythonservice.exe'; PID = [string]$unrelatedPid; Operation = 'Load Image'; Path = 'C:\Windows\System32\unrelated.dll'; Result = 'SUCCESS'; Detail = 'Image Base' }
  ) | Export-Csv -LiteralPath $source -NoTypeInformation -Encoding utf8
  Write-DurableText $hintsPath (ConvertTo-Json -InputObject ([int[]]@($targetPid)) -Compress)
  try {
    $lines = @(& $script:pythonExe $filterScript $source $destination $exe $sentinel $hintsPath 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0 -or $lines.Count -eq 0) { throw ('Procmon filter fixture failed to execute; exit=' + $LASTEXITCODE) }
    $summary = ($lines | Select-Object -Last 1) | ConvertFrom-Json -ErrorAction Stop
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $unrelatedPid }).Count -gt 0 -or
        @($summary.processTreePids | Where-Object { [int]$_ -eq $unrelatedPid }).Count -gt 0) {
      throw ('Same-image unrelated PID was included despite a single explicit SCM PID hint: ' + ($summary.rootPids -join ','))
    }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $targetPid }).Count -ne 1) { throw 'Target PID hint was not selected as the sole Procmon root.' }
    'single target root selected; same-image unrelated PID excluded'
  } finally {
    Remove-Item -LiteralPath $fixtureDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
function Receive-HarnessWmiEvents {
  $records = @()
  foreach ($event in @(Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue)) {
    $data = $event.SourceEventArgs.NewEvent
    $records += [ordered]@{
      processName = [string]$data.ProcessName
      processId = [int]$data.ProcessID
      parentProcessId = [int]$data.ParentProcessID
      sid = [string]$data.Sid
      timeCreated = [string]$data.TIME_CREATED
    }
    Remove-Event -EventIdentifier $event.EventIdentifier -ErrorAction SilentlyContinue
  }
  return $records
}
function Start-HarmlessServiceFixture {
  $childCode = @'
import json, os, sys, time
from pathlib import Path
Path(sys.argv[1]).write_text(json.dumps({"pid": os.getpid(), "parentPid": os.getppid()}), encoding="utf-8")
time.sleep(25)
'@
  Write-DurableText $script:childScript $childCode
  $serviceCode = @'
import json, subprocess, sys, time
from pathlib import Path
import servicemanager, win32event, win32service, win32serviceutil
SERVICE_NAME = __SERVICE_NAME__
OUTPUT = Path(__OUTPUT_DIR__)
CHILD_SCRIPT = __CHILD_SCRIPT__
PYTHON_EXE = __PYTHON_EXE__
EVENT_MARKER = __EVENT_MARKER__
class HarnessOnlyService(win32serviceutil.ServiceFramework):
    _svc_name_ = SERVICE_NAME
    _svc_display_name_ = SERVICE_NAME
    _svc_description_ = "Disposable diagnostic harness test service; no application modules"
    def __init__(self, args):
        super().__init__(args)
        self.stop_event = win32event.CreateEvent(None, 1, 0, None)
        self.child = None
    def SvcStop(self):
        self.ReportServiceStatus(win32service.SERVICE_STOP_PENDING)
        win32event.SetEvent(self.stop_event)
    def SvcDoRun(self):
        self.ReportServiceStatus(win32service.SERVICE_RUNNING)
        payload = {"pid": __import__("os").getpid(), "account": __import__("getpass").getuser()}
        (OUTPUT / "service-started.json").write_text(json.dumps(payload), encoding="utf-8")
        servicemanager.LogInfoMsg(EVENT_MARKER)
        self.child = subprocess.Popen([PYTHON_EXE, CHILD_SCRIPT, str(OUTPUT / "child-started.json")], creationflags=0x08000000)
        try:
            while win32event.WaitForSingleObject(self.stop_event, 500) == win32event.WAIT_TIMEOUT:
                pass
        finally:
            if self.child and self.child.poll() is None:
                self.child.terminate()
                try: self.child.wait(timeout=5)
                except subprocess.TimeoutExpired: self.child.kill()
            self.ReportServiceStatus(win32service.SERVICE_STOPPED)
if __name__ == "__main__":
    win32serviceutil.HandleCommandLine(HarnessOnlyService)
'@
  $map = @{
    '__SERVICE_NAME__' = (ConvertTo-Json -InputObject $script:serviceName -Compress)
    '__OUTPUT_DIR__' = (ConvertTo-Json -InputObject $script:diagPath -Compress)
    '__CHILD_SCRIPT__' = (ConvertTo-Json -InputObject $script:childScript -Compress)
    '__PYTHON_EXE__' = (ConvertTo-Json -InputObject $script:pythonExe -Compress)
    '__EVENT_MARKER__' = (ConvertTo-Json -InputObject $script:eventMarker -Compress)
  }
  foreach ($key in $map.Keys) { $serviceCode = $serviceCode.Replace($key, $map[$key]) }
  Write-DurableText $script:serviceScript $serviceCode
}

$report = [ordered]@{
  workflow = 'independent-diagnostic-harness-validation'
  eventName = $env:GITHUB_EVENT_NAME
  ref = $env:HARNESS_SOURCE_REF
  workflowRef = $env:GITHUB_REF
  commitSha = $env:HARNESS_SOURCE_SHA
  runId = $env:GITHUB_RUN_ID
  runUrl = ($env:GITHUB_SERVER_URL.TrimEnd('/') + '/' + $env:GITHUB_REPOSITORY + '/actions/runs/' + $env:GITHUB_RUN_ID)
  runner = [ordered]@{ imageOS = $env:ImageOS; imageVersion = $env:ImageVersion; os = $null; osVersion = $null; architecture = $env:PROCESSOR_ARCHITECTURE }
  python = [ordered]@{ executable = $script:pythonExe; version = $null; pywin32Version = $null; basePrefix = $null; pythonServiceExe = $null }
  eventLog = [ordered]@{ sourceName = $script:sourceName; messageFile = $null; createdByTest = $false; eventObserved = $false; cleanupRemovedOwnedSource = $false; preexistingSourcePreserved = $false }
  service = [ordered]@{ name = $script:serviceName; account = ('NT SERVICE\' + $script:serviceName); actualTokenAccount = $null; sid = $null; processId = $null; childProcessId = $null; wmiPids = @(); unrelatedPid = $null; processFilterRoots = @(); cleanupRemoved = $false }
  diagnosticDirectory = [ordered]@{ path = $script:diagPath; allowedSids = @(); aclVerified = $false; serviceWriteVerified = $false; unauthorizedWriteDenied = $false }
  evidence = [ordered]@{ pmlPath = $script:pmlPath; pmlSha256 = $null; pmlExcludedFromArtifact = $true; filteredCsv = $script:filteredCsvPath; manifest = $script:manifestPath; scanTextUtf8Detected = $false; scanTextUtf16Detected = $false; scanBinaryDetected = $false; writeFailureWasClear = $false; survivesCleanup = $false }
  cleanup = $script:cleanup
  tests = $script:tests
  failures = @()
}

try {
  Invoke-Test 'manual-dispatch-and-branch-guard' {
    if ($env:GITHUB_EVENT_NAME -ne 'workflow_dispatch') { throw 'Only workflow_dispatch is permitted.' }
    if ($env:HARNESS_SOURCE_REF -ne 'refs/heads/arena/de61c393-veltrixeye') { throw 'Harness checkout is restricted to the current PR branch.' }
    if (-not $env:HARNESS_SOURCE_SHA -or $env:HARNESS_SOURCE_SHA -notmatch '^[0-9a-f]{40}$') { throw 'Harness source commit SHA is missing or invalid.' }
    if (Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue) { throw 'Bridge service exists on runner; refusing to touch it.' }
    if (Test-Path -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\Install-BridgeService.ps1')) {
      if (Select-String -LiteralPath $PSCommandPath -Pattern 'Install-BridgeService\.ps1\s+-|Test-InstalledProvisioningService\.ps1\s*$' -Quiet) {
        throw 'Independent harness contains a forbidden actual bridge invocation.'
      }
    }
    'manual workflow_dispatch only; current branch; bridge service absent; no bridge installer/probe invocation'
  }
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $report.runner.os = [string]$osInfo.Caption
  $report.runner.osVersion = [string]$osInfo.Version
  Invoke-Test 'fresh-windows-server-2022-runner' {
    if ([string]$osInfo.Caption -notmatch 'Windows Server 2022') { throw ('Unexpected OS: ' + $osInfo.Caption) }
    if ($env:ImageOS -notmatch '(?i)windows2022|win22') { throw ('Unexpected hosted runner image: ' + $env:ImageOS) }
    $osInfo.Caption + '; build=' + $osInfo.BuildNumber + '; image=' + $env:ImageOS + '; imageVersion=' + $env:ImageVersion
  }
  $pyInfo = & $script:pythonExe -c 'import importlib.metadata,json,platform,sys; print(json.dumps({"version":platform.python_version(),"sys_version":sys.version,"pywin32":importlib.metadata.version("pywin32")}))'
  $pythonMetadata = $pyInfo | ConvertFrom-Json -ErrorAction Stop
  $report.python.version = [string]$pythonMetadata.sys_version
  $report.python.pywin32Version = [string]$pythonMetadata.pywin32
  $report.python.basePrefix = [string](& $script:pythonExe -c 'import sys; print(sys.base_prefix)')
  Invoke-Test 'pinned-python-and-pywin32' {
    if ($pythonMetadata.version -ne '3.11.9') { throw ('Expected Python 3.11.9, got ' + $pythonMetadata.version) }
    if ($pythonMetadata.pywin32 -ne '306') { throw ('Expected pywin32 306, got ' + $pythonMetadata.pywin32) }
    'Python ' + $pythonMetadata.sys_version + '; pywin32=' + $pythonMetadata.pywin32
  }
  $pythonServiceCandidate = & $script:pythonExe -c 'import pathlib,win32; root=pathlib.Path(win32.__file__).resolve().parent; matches=[p for p in root.rglob("*") if p.is_file() and p.name.lower()=="pythonservice.exe"]; print(matches[0] if matches else "")'
  $script:pythonServiceExe = ([string]$pythonServiceCandidate).Trim()
  $report.python.pythonServiceExe = $script:pythonServiceExe
  Invoke-Test 'pythonservice-exe-resource-discovery' {
    if (-not $script:pythonServiceExe -or -not (Test-Path -LiteralPath $script:pythonServiceExe -PathType Leaf)) { throw 'pywin32 wheel did not provide pythonservice.exe.' }
    'exact resource image=' + $script:pythonServiceExe
  }
  if (-not $script:pythonServiceExe) { throw 'Cannot proceed without the exact pywin32 pythonservice.exe resource.' }
  $script:eventMarker = 'VX-DIAG-HARNESS-' + [guid]::NewGuid().ToString('N')
  $eventPath = $script:sourcePath
  if (Test-Path -LiteralPath $eventPath) {
    $existing = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$existing.EventMessageFile -ine $script:pythonServiceExe -or [int]$existing.TypesSupported -ne 7) {
      throw 'Pre-existing Python Service Event Log source does not match exact test resource; refusing modification.'
    }
    $report.eventLog.preexistingSourcePreserved = $true
  } else {
    New-Item -Path $eventPath -ErrorAction Stop | Out-Null
    $script:sourceCreatedByTest = $true
    New-ItemProperty -Path $eventPath -Name EventMessageFile -Value $script:pythonServiceExe -PropertyType String -ErrorAction Stop | Out-Null
    New-ItemProperty -Path $eventPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  }
  $report.eventLog.messageFile = $script:pythonServiceExe
  $report.eventLog.createdByTest = $script:sourceCreatedByTest
  Invoke-Test 'event-log-source-registration' {
    $current = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$current.EventMessageFile -ine $script:pythonServiceExe -or [int]$current.TypesSupported -ne 7) { throw 'Python Service Event Log source values mismatch.' }
    'EventMessageFile=' + $current.EventMessageFile + '; TypesSupported=' + $current.TypesSupported + '; createdByTest=' + $script:sourceCreatedByTest
  }
  $uniqueSourceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $uniqueSourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $uniqueSourceName
  $uniqueSourceOwned = $false
  Invoke-Test 'event-log-owned-source-create-remove-and-preserve' {
    Set-EventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName
    $uniqueSourceOwned = $true
    $preexistingSentinelName = 'VxDiagPreserve' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sentinelRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $preexistingSentinelName
    Set-EventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName
    $sentinelOwned = $true
    $removed = Remove-OwnedEventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName $uniqueSourceOwned
    if (-not $removed -or (Test-Path -LiteralPath $uniqueSourcePath)) { throw 'Harness-owned source was not removed.' }
    $preserved = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $false
    if ($preserved -or -not (Test-Path -LiteralPath $sentinelRegistryPath)) { throw 'Cleanup removed a source not owned by that cleanup scope.' }
    $null = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $sentinelOwned
    'owned test source removed; source outside owner scope remained until its separate cleanup'
  }
  $script:eventSourceOwnedForCleanup = $script:sourceCreatedByTest
  New-Item -ItemType Directory -Path $script:diagPath -ErrorAction Stop | Out-Null
  $script:probeUserPassword = ([guid]::NewGuid().ToString('N') + '!aA9')
  $script:probeUserSecurePassword = ConvertTo-SecureString $script:probeUserPassword -AsPlainText -Force
  $existingProbeUser = Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue
  if ($existingProbeUser) { throw 'Random unauthorized-write test user already exists; refusing to modify it.' }
  $null = New-LocalUser -Name $script:probeUser -Password $script:probeUserSecurePassword -Description 'Disposable diagnostic harness ACL test identity' -AccountNeverExpires -PasswordNeverExpires -ErrorAction Stop
  $script:probeUserCreatedByTest = $true
  $probeSid = (Get-LocalUser -Name $script:probeUser).SID.Value
  $script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Random harmless service name already exists; refusing to modify it.' }
  Start-HarmlessServiceFixture
  $script:serviceInstallAttempted = $true
  $installOutput = @(& $script:pythonExe $script:serviceScript install 2>&1 | ForEach-Object { [string]$_ })
  $installExit = $LASTEXITCODE
  $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
  Invoke-Test 'harmless-service-register-and-account' {
    if ($installExit -ne 0 -or -not $serviceInfo) { throw ('pywin32 test service install failed; exit=' + $installExit + '; output=' + ($installOutput -join ' ')) }
    if ([string]$serviceInfo.PathName -notmatch [regex]::Escape($script:pythonServiceExe)) { throw 'New service image does not match the exact selected pywin32 service host.' }
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name VxDiagnosticHarnessOwner -Value $script:serviceOwnershipMarker -PropertyType String -ErrorAction Stop | Out-Null
    $script:serviceInstalledByTest = $true
    $virtualAccount = 'NT SERVICE\' + $script:serviceName
    $configOutput = @(& sc.exe config $script:serviceName 'obj=' $virtualAccount 'password=' '' 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) { throw ('Could not assign only the newly-created test service its own virtual identity: ' + ($configOutput -join ' ')) }
    $script:serviceSid = ([Security.Principal.NTAccount]::new($virtualAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @('PATH=' + $report.python.basePrefix) -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    $script:cleanup.serviceAccount = $virtualAccount
    $script:cleanup.serviceSid = $script:serviceSid
    $script:cleanup.serviceSpecificPath = $report.python.basePrefix
    $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
    if ([string]$serviceInfo.StartName -ine $virtualAccount) { throw 'SCM account does not match the dedicated test virtual identity.' }
    'service=' + $script:serviceName + '; account=' + $serviceInfo.StartName + '; SID=' + $script:serviceSid
  }
  if (-not $script:serviceSid) { throw 'Cannot continue ACL test without the disposable service SID.' }
  $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
  $report.diagnosticDirectory.allowedSids = $allowedSids
  Set-ExactDiagnosticAcl $script:diagPath $true $allowedSids
  $report.diagnosticDirectory.aclVerified = $true
  Invoke-Test 'diagnostic-directory-exact-acl' {
    Assert-ExactDiagnosticAcl $script:diagPath $allowedSids $true
    $rules = @( (Get-Acl -LiteralPath $script:diagPath).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) )
    $required = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
    $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (($actual -join ',') -cne ($required -join ',')) { throw 'Directory permissions differ from the exact SYSTEM, Administrators and test service SID allowlist.' }
    'exact protected DACL verified; no broad Users/Everyone ACEs'
  }
  Invoke-Test 'procmon-same-image-unrelated-pid-exclusion-fixture' { Test-ProcmonSameImagePidExclusion }
  $servicePathName = [string]$serviceInfo.PathName
  if ($servicePathName -match '^\s*"([^"]+)"') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  elseif ($servicePathName -match '^\s*(\S+\.exe)(?:\s|$)') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  else { throw 'SCM test service ImagePath is ambiguous.' }
  if ($serviceImage -ine $script:pythonServiceExe) { throw ('SCM did not register the exact selected pythonservice.exe: ' + $serviceImage) }
  $report.service.image = $serviceImage
  Invoke-Test 'service-file-write-through-restricted-acl' {
    $startTime = [DateTimeOffset]::UtcNow.ToString('o')
    $script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:wmiSourceId -ErrorAction Stop | Out-Null
    $procmonZip = Join-Path $script:diagPath 'ProcessMonitor.zip'
    $procmonTool = Join-Path $script:diagPath 'procmon-tool'
    Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/ProcessMonitor.zip' -OutFile $procmonZip -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $procmonZip -DestinationPath $procmonTool -Force
    $script:procmonExe = Join-Path $procmonTool 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:procmonExe -PathType Leaf)) { throw 'Sysinternals archive did not contain Procmon64.exe.' }
    $signature = Get-AuthenticodeSignature -FilePath $script:procmonExe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') { throw 'Procmon Authenticode signature was not verified.' }
    if (Get-Process -Name Procmon64 -ErrorAction SilentlyContinue) { throw 'An unexpected pre-existing Procmon64 process is present; refusing to terminate it.' }
    $script:procmonStarted = $true
    $procmonProcess = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', ('"' + $script:pmlPath + '"')) -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $readyDeadline -and (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0)) {
      if ($procmonProcess.HasExited) { throw ('Procmon exited before creating its backing trace; exit=' + $procmonProcess.ExitCode) }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0) { throw 'Procmon backing file did not become ready.' }
    Write-DurableText $script:sentinelPath 'capture-active-sentinel'
    Remove-Item -LiteralPath $script:sentinelPath -Force
    Start-Service -Name $script:serviceName -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $currentService = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
      if ($currentService -and $currentService.State -eq 'Running' -and [int]$currentService.ProcessId -gt 0) { break }
      Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $currentService -or $currentService.State -ne 'Running' -or [int]$currentService.ProcessId -le 0) { throw 'Harmless test service did not reach Running with an SCM PID.' }
    $script:scmPid = [int]$currentService.ProcessId
    $report.service.processId = $script:scmPid
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $serviceReadyPath = Join-Path $script:diagPath 'service-started.json'
    $childReadyPath = Join-Path $script:diagPath 'child-started.json'
    while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath))) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath)) { throw 'Test service did not write readiness evidence or spawn its harmless child.' }
    $servicePayload = Get-Content -LiteralPath $serviceReadyPath -Raw | ConvertFrom-Json
    $childPayload = Get-Content -LiteralPath $childReadyPath -Raw | ConvertFrom-Json
    $script:childPid = [int]$childPayload.pid
    $report.service.childProcessId = $script:childPid
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
    $ownerSidResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
    $actualOwner = if ($ownerResult.Domain) { $ownerResult.Domain + '\' + $ownerResult.User } else { [string]$ownerResult.User }
    if ([int]$ownerSidResult.ReturnValue -ne 0 -or [string]$ownerSidResult.Sid -cne $script:serviceSid -or $actualOwner -ine ('NT SERVICE\' + $script:serviceName)) {
      throw ('Live harmless service process account/SID mismatch: account=' + $actualOwner + '; SID=' + [string]$ownerSidResult.Sid)
    }
    $report.service.actualTokenAccount = $actualOwner
    $report.diagnosticDirectory.serviceWriteVerified = $true
    Assert-ExactDiagnosticAcl $serviceReadyPath $allowedSids $false
    'service identity wrote readiness file; SCM PID=' + $script:scmPid + '; child PID=' + $script:childPid + '; actual token SID=' + $script:serviceSid
  }
  if ($script:procmonStarted) {
    $script:unrelatedProcess = Start-Process -FilePath $script:pythonServiceExe -PassThru -WindowStyle Hidden
    $script:unrelatedPid = [int]$script:unrelatedProcess.Id
    $report.service.unrelatedPid = $script:unrelatedPid
    $null = $script:unrelatedProcess.WaitForExit(10000)
    if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
  }
  Invoke-Test 'unauthorized-identity-write-denied' {
    $script:probeExe = Join-Path $env:RUNNER_TEMP ('unauthorized-write-probe-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $probeCode = @'
param([string]$Target)
try { [IO.File]::WriteAllText($Target, 'UNAUTHORIZED_WRITE'); exit 21 }
catch [System.UnauthorizedAccessException] { exit 0 }
catch [System.Security.SecurityException] { exit 0 }
catch { exit 22 }
'@
    Write-DurableText $script:probeExe $probeCode
    $target = Join-Path $script:diagPath 'unauthorized-write.txt'
    $cred = [pscredential]::new($script:probeUser, $script:probeUserSecurePassword)
    $child = Start-Process -FilePath (Get-Command pwsh.exe -ErrorAction Stop).Source -Credential $cred -LoadUserProfile -ArgumentList @('-NoProfile', '-File', ('"' + $script:probeExe + '"'), ('"' + $target + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($child.ExitCode -ne 0 -or (Test-Path -LiteralPath $target)) { throw ('Unauthorized user write was not denied; child exit=' + $child.ExitCode) }
    $report.diagnosticDirectory.unauthorizedWriteDenied = $true
    'local non-admin identity received access denied; no target file created'
  }
  Invoke-Test 'wmi-scm-procmon-pid-attribution' {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    if ([int]$process.ProcessId -ne $script:scmPid) { throw 'SCM PID did not resolve to a live process.' }
    $unrelatedInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:unrelatedPid) -ErrorAction SilentlyContinue
    if ($unrelatedInfo -and [string]$unrelatedInfo.ExecutablePath -ine $script:pythonServiceExe) { throw 'Unrelated PID did not use the same pythonservice.exe image.' }
    $stopOutput = @(& $script:procmonExe '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
    $script:procmonStarted = $false
    if ($LASTEXITCODE -ne 0) { throw ('Procmon stop returned ' + $LASTEXITCODE) }
    $exportArgs = @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"'))
    $export = Start-Process -FilePath $script:procmonExe -ArgumentList $exportArgs -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $script:fullCsvPath)) { throw ('Procmon CSV export failed: exit=' + $export.ExitCode) }
    $summary = Get-ProcmonCsvPath $script:pythonServiceExe $script:sentinelPath @([string]$script:scmPid)
    $report.service.processFilterRoots = @($summary.rootPids)
    $wmiRecords = Receive-HarnessWmiEvents
    Write-DurableText $script:wmiEvidencePath ($wmiRecords | ConvertTo-Json -Depth 6)
    $report.service.wmiPids = @($wmiRecords | ForEach-Object { [string]$_.processId } | Sort-Object -Unique)
    $rootMatches = @($summary.rootPids | Where-Object { [int]$_ -eq $script:scmPid })
    if ($rootMatches.Count -ne 1 -or @($summary.rootPids).Count -ne 1) { throw ('Procmon roots did not equal the exact SCM PID; roots=' + (@($summary.rootPids) -join ',')) }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0 -or @($summary.processTreePids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0) {
      throw ('Unrelated same-image PID was incorrectly included by process attribution: ' + $script:unrelatedPid)
    }
    if (@($summary.processTreePids | Where-Object { [int]$_ -eq $script:childPid }).Count -ne 1) { throw 'Procmon PID tree did not include the harmless service child process.' }
    if (-not $summary.captureSentinelObserved) { throw 'Procmon filter did not observe the capture sentinel.' }
    if (@($wmiRecords | Where-Object { [int]$_.processId -eq $script:scmPid }).Count -eq 0 -or @($wmiRecords | Where-Object { [int]$_.processId -eq $script:childPid }).Count -eq 0) { throw 'WMI start events did not independently observe SCM and child PIDs.' }
    'SCM PID=' + $script:scmPid + '; WMI PIDs=' + ($report.service.wmiPids -join ',') + '; Procmon roots=' + (@($summary.rootPids) -join ',') + '; child=' + $script:childPid + '; unrelated same-image PID excluded=' + $script:unrelatedPid
  }
  Invoke-Test 'event-log-report-from-harmless-service' {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $found = $false
    do {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $script:sourceName; StartTime = [DateTime]::UtcNow.AddMinutes(-15) } -ErrorAction SilentlyContinue | Select-Object -First 100)
      if (@($events | Where-Object { $_.Message -and $_.Message.Contains($script:eventMarker) }).Count -gt 0) { $found = $true; break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $found) { throw 'Service-account pywin32 Event Log message was not observed from the registered Python Service source.' }
    $report.eventLog.eventObserved = $true
    'Application event from Python Service contains the unique synthetic harness marker'
  }
  Invoke-Test 'secret-scan-and-write-failure-contract' {
    $utf8Path = Join-Path $script:diagPath 'scan-utf8.txt'
    $utf16Path = Join-Path $script:diagPath 'scan-utf16.txt'
    $binaryPath = Join-Path $script:diagPath 'scan-binary.bin'
    $prefix = 'A' * 65530
    Write-DurableText $utf8Path ($prefix + $script:syntheticSecret + ' tail')
    [IO.File]::WriteAllText($utf16Path, ('wide:' + $script:syntheticSecret), [Text.Encoding]::Unicode)
    $binary = [byte[]]([Text.Encoding]::UTF8.GetBytes(('B' * 65520 + $script:syntheticSecret)) + [Text.Encoding]::Unicode.GetBytes($script:syntheticSecret))
    [IO.File]::WriteAllBytes($binaryPath, $binary)
    $report.evidence.scanTextUtf8Detected = Test-FileContainsSecret $utf8Path $script:syntheticSecret
    $report.evidence.scanTextUtf16Detected = Test-FileContainsSecret $utf16Path $script:syntheticSecret
    $report.evidence.scanBinaryDetected = Test-FileContainsSecret $binaryPath $script:syntheticSecret
    if (-not $report.evidence.scanTextUtf8Detected -or -not $report.evidence.scanTextUtf16Detected -or -not $report.evidence.scanBinaryDetected) {
      throw 'Streaming scan missed a synthetic secret in UTF-8, UTF-16 or binary evidence.'
    }
    Remove-Item -LiteralPath $utf8Path, $utf16Path, $binaryPath -Force
    try { Write-DiagnosticRecord (Join-Path $script:diagPath 'missing-parent\failure.json') '{}' } catch {
      if ([string]$_.Exception.Message -notmatch '^DIAGNOSTIC_WRITE_FAILED:') { throw 'Diagnostic write failure was not reported with the clear error prefix.' }
    }
    if (-not $script:writeFailureObserved) { throw 'Injected diagnostic write failure was not surfaced.' }
    $report.evidence.writeFailureWasClear = $true
    'UTF-8/UTF-16/binary secret scan detected across chunk boundary; injected file write failure returned DIAGNOSTIC_WRITE_FAILED'
  }
} catch {
  $script:failures.Add('harness-abort: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' '))
  Write-Error ('Harness stopped safely: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) -ErrorAction Continue
} finally {
  if ($script:unrelatedProcess) {
    try {
      if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
      if (-not $script:unrelatedProcess.HasExited) { throw 'Disposable same-image process did not exit after cleanup.' }
      $script:cleanup.unrelatedProcessRemoved = $true
    } catch { $script:failures.Add('cleanup-unrelated-process: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:procmonStarted -and $script:procmonExe) {
      $null = & $script:procmonExe '/Terminate' 2>&1
      $script:procmonStarted = $false
    }
  } catch { $script:failures.Add('cleanup-procmon: ' + $_.Exception.GetType().Name) }
  if ($script:serviceInstallAttempted) {
    try {
      $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue
      if ($running) {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        $owned = $false
        if ($script:serviceInstalledByTest -and (Test-Path -LiteralPath $serviceRegistryPath)) {
          $serviceKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          $currentInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
          $owned = ([string]$serviceKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) -and
            ([string]$currentInfo.PathName).IndexOf($script:pythonServiceExe, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
        if (-not $owned) {
          $script:cleanup.servicePreservedNotProvenOwned = $true
        } else {
          if ($running.Status -ne 'Stopped') { Stop-Service -Name $script:serviceName -Force -ErrorAction Stop }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $running -or $running.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) {
            $null = & $script:pythonExe $script:serviceScript remove 2>&1
            if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue)) { $null = & sc.exe delete $script:serviceName }
          }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $remaining = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $remaining) { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Disposable service remains after cleanup.' }
          $script:cleanup.serviceRemoved = $true
          $report.service.cleanupRemoved = $true
        }
      } else {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        if (Test-Path -LiteralPath $serviceRegistryPath) {
          $remainingKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          if ([string]$remainingKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) {
            throw 'Owned disposable service registry key remains after service removal.'
          }
          $script:cleanup.serviceRegistryKeyPreservedNotProvenOwned = $true
        }
        $script:cleanup.serviceRemoved = $true
        $report.service.cleanupRemoved = $true
      }
    } catch { $script:failures.Add('cleanup-service: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
  if ($script:probeUserCreatedByTest) {
    try {
      Remove-LocalUser -Name $script:probeUser -ErrorAction Stop
      if (Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue) { throw 'Temporary unauthorized-write account remains.' }
      $script:cleanup.probeUserRemoved = $true
      $script:probeUserPassword = $null
      $script:probeUserSecurePassword = $null
    } catch { $script:failures.Add('cleanup-probe-user: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:wmiSourceId) { Unregister-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue; Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue }
  } catch { $script:failures.Add('cleanup-wmi-subscription: ' + $_.Exception.GetType().Name) }
  foreach ($ownedSource in @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and -not $_.removed })) {
    try {
      $null = Remove-OwnedEventSource $ownedSource.path $ownedSource.messageFile $ownedSource.name $true
    } catch { $script:failures.Add('cleanup-owned-test-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
  }
  $script:cleanup.testEventSourcesCreated = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest }).Count
  $script:cleanup.testEventSourcesRemoved = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and $_.removed }).Count
  $script:cleanup.testEventSourceCleanupVerified = ($script:cleanup.testEventSourcesCreated -eq $script:cleanup.testEventSourcesRemoved)
  if (-not $script:cleanup.testEventSourceCleanupVerified) { $script:failures.Add('cleanup-test-event-sources: one or more harness-owned Event Log sources remain') }
  try {
    $removedSource = Remove-OwnedEventSource $script:sourcePath $script:pythonServiceExe $script:sourceName $script:sourceCreatedByTest
    $script:cleanup.pythonServiceSourceRemoved = [bool]$removedSource
    $script:cleanup.pythonServiceSourcePreservedWhenPreexisting = (-not $script:sourceCreatedByTest -and (Test-Path -LiteralPath $script:sourcePath))
    $report.eventLog.cleanupRemovedOwnedSource = [bool]$removedSource
    $sourceCleanupVerified = if ($script:sourceCreatedByTest) { [bool]$removedSource -and -not (Test-Path -LiteralPath $script:sourcePath) } else { (Test-Path -LiteralPath $script:sourcePath) }
    Add-TestResult 'python-service-source-cleanup' $sourceCleanupVerified $(if ($script:sourceCreatedByTest) { 'test-created source removed after service cleanup' } else { 'pre-existing matching source preserved' })
  } catch {
    $script:failures.Add('cleanup-python-event-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
    Add-TestResult 'python-service-source-cleanup' $false ('cleanup error: ' + $_.Exception.GetType().Name)
  }
  try {
    if ($script:procmonExe -and (Test-Path -LiteralPath $script:pmlPath) -and -not (Test-Path -LiteralPath $script:fullCsvPath)) {
      $export = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"')) -WindowStyle Hidden -Wait -PassThru
      if ($export.ExitCode -eq 0 -and (Test-Path -LiteralPath $script:fullCsvPath)) {
        $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
        $hints = if ($script:scmPid) { @([int]$script:scmPid) } else { @() }
        Write-DurableText $script:pidHintsPath (ConvertTo-Json -InputObject ([int[]]$hints) -Compress)
        $filterResult = @(& $script:pythonExe $filterScript $script:fullCsvPath $script:filteredCsvPath $script:pythonServiceExe $script:sentinelPath $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
        $script:cleanup.postFailureFilteredEvidenceCreated = ($LASTEXITCODE -eq 0 -and (Test-Path $script:filteredCsvPath))
      }
    }
  } catch { $script:failures.Add('cleanup-final-evidence: ' + $_.Exception.GetType().Name) }
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:fullCsvPath, $script:pidHintsPath, $script:probeExe -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path -LiteralPath $script:diagPath) {
      $pmlExists = Test-Path -LiteralPath $script:pmlPath -PathType Leaf
      if ($pmlExists) { $report.evidence.pmlSha256 = (Get-FileHash -LiteralPath $script:pmlPath -Algorithm SHA256).Hash }
      $textExtensions = @('.json', '.jsonl', '.csv', '.txt', '.log', '.xml', '.py', '.ps1', '.yaml', '.yml', '.md', '.ini', '.config', '.bat', '.cmd')
      foreach ($file in Get-ChildItem -LiteralPath $script:diagPath -File -Recurse -Force) {
        if (-not (Test-FileContainsSecret $file.FullName $script:syntheticSecret)) { continue }
        if ($file.Extension.ToLowerInvariant() -in $textExtensions) {
          $bytes = [IO.File]::ReadAllBytes($file.FullName)
          $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
          $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
          $useUtf16 = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) -or
            ($utf16.Contains($script:syntheticSecret) -and -not $utf8.Contains($script:syntheticSecret))
          $content = if ($useUtf16) { $utf16 } else { $utf8 }
          Write-DurableText $file.FullName ($content.Replace($script:syntheticSecret, '[REDACTED]'))
          $script:cleanup.syntheticSecretsRedacted++
          if (Test-FileContainsSecret $file.FullName $script:syntheticSecret) { throw ('Secret remained after text sanitization: ' + $file.Name) }
        } else {
          Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
          $script:cleanup.binaryWithSyntheticSecretRemoved = $true
        }
      }
      $machinePathAfter = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $script:cleanup.machinePathUnchanged = ($machinePathAfter -ceq $script:machinePathBefore)
      if (-not $script:cleanup.machinePathUnchanged) { $script:failures.Add('machine-path: machine-wide PATH changed during harness; investigate disposable runner') }
      $requiredEvidence = @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath)
      $evidenceSurvived = @($requiredEvidence | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -eq $requiredEvidence.Count
      $report.evidence.survivesCleanup = [bool]$evidenceSurvived
      $script:cleanup.runnerTempEvidenceDirectory = $script:diagPath
      $script:cleanup.includedEvidenceHashesMatch = [bool]$evidenceSurvived
      $script:cleanup.pmlSha256 = $report.evidence.pmlSha256
      if (-not $evidenceSurvived) { $script:failures.Add('evidence-survival: filtered evidence missing after normal cleanup') }
      $report.cleanup = $script:cleanup
      $report.tests = @($script:tests.ToArray())
      $report.failures = @($script:failures.ToArray())
      $report.evidence.pmlExcludedFromArtifact = $true
      Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)

      $manifestFiles = @()
      foreach ($file in @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath, $script:reportPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
          $item = Get-Item -LiteralPath $file
          $manifestFiles += [ordered]@{ path = $item.Name; bytes = [long]$item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
        }
      }
      $hashesMatch = ($manifestFiles.Count -eq 4)
      foreach ($entry in $manifestFiles) {
        $path = Join-Path $script:diagPath $entry.path
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $entry.sha256) { $hashesMatch = $false }
      }
      if (-not $hashesMatch) {
        $script:failures.Add('evidence-manifest: included file hashes did not match immediately before manifest write')
        $report.evidence.survivesCleanup = $false
        $report.cleanup.includedEvidenceHashesMatch = $false
        $report.failures = @($script:failures.ToArray())
        Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)
        $reportEntry = @($manifestFiles | Where-Object { $_.path -eq 'validation-report.json' } | Select-Object -First 1)
        if ($reportEntry.Count -gt 0) {
          $reportEntry[0].sha256 = (Get-FileHash -LiteralPath $script:reportPath -Algorithm SHA256).Hash
          $reportEntry[0].bytes = (Get-Item -LiteralPath $script:reportPath).Length
        }
      }
      $manifest = [ordered]@{
        createdAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        commitSha = $env:HARNESS_SOURCE_SHA
        runUrl = $report.runUrl
        runner = $report.runner
        python = $report.python
        files = $manifestFiles
        excludedPml = [ordered]@{ name = 'process-monitor-full.pml'; presentOnRunner = $pmlExists; sha256 = $report.evidence.pmlSha256; excludedFromArtifact = $true }
        evidenceSurvivedServiceAndIdentityCleanup = [bool]$evidenceSurvived
        cleanup = $script:cleanup
      }
      Write-DurableText $script:manifestPath ($manifest | ConvertTo-Json -Depth 12)
      $finalManifestHash = (Get-FileHash -LiteralPath $script:manifestPath -Algorithm SHA256).Hash
      Write-Host ('MANIFEST_SHA256=' + $finalManifestHash)
      Write-Host ('RUN_URL=' + $report.runUrl)
      Write-Host ('SOURCE_COMMIT_SHA=' + $env:HARNESS_SOURCE_SHA)
      foreach ($entry in $manifestFiles) { Write-Host ('EVIDENCE_SHA256 ' + $entry.path + '=' + $entry.sha256) }
      if (-not (Test-Path -LiteralPath $script:pmlPath)) { Write-Host 'PML_LOCAL_STATE=not-present-or-removed-after-secret-scan' }
    }
  } catch { $script:failures.Add('cleanup-evidence-manifest: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
}
$report.tests = @($script:tests.ToArray())
$report.failures = @($script:failures.ToArray())
$report.cleanup = $script:cleanup
if ($script:failures.Count -gt 0 -or @($script:tests | Where-Object { -not $_.passed }).Count -gt 0) {
  Write-Error ('Independent diagnostic harness validation FAILED: ' + (@($script:failures) -join '; ')) -ErrorAction Continue
  exit 1
}
Write-Host 'Independent diagnostic harness validation PASSED.'
exit 0
) { throw 'Exact source branch commit SHA is required.' }
    if (Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue) { throw 'Bridge service exists on runner; refusing to touch it.' }
    if (Test-Path -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\Install-BridgeService.ps1')) {
      if (Select-String -LiteralPath $PSCommandPath -Pattern 'Install-BridgeService\.ps1\s+-|Test-InstalledProvisioningService\.ps1\s*$' -Quiet) {
        throw 'Independent harness contains a forbidden actual bridge invocation.'
      }
    }
    'manual workflow_dispatch only; current branch; bridge service absent; no bridge installer/probe invocation'
  }
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $report.runner.os = [string]$osInfo.Caption
  $report.runner.osVersion = [string]$osInfo.Version
  Invoke-Test 'fresh-windows-server-2022-runner' {
    if ([string]$osInfo.Caption -notmatch 'Windows Server 2022') { throw ('Unexpected OS: ' + $osInfo.Caption) }
    if ($env:ImageOS -notmatch '(?i)windows2022|win22') { throw ('Unexpected hosted runner image: ' + $env:ImageOS) }
    $osInfo.Caption + '; build=' + $osInfo.BuildNumber + '; image=' + $env:ImageOS + '; imageVersion=' + $env:ImageVersion
  }
  $pyInfo = & $script:pythonExe -c 'import importlib.metadata,json,platform,sys; print(json.dumps({"version":platform.python_version(),"sys_version":sys.version,"pywin32":importlib.metadata.version("pywin32")}))'
  $pythonMetadata = $pyInfo | ConvertFrom-Json -ErrorAction Stop
  $report.python.version = [string]$pythonMetadata.sys_version
  $report.python.pywin32Version = [string]$pythonMetadata.pywin32
  $report.python.basePrefix = [string](& $script:pythonExe -c 'import sys; print(sys.base_prefix)')
  Invoke-Test 'pinned-python-and-pywin32' {
    if ($pythonMetadata.version -ne '3.11.9') { throw ('Expected Python 3.11.9, got ' + $pythonMetadata.version) }
    if ($pythonMetadata.pywin32 -ne '306') { throw ('Expected pywin32 306, got ' + $pythonMetadata.pywin32) }
    'Python ' + $pythonMetadata.sys_version + '; pywin32=' + $pythonMetadata.pywin32
  }
  $pythonServiceCandidate = & $script:pythonExe -c 'import pathlib,win32; root=pathlib.Path(win32.__file__).resolve().parent; matches=[p for p in root.rglob("*") if p.is_file() and p.name.lower()=="pythonservice.exe"]; print(matches[0] if matches else "")'
  $script:pythonServiceExe = ([string]$pythonServiceCandidate).Trim()
  $report.python.pythonServiceExe = $script:pythonServiceExe
  Invoke-Test 'pythonservice-exe-resource-discovery' {
    if (-not $script:pythonServiceExe -or -not (Test-Path -LiteralPath $script:pythonServiceExe -PathType Leaf)) { throw 'pywin32 wheel did not provide pythonservice.exe.' }
    'exact resource image=' + $script:pythonServiceExe
  }
  if (-not $script:pythonServiceExe) { throw 'Cannot proceed without the exact pywin32 pythonservice.exe resource.' }
  $script:eventMarker = 'VX-DIAG-HARNESS-' + [guid]::NewGuid().ToString('N')
  $eventPath = $script:sourcePath
  if (Test-Path -LiteralPath $eventPath) {
    $existing = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$existing.EventMessageFile -ine $script:pythonServiceExe -or [int]$existing.TypesSupported -ne 7) {
      throw 'Pre-existing Python Service Event Log source does not match exact test resource; refusing modification.'
    }
    $report.eventLog.preexistingSourcePreserved = $true
  } else {
    New-Item -Path $eventPath -ErrorAction Stop | Out-Null
    $script:sourceCreatedByTest = $true
    New-ItemProperty -Path $eventPath -Name EventMessageFile -Value $script:pythonServiceExe -PropertyType String -ErrorAction Stop | Out-Null
    New-ItemProperty -Path $eventPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  }
  $report.eventLog.messageFile = $script:pythonServiceExe
  $report.eventLog.createdByTest = $script:sourceCreatedByTest
  Invoke-Test 'event-log-source-registration' {
    $current = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$current.EventMessageFile -ine $script:pythonServiceExe -or [int]$current.TypesSupported -ne 7) { throw 'Python Service Event Log source values mismatch.' }
    'EventMessageFile=' + $current.EventMessageFile + '; TypesSupported=' + $current.TypesSupported + '; createdByTest=' + $script:sourceCreatedByTest
  }
  $uniqueSourceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $uniqueSourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $uniqueSourceName
  $uniqueSourceOwned = $false
  Invoke-Test 'event-log-owned-source-create-remove-and-preserve' {
    Set-EventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName
    $uniqueSourceOwned = $true
    $preexistingSentinelName = 'VxDiagPreserve' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sentinelRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $preexistingSentinelName
    Set-EventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName
    $sentinelOwned = $true
    $removed = Remove-OwnedEventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName $uniqueSourceOwned
    if (-not $removed -or (Test-Path -LiteralPath $uniqueSourcePath)) { throw 'Harness-owned source was not removed.' }
    $preserved = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $false
    if ($preserved -or -not (Test-Path -LiteralPath $sentinelRegistryPath)) { throw 'Cleanup removed a source not owned by that cleanup scope.' }
    $null = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $sentinelOwned
    'owned test source removed; source outside owner scope remained until its separate cleanup'
  }
  $script:eventSourceOwnedForCleanup = $script:sourceCreatedByTest
  New-Item -ItemType Directory -Path $script:diagPath -ErrorAction Stop | Out-Null
  $script:probeUserPassword = ([guid]::NewGuid().ToString('N') + '!aA9')
  $script:probeUserSecurePassword = ConvertTo-SecureString $script:probeUserPassword -AsPlainText -Force
  $existingProbeUser = Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue
  if ($existingProbeUser) { throw 'Random unauthorized-write test user already exists; refusing to modify it.' }
  $null = New-LocalUser -Name $script:probeUser -Password $script:probeUserSecurePassword -Description 'Disposable diagnostic harness ACL test identity' -AccountNeverExpires -PasswordNeverExpires -ErrorAction Stop
  $script:probeUserCreatedByTest = $true
  $probeSid = (Get-LocalUser -Name $script:probeUser).SID.Value
  $script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Random harmless service name already exists; refusing to modify it.' }
  Start-HarmlessServiceFixture
  $script:serviceInstallAttempted = $true
  $installOutput = @(& $script:pythonExe $script:serviceScript install 2>&1 | ForEach-Object { [string]$_ })
  $installExit = $LASTEXITCODE
  $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
  Invoke-Test 'harmless-service-register-and-account' {
    if ($installExit -ne 0 -or -not $serviceInfo) { throw ('pywin32 test service install failed; exit=' + $installExit + '; output=' + ($installOutput -join ' ')) }
    if ([string]$serviceInfo.PathName -notmatch [regex]::Escape($script:pythonServiceExe)) { throw 'New service image does not match the exact selected pywin32 service host.' }
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name VxDiagnosticHarnessOwner -Value $script:serviceOwnershipMarker -PropertyType String -ErrorAction Stop | Out-Null
    $script:serviceInstalledByTest = $true
    $virtualAccount = 'NT SERVICE\' + $script:serviceName
    $configOutput = @(& sc.exe config $script:serviceName 'obj=' $virtualAccount 'password=' '' 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) { throw ('Could not assign only the newly-created test service its own virtual identity: ' + ($configOutput -join ' ')) }
    $script:serviceSid = ([Security.Principal.NTAccount]::new($virtualAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @('PATH=' + $report.python.basePrefix) -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    $script:cleanup.serviceAccount = $virtualAccount
    $script:cleanup.serviceSid = $script:serviceSid
    $script:cleanup.serviceSpecificPath = $report.python.basePrefix
    $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
    if ([string]$serviceInfo.StartName -ine $virtualAccount) { throw 'SCM account does not match the dedicated test virtual identity.' }
    'service=' + $script:serviceName + '; account=' + $serviceInfo.StartName + '; SID=' + $script:serviceSid
  }
  if (-not $script:serviceSid) { throw 'Cannot continue ACL test without the disposable service SID.' }
  $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
  $report.diagnosticDirectory.allowedSids = $allowedSids
  Set-ExactDiagnosticAcl $script:diagPath $true $allowedSids
  $report.diagnosticDirectory.aclVerified = $true
  Invoke-Test 'diagnostic-directory-exact-acl' {
    Assert-ExactDiagnosticAcl $script:diagPath $allowedSids $true
    $rules = @( (Get-Acl -LiteralPath $script:diagPath).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) )
    $required = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
    $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (($actual -join ',') -cne ($required -join ',')) { throw 'Directory permissions differ from the exact SYSTEM, Administrators and test service SID allowlist.' }
    'exact protected DACL verified; no broad Users/Everyone ACEs'
  }
  Invoke-Test 'procmon-same-image-unrelated-pid-exclusion-fixture' { Test-ProcmonSameImagePidExclusion }
  $servicePathName = [string]$serviceInfo.PathName
  if ($servicePathName -match '^\s*"([^"]+)"') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  elseif ($servicePathName -match '^\s*(\S+\.exe)(?:\s|$)') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  else { throw 'SCM test service ImagePath is ambiguous.' }
  if ($serviceImage -ine $script:pythonServiceExe) { throw ('SCM did not register the exact selected pythonservice.exe: ' + $serviceImage) }
  $report.service.image = $serviceImage
  Invoke-Test 'service-file-write-through-restricted-acl' {
    $startTime = [DateTimeOffset]::UtcNow.ToString('o')
    $script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:wmiSourceId -ErrorAction Stop | Out-Null
    $procmonZip = Join-Path $script:diagPath 'ProcessMonitor.zip'
    $procmonTool = Join-Path $script:diagPath 'procmon-tool'
    Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/ProcessMonitor.zip' -OutFile $procmonZip -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $procmonZip -DestinationPath $procmonTool -Force
    $script:procmonExe = Join-Path $procmonTool 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:procmonExe -PathType Leaf)) { throw 'Sysinternals archive did not contain Procmon64.exe.' }
    $signature = Get-AuthenticodeSignature -FilePath $script:procmonExe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') { throw 'Procmon Authenticode signature was not verified.' }
    if (Get-Process -Name Procmon64 -ErrorAction SilentlyContinue) { throw 'An unexpected pre-existing Procmon64 process is present; refusing to terminate it.' }
    $script:procmonStarted = $true
    $procmonProcess = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', ('"' + $script:pmlPath + '"')) -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $readyDeadline -and (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0)) {
      if ($procmonProcess.HasExited) { throw ('Procmon exited before creating its backing trace; exit=' + $procmonProcess.ExitCode) }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0) { throw 'Procmon backing file did not become ready.' }
    Write-DurableText $script:sentinelPath 'capture-active-sentinel'
    Remove-Item -LiteralPath $script:sentinelPath -Force
    Start-Service -Name $script:serviceName -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $currentService = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
      if ($currentService -and $currentService.State -eq 'Running' -and [int]$currentService.ProcessId -gt 0) { break }
      Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $currentService -or $currentService.State -ne 'Running' -or [int]$currentService.ProcessId -le 0) { throw 'Harmless test service did not reach Running with an SCM PID.' }
    $script:scmPid = [int]$currentService.ProcessId
    $report.service.processId = $script:scmPid
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $serviceReadyPath = Join-Path $script:diagPath 'service-started.json'
    $childReadyPath = Join-Path $script:diagPath 'child-started.json'
    while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath))) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath)) { throw 'Test service did not write readiness evidence or spawn its harmless child.' }
    $servicePayload = Get-Content -LiteralPath $serviceReadyPath -Raw | ConvertFrom-Json
    $childPayload = Get-Content -LiteralPath $childReadyPath -Raw | ConvertFrom-Json
    $script:childPid = [int]$childPayload.pid
    $report.service.childProcessId = $script:childPid
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
    $ownerSidResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
    $actualOwner = if ($ownerResult.Domain) { $ownerResult.Domain + '\' + $ownerResult.User } else { [string]$ownerResult.User }
    if ([int]$ownerSidResult.ReturnValue -ne 0 -or [string]$ownerSidResult.Sid -cne $script:serviceSid -or $actualOwner -ine ('NT SERVICE\' + $script:serviceName)) {
      throw ('Live harmless service process account/SID mismatch: account=' + $actualOwner + '; SID=' + [string]$ownerSidResult.Sid)
    }
    $report.service.actualTokenAccount = $actualOwner
    $report.diagnosticDirectory.serviceWriteVerified = $true
    Assert-ExactDiagnosticAcl $serviceReadyPath $allowedSids $false
    'service identity wrote readiness file; SCM PID=' + $script:scmPid + '; child PID=' + $script:childPid + '; actual token SID=' + $script:serviceSid
  }
  if ($script:procmonStarted) {
    $script:unrelatedProcess = Start-Process -FilePath $script:pythonServiceExe -PassThru -WindowStyle Hidden
    $script:unrelatedPid = [int]$script:unrelatedProcess.Id
    $report.service.unrelatedPid = $script:unrelatedPid
    $null = $script:unrelatedProcess.WaitForExit(10000)
    if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
  }
  Invoke-Test 'unauthorized-identity-write-denied' {
    $script:probeExe = Join-Path $env:RUNNER_TEMP ('unauthorized-write-probe-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $probeCode = @'
param([string]$Target)
try { [IO.File]::WriteAllText($Target, 'UNAUTHORIZED_WRITE'); exit 21 }
catch [System.UnauthorizedAccessException] { exit 0 }
catch [System.Security.SecurityException] { exit 0 }
catch { exit 22 }
'@
    Write-DurableText $script:probeExe $probeCode
    $target = Join-Path $script:diagPath 'unauthorized-write.txt'
    $cred = [pscredential]::new($script:probeUser, $script:probeUserSecurePassword)
    $child = Start-Process -FilePath (Get-Command pwsh.exe -ErrorAction Stop).Source -Credential $cred -LoadUserProfile -ArgumentList @('-NoProfile', '-File', ('"' + $script:probeExe + '"'), ('"' + $target + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($child.ExitCode -ne 0 -or (Test-Path -LiteralPath $target)) { throw ('Unauthorized user write was not denied; child exit=' + $child.ExitCode) }
    $report.diagnosticDirectory.unauthorizedWriteDenied = $true
    'local non-admin identity received access denied; no target file created'
  }
  Invoke-Test 'wmi-scm-procmon-pid-attribution' {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    if ([int]$process.ProcessId -ne $script:scmPid) { throw 'SCM PID did not resolve to a live process.' }
    $unrelatedInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:unrelatedPid) -ErrorAction SilentlyContinue
    if ($unrelatedInfo -and [string]$unrelatedInfo.ExecutablePath -ine $script:pythonServiceExe) { throw 'Unrelated PID did not use the same pythonservice.exe image.' }
    $stopOutput = @(& $script:procmonExe '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
    $script:procmonStarted = $false
    if ($LASTEXITCODE -ne 0) { throw ('Procmon stop returned ' + $LASTEXITCODE) }
    $exportArgs = @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"'))
    $export = Start-Process -FilePath $script:procmonExe -ArgumentList $exportArgs -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $script:fullCsvPath)) { throw ('Procmon CSV export failed: exit=' + $export.ExitCode) }
    $summary = Get-ProcmonCsvPath $script:pythonServiceExe $script:sentinelPath @([string]$script:scmPid)
    $report.service.processFilterRoots = @($summary.rootPids)
    $wmiRecords = Receive-HarnessWmiEvents
    Write-DurableText $script:wmiEvidencePath ($wmiRecords | ConvertTo-Json -Depth 6)
    $report.service.wmiPids = @($wmiRecords | ForEach-Object { [string]$_.processId } | Sort-Object -Unique)
    $rootMatches = @($summary.rootPids | Where-Object { [int]$_ -eq $script:scmPid })
    if ($rootMatches.Count -ne 1 -or @($summary.rootPids).Count -ne 1) { throw ('Procmon roots did not equal the exact SCM PID; roots=' + (@($summary.rootPids) -join ',')) }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0 -or @($summary.processTreePids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0) {
      throw ('Unrelated same-image PID was incorrectly included by process attribution: ' + $script:unrelatedPid)
    }
    if (@($summary.processTreePids | Where-Object { [int]$_ -eq $script:childPid }).Count -ne 1) { throw 'Procmon PID tree did not include the harmless service child process.' }
    if (-not $summary.captureSentinelObserved) { throw 'Procmon filter did not observe the capture sentinel.' }
    if (@($wmiRecords | Where-Object { [int]$_.processId -eq $script:scmPid }).Count -eq 0 -or @($wmiRecords | Where-Object { [int]$_.processId -eq $script:childPid }).Count -eq 0) { throw 'WMI start events did not independently observe SCM and child PIDs.' }
    'SCM PID=' + $script:scmPid + '; WMI PIDs=' + ($report.service.wmiPids -join ',') + '; Procmon roots=' + (@($summary.rootPids) -join ',') + '; child=' + $script:childPid + '; unrelated same-image PID excluded=' + $script:unrelatedPid
  }
  Invoke-Test 'event-log-report-from-harmless-service' {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $found = $false
    do {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $script:sourceName; StartTime = [DateTime]::UtcNow.AddMinutes(-15) } -ErrorAction SilentlyContinue | Select-Object -First 100)
      if (@($events | Where-Object { $_.Message -and $_.Message.Contains($script:eventMarker) }).Count -gt 0) { $found = $true; break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $found) { throw 'Service-account pywin32 Event Log message was not observed from the registered Python Service source.' }
    $report.eventLog.eventObserved = $true
    'Application event from Python Service contains the unique synthetic harness marker'
  }
  Invoke-Test 'secret-scan-and-write-failure-contract' {
    $utf8Path = Join-Path $script:diagPath 'scan-utf8.txt'
    $utf16Path = Join-Path $script:diagPath 'scan-utf16.txt'
    $binaryPath = Join-Path $script:diagPath 'scan-binary.bin'
    $prefix = 'A' * 65530
    Write-DurableText $utf8Path ($prefix + $script:syntheticSecret + ' tail')
    [IO.File]::WriteAllText($utf16Path, ('wide:' + $script:syntheticSecret), [Text.Encoding]::Unicode)
    $binary = [byte[]]([Text.Encoding]::UTF8.GetBytes(('B' * 65520 + $script:syntheticSecret)) + [Text.Encoding]::Unicode.GetBytes($script:syntheticSecret))
    [IO.File]::WriteAllBytes($binaryPath, $binary)
    $report.evidence.scanTextUtf8Detected = Test-FileContainsSecret $utf8Path $script:syntheticSecret
    $report.evidence.scanTextUtf16Detected = Test-FileContainsSecret $utf16Path $script:syntheticSecret
    $report.evidence.scanBinaryDetected = Test-FileContainsSecret $binaryPath $script:syntheticSecret
    if (-not $report.evidence.scanTextUtf8Detected -or -not $report.evidence.scanTextUtf16Detected -or -not $report.evidence.scanBinaryDetected) {
      throw 'Streaming scan missed a synthetic secret in UTF-8, UTF-16 or binary evidence.'
    }
    Remove-Item -LiteralPath $utf8Path, $utf16Path, $binaryPath -Force
    try { Write-DiagnosticRecord (Join-Path $script:diagPath 'missing-parent\failure.json') '{}' } catch {
      if ([string]$_.Exception.Message -notmatch '^DIAGNOSTIC_WRITE_FAILED:') { throw 'Diagnostic write failure was not reported with the clear error prefix.' }
    }
    if (-not $script:writeFailureObserved) { throw 'Injected diagnostic write failure was not surfaced.' }
    $report.evidence.writeFailureWasClear = $true
    'UTF-8/UTF-16/binary secret scan detected across chunk boundary; injected file write failure returned DIAGNOSTIC_WRITE_FAILED'
  }
} catch {
  $script:failures.Add('harness-abort: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' '))
  Write-Error ('Harness stopped safely: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) -ErrorAction Continue
} finally {
  if ($script:unrelatedProcess) {
    try {
      if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
      if (-not $script:unrelatedProcess.HasExited) { throw 'Disposable same-image process did not exit after cleanup.' }
      $script:cleanup.unrelatedProcessRemoved = $true
    } catch { $script:failures.Add('cleanup-unrelated-process: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:procmonStarted -and $script:procmonExe) {
      $null = & $script:procmonExe '/Terminate' 2>&1
      $script:procmonStarted = $false
    }
  } catch { $script:failures.Add('cleanup-procmon: ' + $_.Exception.GetType().Name) }
  if ($script:serviceInstallAttempted) {
    try {
      $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue
      if ($running) {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        $owned = $false
        if ($script:serviceInstalledByTest -and (Test-Path -LiteralPath $serviceRegistryPath)) {
          $serviceKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          $currentInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
          $owned = ([string]$serviceKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) -and
            ([string]$currentInfo.PathName).IndexOf($script:pythonServiceExe, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
        if (-not $owned) {
          $script:cleanup.servicePreservedNotProvenOwned = $true
        } else {
          if ($running.Status -ne 'Stopped') { Stop-Service -Name $script:serviceName -Force -ErrorAction Stop }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $running -or $running.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) {
            $null = & $script:pythonExe $script:serviceScript remove 2>&1
            if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue)) { $null = & sc.exe delete $script:serviceName }
          }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $remaining = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $remaining) { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Disposable service remains after cleanup.' }
          $script:cleanup.serviceRemoved = $true
          $report.service.cleanupRemoved = $true
        }
      } else {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        if (Test-Path -LiteralPath $serviceRegistryPath) {
          $remainingKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          if ([string]$remainingKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) {
            throw 'Owned disposable service registry key remains after service removal.'
          }
          $script:cleanup.serviceRegistryKeyPreservedNotProvenOwned = $true
        }
        $script:cleanup.serviceRemoved = $true
        $report.service.cleanupRemoved = $true
      }
    } catch { $script:failures.Add('cleanup-service: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
  if ($script:probeUserCreatedByTest) {
    try {
      Remove-LocalUser -Name $script:probeUser -ErrorAction Stop
      if (Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue) { throw 'Temporary unauthorized-write account remains.' }
      $script:cleanup.probeUserRemoved = $true
      $script:probeUserPassword = $null
      $script:probeUserSecurePassword = $null
    } catch { $script:failures.Add('cleanup-probe-user: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:wmiSourceId) { Unregister-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue; Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue }
  } catch { $script:failures.Add('cleanup-wmi-subscription: ' + $_.Exception.GetType().Name) }
  foreach ($ownedSource in @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and -not $_.removed })) {
    try {
      $null = Remove-OwnedEventSource $ownedSource.path $ownedSource.messageFile $ownedSource.name $true
    } catch { $script:failures.Add('cleanup-owned-test-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
  }
  $script:cleanup.testEventSourcesCreated = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest }).Count
  $script:cleanup.testEventSourcesRemoved = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and $_.removed }).Count
  $script:cleanup.testEventSourceCleanupVerified = ($script:cleanup.testEventSourcesCreated -eq $script:cleanup.testEventSourcesRemoved)
  if (-not $script:cleanup.testEventSourceCleanupVerified) { $script:failures.Add('cleanup-test-event-sources: one or more harness-owned Event Log sources remain') }
  try {
    $removedSource = Remove-OwnedEventSource $script:sourcePath $script:pythonServiceExe $script:sourceName $script:sourceCreatedByTest
    $script:cleanup.pythonServiceSourceRemoved = [bool]$removedSource
    $script:cleanup.pythonServiceSourcePreservedWhenPreexisting = (-not $script:sourceCreatedByTest -and (Test-Path -LiteralPath $script:sourcePath))
    $report.eventLog.cleanupRemovedOwnedSource = [bool]$removedSource
    $sourceCleanupVerified = if ($script:sourceCreatedByTest) { [bool]$removedSource -and -not (Test-Path -LiteralPath $script:sourcePath) } else { (Test-Path -LiteralPath $script:sourcePath) }
    Add-TestResult 'python-service-source-cleanup' $sourceCleanupVerified $(if ($script:sourceCreatedByTest) { 'test-created source removed after service cleanup' } else { 'pre-existing matching source preserved' })
  } catch {
    $script:failures.Add('cleanup-python-event-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
    Add-TestResult 'python-service-source-cleanup' $false ('cleanup error: ' + $_.Exception.GetType().Name)
  }
  try {
    if ($script:procmonExe -and (Test-Path -LiteralPath $script:pmlPath) -and -not (Test-Path -LiteralPath $script:fullCsvPath)) {
      $export = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"')) -WindowStyle Hidden -Wait -PassThru
      if ($export.ExitCode -eq 0 -and (Test-Path -LiteralPath $script:fullCsvPath)) {
        $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
        $hints = if ($script:scmPid) { @([int]$script:scmPid) } else { @() }
        Write-DurableText $script:pidHintsPath (ConvertTo-Json -InputObject ([int[]]$hints) -Compress)
        $filterResult = @(& $script:pythonExe $filterScript $script:fullCsvPath $script:filteredCsvPath $script:pythonServiceExe $script:sentinelPath $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
        $script:cleanup.postFailureFilteredEvidenceCreated = ($LASTEXITCODE -eq 0 -and (Test-Path $script:filteredCsvPath))
      }
    }
  } catch { $script:failures.Add('cleanup-final-evidence: ' + $_.Exception.GetType().Name) }
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:fullCsvPath, $script:pidHintsPath, $script:probeExe -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path -LiteralPath $script:diagPath) {
      $pmlExists = Test-Path -LiteralPath $script:pmlPath -PathType Leaf
      if ($pmlExists) { $report.evidence.pmlSha256 = (Get-FileHash -LiteralPath $script:pmlPath -Algorithm SHA256).Hash }
      $textExtensions = @('.json', '.jsonl', '.csv', '.txt', '.log', '.xml', '.py', '.ps1', '.yaml', '.yml', '.md', '.ini', '.config', '.bat', '.cmd')
      foreach ($file in Get-ChildItem -LiteralPath $script:diagPath -File -Recurse -Force) {
        if (-not (Test-FileContainsSecret $file.FullName $script:syntheticSecret)) { continue }
        if ($file.Extension.ToLowerInvariant() -in $textExtensions) {
          $bytes = [IO.File]::ReadAllBytes($file.FullName)
          $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
          $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
          $useUtf16 = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) -or
            ($utf16.Contains($script:syntheticSecret) -and -not $utf8.Contains($script:syntheticSecret))
          $content = if ($useUtf16) { $utf16 } else { $utf8 }
          Write-DurableText $file.FullName ($content.Replace($script:syntheticSecret, '[REDACTED]'))
          $script:cleanup.syntheticSecretsRedacted++
          if (Test-FileContainsSecret $file.FullName $script:syntheticSecret) { throw ('Secret remained after text sanitization: ' + $file.Name) }
        } else {
          Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
          $script:cleanup.binaryWithSyntheticSecretRemoved = $true
        }
      }
      $machinePathAfter = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $script:cleanup.machinePathUnchanged = ($machinePathAfter -ceq $script:machinePathBefore)
      if (-not $script:cleanup.machinePathUnchanged) { $script:failures.Add('machine-path: machine-wide PATH changed during harness; investigate disposable runner') }
      $requiredEvidence = @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath)
      $evidenceSurvived = @($requiredEvidence | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -eq $requiredEvidence.Count
      $report.evidence.survivesCleanup = [bool]$evidenceSurvived
      $script:cleanup.runnerTempEvidenceDirectory = $script:diagPath
      $script:cleanup.includedEvidenceHashesMatch = [bool]$evidenceSurvived
      $script:cleanup.pmlSha256 = $report.evidence.pmlSha256
      if (-not $evidenceSurvived) { $script:failures.Add('evidence-survival: filtered evidence missing after normal cleanup') }
      $report.cleanup = $script:cleanup
      $report.tests = @($script:tests.ToArray())
      $report.failures = @($script:failures.ToArray())
      $report.evidence.pmlExcludedFromArtifact = $true
      Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)

      $manifestFiles = @()
      foreach ($file in @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath, $script:reportPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
          $item = Get-Item -LiteralPath $file
          $manifestFiles += [ordered]@{ path = $item.Name; bytes = [long]$item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
        }
      }
      $hashesMatch = ($manifestFiles.Count -eq 4)
      foreach ($entry in $manifestFiles) {
        $path = Join-Path $script:diagPath $entry.path
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $entry.sha256) { $hashesMatch = $false }
      }
      if (-not $hashesMatch) {
        $script:failures.Add('evidence-manifest: included file hashes did not match immediately before manifest write')
        $report.evidence.survivesCleanup = $false
        $report.cleanup.includedEvidenceHashesMatch = $false
        $report.failures = @($script:failures.ToArray())
        Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)
        $reportEntry = @($manifestFiles | Where-Object { $_.path -eq 'validation-report.json' } | Select-Object -First 1)
        if ($reportEntry.Count -gt 0) {
          $reportEntry[0].sha256 = (Get-FileHash -LiteralPath $script:reportPath -Algorithm SHA256).Hash
          $reportEntry[0].bytes = (Get-Item -LiteralPath $script:reportPath).Length
        }
      }
      $manifest = [ordered]@{
        createdAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        commitSha = $env:HARNESS_SOURCE_SHA
        runUrl = $report.runUrl
        runner = $report.runner
        python = $report.python
        files = $manifestFiles
        excludedPml = [ordered]@{ name = 'process-monitor-full.pml'; presentOnRunner = $pmlExists; sha256 = $report.evidence.pmlSha256; excludedFromArtifact = $true }
        evidenceSurvivedServiceAndIdentityCleanup = [bool]$evidenceSurvived
        cleanup = $script:cleanup
      }
      Write-DurableText $script:manifestPath ($manifest | ConvertTo-Json -Depth 12)
      $finalManifestHash = (Get-FileHash -LiteralPath $script:manifestPath -Algorithm SHA256).Hash
      Write-Host ('MANIFEST_SHA256=' + $finalManifestHash)
      Write-Host ('RUN_URL=' + $report.runUrl)
      Write-Host ('COMMIT_SHA=' + $env:HARNESS_SOURCE_SHA)
      foreach ($entry in $manifestFiles) { Write-Host ('EVIDENCE_SHA256 ' + $entry.path + '=' + $entry.sha256) }
      if (-not (Test-Path -LiteralPath $script:pmlPath)) { Write-Host 'PML_LOCAL_STATE=not-present-or-removed-after-secret-scan' }
    }
  } catch { $script:failures.Add('cleanup-evidence-manifest: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
}
$report.tests = @($script:tests.ToArray())
$report.failures = @($script:failures.ToArray())
$report.cleanup = $script:cleanup
if ($script:failures.Count -gt 0 -or @($script:tests | Where-Object { -not $_.passed }).Count -gt 0) {
  Write-Error ('Independent diagnostic harness validation FAILED: ' + (@($script:failures) -join '; ')) -ErrorAction Continue
  exit 1
}
Write-Host 'Independent diagnostic harness validation PASSED.'
exit 0
) { throw 'Harness source commit SHA is missing or invalid.' }
    if (Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue) { throw 'Bridge service exists on runner; refusing to touch it.' }
    if (Test-Path -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\Install-BridgeService.ps1')) {
      if (Select-String -LiteralPath $PSCommandPath -Pattern 'Install-BridgeService\.ps1\s+-|Test-InstalledProvisioningService\.ps1\s*$' -Quiet) {
        throw 'Independent harness contains a forbidden actual bridge invocation.'
      }
    }
    'manual workflow_dispatch only; current branch; bridge service absent; no bridge installer/probe invocation'
  }
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $report.runner.os = [string]$osInfo.Caption
  $report.runner.osVersion = [string]$osInfo.Version
  Invoke-Test 'fresh-windows-server-2022-runner' {
    if ([string]$osInfo.Caption -notmatch 'Windows Server 2022') { throw ('Unexpected OS: ' + $osInfo.Caption) }
    if ($env:ImageOS -notmatch '(?i)windows2022|win22') { throw ('Unexpected hosted runner image: ' + $env:ImageOS) }
    $osInfo.Caption + '; build=' + $osInfo.BuildNumber + '; image=' + $env:ImageOS + '; imageVersion=' + $env:ImageVersion
  }
  $pyInfo = & $script:pythonExe -c 'import importlib.metadata,json,platform,sys; print(json.dumps({"version":platform.python_version(),"sys_version":sys.version,"pywin32":importlib.metadata.version("pywin32")}))'
  $pythonMetadata = $pyInfo | ConvertFrom-Json -ErrorAction Stop
  $report.python.version = [string]$pythonMetadata.sys_version
  $report.python.pywin32Version = [string]$pythonMetadata.pywin32
  $report.python.basePrefix = [string](& $script:pythonExe -c 'import sys; print(sys.base_prefix)')
  Invoke-Test 'pinned-python-and-pywin32' {
    if ($pythonMetadata.version -ne '3.11.9') { throw ('Expected Python 3.11.9, got ' + $pythonMetadata.version) }
    if ($pythonMetadata.pywin32 -ne '306') { throw ('Expected pywin32 306, got ' + $pythonMetadata.pywin32) }
    'Python ' + $pythonMetadata.sys_version + '; pywin32=' + $pythonMetadata.pywin32
  }
  $pythonServiceCandidate = & $script:pythonExe -c 'import pathlib,win32; root=pathlib.Path(win32.__file__).resolve().parent; matches=[p for p in root.rglob("*") if p.is_file() and p.name.lower()=="pythonservice.exe"]; print(matches[0] if matches else "")'
  $script:pythonServiceExe = ([string]$pythonServiceCandidate).Trim()
  $report.python.pythonServiceExe = $script:pythonServiceExe
  Invoke-Test 'pythonservice-exe-resource-discovery' {
    if (-not $script:pythonServiceExe -or -not (Test-Path -LiteralPath $script:pythonServiceExe -PathType Leaf)) { throw 'pywin32 wheel did not provide pythonservice.exe.' }
    'exact resource image=' + $script:pythonServiceExe
  }
  if (-not $script:pythonServiceExe) { throw 'Cannot proceed without the exact pywin32 pythonservice.exe resource.' }
  $script:eventMarker = 'VX-DIAG-HARNESS-' + [guid]::NewGuid().ToString('N')
  $eventPath = $script:sourcePath
  if (Test-Path -LiteralPath $eventPath) {
    $existing = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$existing.EventMessageFile -ine $script:pythonServiceExe -or [int]$existing.TypesSupported -ne 7) {
      throw 'Pre-existing Python Service Event Log source does not match exact test resource; refusing modification.'
    }
    $report.eventLog.preexistingSourcePreserved = $true
  } else {
    New-Item -Path $eventPath -ErrorAction Stop | Out-Null
    $script:sourceCreatedByTest = $true
    New-ItemProperty -Path $eventPath -Name EventMessageFile -Value $script:pythonServiceExe -PropertyType String -ErrorAction Stop | Out-Null
    New-ItemProperty -Path $eventPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  }
  $report.eventLog.messageFile = $script:pythonServiceExe
  $report.eventLog.createdByTest = $script:sourceCreatedByTest
  Invoke-Test 'event-log-source-registration' {
    $current = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$current.EventMessageFile -ine $script:pythonServiceExe -or [int]$current.TypesSupported -ne 7) { throw 'Python Service Event Log source values mismatch.' }
    'EventMessageFile=' + $current.EventMessageFile + '; TypesSupported=' + $current.TypesSupported + '; createdByTest=' + $script:sourceCreatedByTest
  }
  $uniqueSourceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $uniqueSourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $uniqueSourceName
  $uniqueSourceOwned = $false
  Invoke-Test 'event-log-owned-source-create-remove-and-preserve' {
    Set-EventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName
    $uniqueSourceOwned = $true
    $preexistingSentinelName = 'VxDiagPreserve' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sentinelRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $preexistingSentinelName
    Set-EventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName
    $sentinelOwned = $true
    $removed = Remove-OwnedEventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName $uniqueSourceOwned
    if (-not $removed -or (Test-Path -LiteralPath $uniqueSourcePath)) { throw 'Harness-owned source was not removed.' }
    $preserved = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $false
    if ($preserved -or -not (Test-Path -LiteralPath $sentinelRegistryPath)) { throw 'Cleanup removed a source not owned by that cleanup scope.' }
    $null = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $sentinelOwned
    'owned test source removed; source outside owner scope remained until its separate cleanup'
  }
  $script:eventSourceOwnedForCleanup = $script:sourceCreatedByTest
  New-Item -ItemType Directory -Path $script:diagPath -ErrorAction Stop | Out-Null
  $script:probeUserPassword = ([guid]::NewGuid().ToString('N') + '!aA9')
  $script:probeUserSecurePassword = ConvertTo-SecureString $script:probeUserPassword -AsPlainText -Force
  $existingProbeUser = Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue
  if ($existingProbeUser) { throw 'Random unauthorized-write test user already exists; refusing to modify it.' }
  $null = New-LocalUser -Name $script:probeUser -Password $script:probeUserSecurePassword -Description 'Disposable diagnostic harness ACL test identity' -AccountNeverExpires -PasswordNeverExpires -ErrorAction Stop
  $script:probeUserCreatedByTest = $true
  $probeSid = (Get-LocalUser -Name $script:probeUser).SID.Value
  $script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Random harmless service name already exists; refusing to modify it.' }
  Start-HarmlessServiceFixture
  $script:serviceInstallAttempted = $true
  $installOutput = @(& $script:pythonExe $script:serviceScript install 2>&1 | ForEach-Object { [string]$_ })
  $installExit = $LASTEXITCODE
  $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
  Invoke-Test 'harmless-service-register-and-account' {
    if ($installExit -ne 0 -or -not $serviceInfo) { throw ('pywin32 test service install failed; exit=' + $installExit + '; output=' + ($installOutput -join ' ')) }
    if ([string]$serviceInfo.PathName -notmatch [regex]::Escape($script:pythonServiceExe)) { throw 'New service image does not match the exact selected pywin32 service host.' }
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name VxDiagnosticHarnessOwner -Value $script:serviceOwnershipMarker -PropertyType String -ErrorAction Stop | Out-Null
    $script:serviceInstalledByTest = $true
    $virtualAccount = 'NT SERVICE\' + $script:serviceName
    $configOutput = @(& sc.exe config $script:serviceName 'obj=' $virtualAccount 'password=' '' 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) { throw ('Could not assign only the newly-created test service its own virtual identity: ' + ($configOutput -join ' ')) }
    $script:serviceSid = ([Security.Principal.NTAccount]::new($virtualAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @('PATH=' + $report.python.basePrefix) -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    $script:cleanup.serviceAccount = $virtualAccount
    $script:cleanup.serviceSid = $script:serviceSid
    $script:cleanup.serviceSpecificPath = $report.python.basePrefix
    $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
    if ([string]$serviceInfo.StartName -ine $virtualAccount) { throw 'SCM account does not match the dedicated test virtual identity.' }
    'service=' + $script:serviceName + '; account=' + $serviceInfo.StartName + '; SID=' + $script:serviceSid
  }
  if (-not $script:serviceSid) { throw 'Cannot continue ACL test without the disposable service SID.' }
  $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
  $report.diagnosticDirectory.allowedSids = $allowedSids
  Set-ExactDiagnosticAcl $script:diagPath $true $allowedSids
  $report.diagnosticDirectory.aclVerified = $true
  Invoke-Test 'diagnostic-directory-exact-acl' {
    Assert-ExactDiagnosticAcl $script:diagPath $allowedSids $true
    $rules = @( (Get-Acl -LiteralPath $script:diagPath).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) )
    $required = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
    $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (($actual -join ',') -cne ($required -join ',')) { throw 'Directory permissions differ from the exact SYSTEM, Administrators and test service SID allowlist.' }
    'exact protected DACL verified; no broad Users/Everyone ACEs'
  }
  Invoke-Test 'procmon-same-image-unrelated-pid-exclusion-fixture' { Test-ProcmonSameImagePidExclusion }
  $servicePathName = [string]$serviceInfo.PathName
  if ($servicePathName -match '^\s*"([^"]+)"') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  elseif ($servicePathName -match '^\s*(\S+\.exe)(?:\s|$)') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  else { throw 'SCM test service ImagePath is ambiguous.' }
  if ($serviceImage -ine $script:pythonServiceExe) { throw ('SCM did not register the exact selected pythonservice.exe: ' + $serviceImage) }
  $report.service.image = $serviceImage
  Invoke-Test 'service-file-write-through-restricted-acl' {
    $startTime = [DateTimeOffset]::UtcNow.ToString('o')
    $script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:wmiSourceId -ErrorAction Stop | Out-Null
    $procmonZip = Join-Path $script:diagPath 'ProcessMonitor.zip'
    $procmonTool = Join-Path $script:diagPath 'procmon-tool'
    Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/ProcessMonitor.zip' -OutFile $procmonZip -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $procmonZip -DestinationPath $procmonTool -Force
    $script:procmonExe = Join-Path $procmonTool 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:procmonExe -PathType Leaf)) { throw 'Sysinternals archive did not contain Procmon64.exe.' }
    $signature = Get-AuthenticodeSignature -FilePath $script:procmonExe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') { throw 'Procmon Authenticode signature was not verified.' }
    if (Get-Process -Name Procmon64 -ErrorAction SilentlyContinue) { throw 'An unexpected pre-existing Procmon64 process is present; refusing to terminate it.' }
    $script:procmonStarted = $true
    $procmonProcess = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', ('"' + $script:pmlPath + '"')) -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $readyDeadline -and (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0)) {
      if ($procmonProcess.HasExited) { throw ('Procmon exited before creating its backing trace; exit=' + $procmonProcess.ExitCode) }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0) { throw 'Procmon backing file did not become ready.' }
    Write-DurableText $script:sentinelPath 'capture-active-sentinel'
    Remove-Item -LiteralPath $script:sentinelPath -Force
    Start-Service -Name $script:serviceName -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $currentService = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
      if ($currentService -and $currentService.State -eq 'Running' -and [int]$currentService.ProcessId -gt 0) { break }
      Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $currentService -or $currentService.State -ne 'Running' -or [int]$currentService.ProcessId -le 0) { throw 'Harmless test service did not reach Running with an SCM PID.' }
    $script:scmPid = [int]$currentService.ProcessId
    $report.service.processId = $script:scmPid
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $serviceReadyPath = Join-Path $script:diagPath 'service-started.json'
    $childReadyPath = Join-Path $script:diagPath 'child-started.json'
    while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath))) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath)) { throw 'Test service did not write readiness evidence or spawn its harmless child.' }
    $servicePayload = Get-Content -LiteralPath $serviceReadyPath -Raw | ConvertFrom-Json
    $childPayload = Get-Content -LiteralPath $childReadyPath -Raw | ConvertFrom-Json
    $script:childPid = [int]$childPayload.pid
    $report.service.childProcessId = $script:childPid
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
    $ownerSidResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
    $actualOwner = if ($ownerResult.Domain) { $ownerResult.Domain + '\' + $ownerResult.User } else { [string]$ownerResult.User }
    if ([int]$ownerSidResult.ReturnValue -ne 0 -or [string]$ownerSidResult.Sid -cne $script:serviceSid -or $actualOwner -ine ('NT SERVICE\' + $script:serviceName)) {
      throw ('Live harmless service process account/SID mismatch: account=' + $actualOwner + '; SID=' + [string]$ownerSidResult.Sid)
    }
    $report.service.actualTokenAccount = $actualOwner
    $report.diagnosticDirectory.serviceWriteVerified = $true
    Assert-ExactDiagnosticAcl $serviceReadyPath $allowedSids $false
    'service identity wrote readiness file; SCM PID=' + $script:scmPid + '; child PID=' + $script:childPid + '; actual token SID=' + $script:serviceSid
  }
  if ($script:procmonStarted) {
    $script:unrelatedProcess = Start-Process -FilePath $script:pythonServiceExe -PassThru -WindowStyle Hidden
    $script:unrelatedPid = [int]$script:unrelatedProcess.Id
    $report.service.unrelatedPid = $script:unrelatedPid
    $null = $script:unrelatedProcess.WaitForExit(10000)
    if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
  }
  Invoke-Test 'unauthorized-identity-write-denied' {
    $script:probeExe = Join-Path $env:RUNNER_TEMP ('unauthorized-write-probe-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $probeCode = @'
param([string]$Target)
try { [IO.File]::WriteAllText($Target, 'UNAUTHORIZED_WRITE'); exit 21 }
catch [System.UnauthorizedAccessException] { exit 0 }
catch [System.Security.SecurityException] { exit 0 }
catch { exit 22 }
'@
    Write-DurableText $script:probeExe $probeCode
    $target = Join-Path $script:diagPath 'unauthorized-write.txt'
    $cred = [pscredential]::new($script:probeUser, $script:probeUserSecurePassword)
    $child = Start-Process -FilePath (Get-Command pwsh.exe -ErrorAction Stop).Source -Credential $cred -LoadUserProfile -ArgumentList @('-NoProfile', '-File', ('"' + $script:probeExe + '"'), ('"' + $target + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($child.ExitCode -ne 0 -or (Test-Path -LiteralPath $target)) { throw ('Unauthorized user write was not denied; child exit=' + $child.ExitCode) }
    $report.diagnosticDirectory.unauthorizedWriteDenied = $true
    'local non-admin identity received access denied; no target file created'
  }
  Invoke-Test 'wmi-scm-procmon-pid-attribution' {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    if ([int]$process.ProcessId -ne $script:scmPid) { throw 'SCM PID did not resolve to a live process.' }
    $unrelatedInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:unrelatedPid) -ErrorAction SilentlyContinue
    if ($unrelatedInfo -and [string]$unrelatedInfo.ExecutablePath -ine $script:pythonServiceExe) { throw 'Unrelated PID did not use the same pythonservice.exe image.' }
    $stopOutput = @(& $script:procmonExe '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
    $script:procmonStarted = $false
    if ($LASTEXITCODE -ne 0) { throw ('Procmon stop returned ' + $LASTEXITCODE) }
    $exportArgs = @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"'))
    $export = Start-Process -FilePath $script:procmonExe -ArgumentList $exportArgs -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $script:fullCsvPath)) { throw ('Procmon CSV export failed: exit=' + $export.ExitCode) }
    $summary = Get-ProcmonCsvPath $script:pythonServiceExe $script:sentinelPath @([string]$script:scmPid)
    $report.service.processFilterRoots = @($summary.rootPids)
    $wmiRecords = Receive-HarnessWmiEvents
    Write-DurableText $script:wmiEvidencePath ($wmiRecords | ConvertTo-Json -Depth 6)
    $report.service.wmiPids = @($wmiRecords | ForEach-Object { [string]$_.processId } | Sort-Object -Unique)
    $rootMatches = @($summary.rootPids | Where-Object { [int]$_ -eq $script:scmPid })
    if ($rootMatches.Count -ne 1 -or @($summary.rootPids).Count -ne 1) { throw ('Procmon roots did not equal the exact SCM PID; roots=' + (@($summary.rootPids) -join ',')) }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0 -or @($summary.processTreePids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0) {
      throw ('Unrelated same-image PID was incorrectly included by process attribution: ' + $script:unrelatedPid)
    }
    if (@($summary.processTreePids | Where-Object { [int]$_ -eq $script:childPid }).Count -ne 1) { throw 'Procmon PID tree did not include the harmless service child process.' }
    if (-not $summary.captureSentinelObserved) { throw 'Procmon filter did not observe the capture sentinel.' }
    if (@($wmiRecords | Where-Object { [int]$_.processId -eq $script:scmPid }).Count -eq 0 -or @($wmiRecords | Where-Object { [int]$_.processId -eq $script:childPid }).Count -eq 0) { throw 'WMI start events did not independently observe SCM and child PIDs.' }
    'SCM PID=' + $script:scmPid + '; WMI PIDs=' + ($report.service.wmiPids -join ',') + '; Procmon roots=' + (@($summary.rootPids) -join ',') + '; child=' + $script:childPid + '; unrelated same-image PID excluded=' + $script:unrelatedPid
  }
  Invoke-Test 'event-log-report-from-harmless-service' {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $found = $false
    do {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $script:sourceName; StartTime = [DateTime]::UtcNow.AddMinutes(-15) } -ErrorAction SilentlyContinue | Select-Object -First 100)
      if (@($events | Where-Object { $_.Message -and $_.Message.Contains($script:eventMarker) }).Count -gt 0) { $found = $true; break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $found) { throw 'Service-account pywin32 Event Log message was not observed from the registered Python Service source.' }
    $report.eventLog.eventObserved = $true
    'Application event from Python Service contains the unique synthetic harness marker'
  }
  Invoke-Test 'secret-scan-and-write-failure-contract' {
    $utf8Path = Join-Path $script:diagPath 'scan-utf8.txt'
    $utf16Path = Join-Path $script:diagPath 'scan-utf16.txt'
    $binaryPath = Join-Path $script:diagPath 'scan-binary.bin'
    $prefix = 'A' * 65530
    Write-DurableText $utf8Path ($prefix + $script:syntheticSecret + ' tail')
    [IO.File]::WriteAllText($utf16Path, ('wide:' + $script:syntheticSecret), [Text.Encoding]::Unicode)
    $binary = [byte[]]([Text.Encoding]::UTF8.GetBytes(('B' * 65520 + $script:syntheticSecret)) + [Text.Encoding]::Unicode.GetBytes($script:syntheticSecret))
    [IO.File]::WriteAllBytes($binaryPath, $binary)
    $report.evidence.scanTextUtf8Detected = Test-FileContainsSecret $utf8Path $script:syntheticSecret
    $report.evidence.scanTextUtf16Detected = Test-FileContainsSecret $utf16Path $script:syntheticSecret
    $report.evidence.scanBinaryDetected = Test-FileContainsSecret $binaryPath $script:syntheticSecret
    if (-not $report.evidence.scanTextUtf8Detected -or -not $report.evidence.scanTextUtf16Detected -or -not $report.evidence.scanBinaryDetected) {
      throw 'Streaming scan missed a synthetic secret in UTF-8, UTF-16 or binary evidence.'
    }
    Remove-Item -LiteralPath $utf8Path, $utf16Path, $binaryPath -Force
    try { Write-DiagnosticRecord (Join-Path $script:diagPath 'missing-parent\failure.json') '{}' } catch {
      if ([string]$_.Exception.Message -notmatch '^DIAGNOSTIC_WRITE_FAILED:') { throw 'Diagnostic write failure was not reported with the clear error prefix.' }
    }
    if (-not $script:writeFailureObserved) { throw 'Injected diagnostic write failure was not surfaced.' }
    $report.evidence.writeFailureWasClear = $true
    'UTF-8/UTF-16/binary secret scan detected across chunk boundary; injected file write failure returned DIAGNOSTIC_WRITE_FAILED'
  }
} catch {
  $script:failures.Add('harness-abort: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' '))
  Write-Error ('Harness stopped safely: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) -ErrorAction Continue
} finally {
  if ($script:unrelatedProcess) {
    try {
      if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
      if (-not $script:unrelatedProcess.HasExited) { throw 'Disposable same-image process did not exit after cleanup.' }
      $script:cleanup.unrelatedProcessRemoved = $true
    } catch { $script:failures.Add('cleanup-unrelated-process: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:procmonStarted -and $script:procmonExe) {
      $null = & $script:procmonExe '/Terminate' 2>&1
      $script:procmonStarted = $false
    }
  } catch { $script:failures.Add('cleanup-procmon: ' + $_.Exception.GetType().Name) }
  if ($script:serviceInstallAttempted) {
    try {
      $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue
      if ($running) {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        $owned = $false
        if ($script:serviceInstalledByTest -and (Test-Path -LiteralPath $serviceRegistryPath)) {
          $serviceKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          $currentInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
          $owned = ([string]$serviceKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) -and
            ([string]$currentInfo.PathName).IndexOf($script:pythonServiceExe, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
        if (-not $owned) {
          $script:cleanup.servicePreservedNotProvenOwned = $true
        } else {
          if ($running.Status -ne 'Stopped') { Stop-Service -Name $script:serviceName -Force -ErrorAction Stop }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $running -or $running.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) {
            $null = & $script:pythonExe $script:serviceScript remove 2>&1
            if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue)) { $null = & sc.exe delete $script:serviceName }
          }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $remaining = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $remaining) { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Disposable service remains after cleanup.' }
          $script:cleanup.serviceRemoved = $true
          $report.service.cleanupRemoved = $true
        }
      } else {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        if (Test-Path -LiteralPath $serviceRegistryPath) {
          $remainingKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          if ([string]$remainingKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) {
            throw 'Owned disposable service registry key remains after service removal.'
          }
          $script:cleanup.serviceRegistryKeyPreservedNotProvenOwned = $true
        }
        $script:cleanup.serviceRemoved = $true
        $report.service.cleanupRemoved = $true
      }
    } catch { $script:failures.Add('cleanup-service: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
  if ($script:probeUserCreatedByTest) {
    try {
      Remove-LocalUser -Name $script:probeUser -ErrorAction Stop
      if (Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue) { throw 'Temporary unauthorized-write account remains.' }
      $script:cleanup.probeUserRemoved = $true
      $script:probeUserPassword = $null
      $script:probeUserSecurePassword = $null
    } catch { $script:failures.Add('cleanup-probe-user: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:wmiSourceId) { Unregister-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue; Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue }
  } catch { $script:failures.Add('cleanup-wmi-subscription: ' + $_.Exception.GetType().Name) }
  foreach ($ownedSource in @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and -not $_.removed })) {
    try {
      $null = Remove-OwnedEventSource $ownedSource.path $ownedSource.messageFile $ownedSource.name $true
    } catch { $script:failures.Add('cleanup-owned-test-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
  }
  $script:cleanup.testEventSourcesCreated = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest }).Count
  $script:cleanup.testEventSourcesRemoved = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and $_.removed }).Count
  $script:cleanup.testEventSourceCleanupVerified = ($script:cleanup.testEventSourcesCreated -eq $script:cleanup.testEventSourcesRemoved)
  if (-not $script:cleanup.testEventSourceCleanupVerified) { $script:failures.Add('cleanup-test-event-sources: one or more harness-owned Event Log sources remain') }
  try {
    $removedSource = Remove-OwnedEventSource $script:sourcePath $script:pythonServiceExe $script:sourceName $script:sourceCreatedByTest
    $script:cleanup.pythonServiceSourceRemoved = [bool]$removedSource
    $script:cleanup.pythonServiceSourcePreservedWhenPreexisting = (-not $script:sourceCreatedByTest -and (Test-Path -LiteralPath $script:sourcePath))
    $report.eventLog.cleanupRemovedOwnedSource = [bool]$removedSource
    $sourceCleanupVerified = if ($script:sourceCreatedByTest) { [bool]$removedSource -and -not (Test-Path -LiteralPath $script:sourcePath) } else { (Test-Path -LiteralPath $script:sourcePath) }
    Add-TestResult 'python-service-source-cleanup' $sourceCleanupVerified $(if ($script:sourceCreatedByTest) { 'test-created source removed after service cleanup' } else { 'pre-existing matching source preserved' })
  } catch {
    $script:failures.Add('cleanup-python-event-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
    Add-TestResult 'python-service-source-cleanup' $false ('cleanup error: ' + $_.Exception.GetType().Name)
  }
  try {
    if ($script:procmonExe -and (Test-Path -LiteralPath $script:pmlPath) -and -not (Test-Path -LiteralPath $script:fullCsvPath)) {
      $export = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"')) -WindowStyle Hidden -Wait -PassThru
      if ($export.ExitCode -eq 0 -and (Test-Path -LiteralPath $script:fullCsvPath)) {
        $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
        $hints = if ($script:scmPid) { @([int]$script:scmPid) } else { @() }
        Write-DurableText $script:pidHintsPath (ConvertTo-Json -InputObject ([int[]]$hints) -Compress)
        $filterResult = @(& $script:pythonExe $filterScript $script:fullCsvPath $script:filteredCsvPath $script:pythonServiceExe $script:sentinelPath $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
        $script:cleanup.postFailureFilteredEvidenceCreated = ($LASTEXITCODE -eq 0 -and (Test-Path $script:filteredCsvPath))
      }
    }
  } catch { $script:failures.Add('cleanup-final-evidence: ' + $_.Exception.GetType().Name) }
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:fullCsvPath, $script:pidHintsPath, $script:probeExe -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path -LiteralPath $script:diagPath) {
      $pmlExists = Test-Path -LiteralPath $script:pmlPath -PathType Leaf
      if ($pmlExists) { $report.evidence.pmlSha256 = (Get-FileHash -LiteralPath $script:pmlPath -Algorithm SHA256).Hash }
      $textExtensions = @('.json', '.jsonl', '.csv', '.txt', '.log', '.xml', '.py', '.ps1', '.yaml', '.yml', '.md', '.ini', '.config', '.bat', '.cmd')
      foreach ($file in Get-ChildItem -LiteralPath $script:diagPath -File -Recurse -Force) {
        if (-not (Test-FileContainsSecret $file.FullName $script:syntheticSecret)) { continue }
        if ($file.Extension.ToLowerInvariant() -in $textExtensions) {
          $bytes = [IO.File]::ReadAllBytes($file.FullName)
          $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
          $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
          $useUtf16 = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) -or
            ($utf16.Contains($script:syntheticSecret) -and -not $utf8.Contains($script:syntheticSecret))
          $content = if ($useUtf16) { $utf16 } else { $utf8 }
          Write-DurableText $file.FullName ($content.Replace($script:syntheticSecret, '[REDACTED]'))
          $script:cleanup.syntheticSecretsRedacted++
          if (Test-FileContainsSecret $file.FullName $script:syntheticSecret) { throw ('Secret remained after text sanitization: ' + $file.Name) }
        } else {
          Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
          $script:cleanup.binaryWithSyntheticSecretRemoved = $true
        }
      }
      $machinePathAfter = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $script:cleanup.machinePathUnchanged = ($machinePathAfter -ceq $script:machinePathBefore)
      if (-not $script:cleanup.machinePathUnchanged) { $script:failures.Add('machine-path: machine-wide PATH changed during harness; investigate disposable runner') }
      $requiredEvidence = @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath)
      $evidenceSurvived = @($requiredEvidence | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -eq $requiredEvidence.Count
      $report.evidence.survivesCleanup = [bool]$evidenceSurvived
      $script:cleanup.runnerTempEvidenceDirectory = $script:diagPath
      $script:cleanup.includedEvidenceHashesMatch = [bool]$evidenceSurvived
      $script:cleanup.pmlSha256 = $report.evidence.pmlSha256
      if (-not $evidenceSurvived) { $script:failures.Add('evidence-survival: filtered evidence missing after normal cleanup') }
      $report.cleanup = $script:cleanup
      $report.tests = @($script:tests.ToArray())
      $report.failures = @($script:failures.ToArray())
      $report.evidence.pmlExcludedFromArtifact = $true
      Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)

      $manifestFiles = @()
      foreach ($file in @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath, $script:reportPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
          $item = Get-Item -LiteralPath $file
          $manifestFiles += [ordered]@{ path = $item.Name; bytes = [long]$item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
        }
      }
      $hashesMatch = ($manifestFiles.Count -eq 4)
      foreach ($entry in $manifestFiles) {
        $path = Join-Path $script:diagPath $entry.path
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $entry.sha256) { $hashesMatch = $false }
      }
      if (-not $hashesMatch) {
        $script:failures.Add('evidence-manifest: included file hashes did not match immediately before manifest write')
        $report.evidence.survivesCleanup = $false
        $report.cleanup.includedEvidenceHashesMatch = $false
        $report.failures = @($script:failures.ToArray())
        Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)
        $reportEntry = @($manifestFiles | Where-Object { $_.path -eq 'validation-report.json' } | Select-Object -First 1)
        if ($reportEntry.Count -gt 0) {
          $reportEntry[0].sha256 = (Get-FileHash -LiteralPath $script:reportPath -Algorithm SHA256).Hash
          $reportEntry[0].bytes = (Get-Item -LiteralPath $script:reportPath).Length
        }
      }
      $manifest = [ordered]@{
        createdAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        commitSha = $env:HARNESS_SOURCE_SHA
        runUrl = $report.runUrl
        runner = $report.runner
        python = $report.python
        files = $manifestFiles
        excludedPml = [ordered]@{ name = 'process-monitor-full.pml'; presentOnRunner = $pmlExists; sha256 = $report.evidence.pmlSha256; excludedFromArtifact = $true }
        evidenceSurvivedServiceAndIdentityCleanup = [bool]$evidenceSurvived
        cleanup = $script:cleanup
      }
      Write-DurableText $script:manifestPath ($manifest | ConvertTo-Json -Depth 12)
      $finalManifestHash = (Get-FileHash -LiteralPath $script:manifestPath -Algorithm SHA256).Hash
      Write-Host ('MANIFEST_SHA256=' + $finalManifestHash)
      Write-Host ('RUN_URL=' + $report.runUrl)
      Write-Host ('SOURCE_COMMIT_SHA=' + $env:HARNESS_SOURCE_SHA)
      foreach ($entry in $manifestFiles) { Write-Host ('EVIDENCE_SHA256 ' + $entry.path + '=' + $entry.sha256) }
      if (-not (Test-Path -LiteralPath $script:pmlPath)) { Write-Host 'PML_LOCAL_STATE=not-present-or-removed-after-secret-scan' }
    }
  } catch { $script:failures.Add('cleanup-evidence-manifest: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
}
$report.tests = @($script:tests.ToArray())
$report.failures = @($script:failures.ToArray())
$report.cleanup = $script:cleanup
if ($script:failures.Count -gt 0 -or @($script:tests | Where-Object { -not $_.passed }).Count -gt 0) {
  Write-Error ('Independent diagnostic harness validation FAILED: ' + (@($script:failures) -join '; ')) -ErrorAction Continue
  exit 1
}
Write-Host 'Independent diagnostic harness validation PASSED.'
exit 0
) { throw 'Exact source branch commit SHA is required.' }
    if (Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue) { throw 'Bridge service exists on runner; refusing to touch it.' }
    if (Test-Path -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\Install-BridgeService.ps1')) {
      if (Select-String -LiteralPath $PSCommandPath -Pattern 'Install-BridgeService\.ps1\s+-|Test-InstalledProvisioningService\.ps1\s*$' -Quiet) {
        throw 'Independent harness contains a forbidden actual bridge invocation.'
      }
    }
    'manual workflow_dispatch only; current branch; bridge service absent; no bridge installer/probe invocation'
  }
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $report.runner.os = [string]$osInfo.Caption
  $report.runner.osVersion = [string]$osInfo.Version
  Invoke-Test 'fresh-windows-server-2022-runner' {
    if ([string]$osInfo.Caption -notmatch 'Windows Server 2022') { throw ('Unexpected OS: ' + $osInfo.Caption) }
    if ($env:ImageOS -notmatch '(?i)windows2022|win22') { throw ('Unexpected hosted runner image: ' + $env:ImageOS) }
    $osInfo.Caption + '; build=' + $osInfo.BuildNumber + '; image=' + $env:ImageOS + '; imageVersion=' + $env:ImageVersion
  }
  $pyInfo = & $script:pythonExe -c 'import importlib.metadata,json,platform,sys; print(json.dumps({"version":platform.python_version(),"sys_version":sys.version,"pywin32":importlib.metadata.version("pywin32")}))'
  $pythonMetadata = $pyInfo | ConvertFrom-Json -ErrorAction Stop
  $report.python.version = [string]$pythonMetadata.sys_version
  $report.python.pywin32Version = [string]$pythonMetadata.pywin32
  $report.python.basePrefix = [string](& $script:pythonExe -c 'import sys; print(sys.base_prefix)')
  Invoke-Test 'pinned-python-and-pywin32' {
    if ($pythonMetadata.version -ne '3.11.9') { throw ('Expected Python 3.11.9, got ' + $pythonMetadata.version) }
    if ($pythonMetadata.pywin32 -ne '306') { throw ('Expected pywin32 306, got ' + $pythonMetadata.pywin32) }
    'Python ' + $pythonMetadata.sys_version + '; pywin32=' + $pythonMetadata.pywin32
  }
  $pythonServiceCandidate = & $script:pythonExe -c 'import pathlib,win32; root=pathlib.Path(win32.__file__).resolve().parent; matches=[p for p in root.rglob("*") if p.is_file() and p.name.lower()=="pythonservice.exe"]; print(matches[0] if matches else "")'
  $script:pythonServiceExe = ([string]$pythonServiceCandidate).Trim()
  $report.python.pythonServiceExe = $script:pythonServiceExe
  Invoke-Test 'pythonservice-exe-resource-discovery' {
    if (-not $script:pythonServiceExe -or -not (Test-Path -LiteralPath $script:pythonServiceExe -PathType Leaf)) { throw 'pywin32 wheel did not provide pythonservice.exe.' }
    'exact resource image=' + $script:pythonServiceExe
  }
  if (-not $script:pythonServiceExe) { throw 'Cannot proceed without the exact pywin32 pythonservice.exe resource.' }
  $script:eventMarker = 'VX-DIAG-HARNESS-' + [guid]::NewGuid().ToString('N')
  $eventPath = $script:sourcePath
  if (Test-Path -LiteralPath $eventPath) {
    $existing = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$existing.EventMessageFile -ine $script:pythonServiceExe -or [int]$existing.TypesSupported -ne 7) {
      throw 'Pre-existing Python Service Event Log source does not match exact test resource; refusing modification.'
    }
    $report.eventLog.preexistingSourcePreserved = $true
  } else {
    New-Item -Path $eventPath -ErrorAction Stop | Out-Null
    $script:sourceCreatedByTest = $true
    New-ItemProperty -Path $eventPath -Name EventMessageFile -Value $script:pythonServiceExe -PropertyType String -ErrorAction Stop | Out-Null
    New-ItemProperty -Path $eventPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  }
  $report.eventLog.messageFile = $script:pythonServiceExe
  $report.eventLog.createdByTest = $script:sourceCreatedByTest
  Invoke-Test 'event-log-source-registration' {
    $current = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$current.EventMessageFile -ine $script:pythonServiceExe -or [int]$current.TypesSupported -ne 7) { throw 'Python Service Event Log source values mismatch.' }
    'EventMessageFile=' + $current.EventMessageFile + '; TypesSupported=' + $current.TypesSupported + '; createdByTest=' + $script:sourceCreatedByTest
  }
  $uniqueSourceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $uniqueSourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $uniqueSourceName
  $uniqueSourceOwned = $false
  Invoke-Test 'event-log-owned-source-create-remove-and-preserve' {
    Set-EventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName
    $uniqueSourceOwned = $true
    $preexistingSentinelName = 'VxDiagPreserve' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sentinelRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $preexistingSentinelName
    Set-EventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName
    $sentinelOwned = $true
    $removed = Remove-OwnedEventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName $uniqueSourceOwned
    if (-not $removed -or (Test-Path -LiteralPath $uniqueSourcePath)) { throw 'Harness-owned source was not removed.' }
    $preserved = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $false
    if ($preserved -or -not (Test-Path -LiteralPath $sentinelRegistryPath)) { throw 'Cleanup removed a source not owned by that cleanup scope.' }
    $null = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $sentinelOwned
    'owned test source removed; source outside owner scope remained until its separate cleanup'
  }
  $script:eventSourceOwnedForCleanup = $script:sourceCreatedByTest
  New-Item -ItemType Directory -Path $script:diagPath -ErrorAction Stop | Out-Null
  $script:probeUserPassword = ([guid]::NewGuid().ToString('N') + '!aA9')
  $script:probeUserSecurePassword = ConvertTo-SecureString $script:probeUserPassword -AsPlainText -Force
  $existingProbeUser = Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue
  if ($existingProbeUser) { throw 'Random unauthorized-write test user already exists; refusing to modify it.' }
  $null = New-LocalUser -Name $script:probeUser -Password $script:probeUserSecurePassword -Description 'Disposable diagnostic harness ACL test identity' -AccountNeverExpires -PasswordNeverExpires -ErrorAction Stop
  $script:probeUserCreatedByTest = $true
  $probeSid = (Get-LocalUser -Name $script:probeUser).SID.Value
  $script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Random harmless service name already exists; refusing to modify it.' }
  Start-HarmlessServiceFixture
  $script:serviceInstallAttempted = $true
  $installOutput = @(& $script:pythonExe $script:serviceScript install 2>&1 | ForEach-Object { [string]$_ })
  $installExit = $LASTEXITCODE
  $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
  Invoke-Test 'harmless-service-register-and-account' {
    if ($installExit -ne 0 -or -not $serviceInfo) { throw ('pywin32 test service install failed; exit=' + $installExit + '; output=' + ($installOutput -join ' ')) }
    if ([string]$serviceInfo.PathName -notmatch [regex]::Escape($script:pythonServiceExe)) { throw 'New service image does not match the exact selected pywin32 service host.' }
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name VxDiagnosticHarnessOwner -Value $script:serviceOwnershipMarker -PropertyType String -ErrorAction Stop | Out-Null
    $script:serviceInstalledByTest = $true
    $virtualAccount = 'NT SERVICE\' + $script:serviceName
    $configOutput = @(& sc.exe config $script:serviceName 'obj=' $virtualAccount 'password=' '' 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) { throw ('Could not assign only the newly-created test service its own virtual identity: ' + ($configOutput -join ' ')) }
    $script:serviceSid = ([Security.Principal.NTAccount]::new($virtualAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @('PATH=' + $report.python.basePrefix) -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    $script:cleanup.serviceAccount = $virtualAccount
    $script:cleanup.serviceSid = $script:serviceSid
    $script:cleanup.serviceSpecificPath = $report.python.basePrefix
    $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
    if ([string]$serviceInfo.StartName -ine $virtualAccount) { throw 'SCM account does not match the dedicated test virtual identity.' }
    'service=' + $script:serviceName + '; account=' + $serviceInfo.StartName + '; SID=' + $script:serviceSid
  }
  if (-not $script:serviceSid) { throw 'Cannot continue ACL test without the disposable service SID.' }
  $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
  $report.diagnosticDirectory.allowedSids = $allowedSids
  Set-ExactDiagnosticAcl $script:diagPath $true $allowedSids
  $report.diagnosticDirectory.aclVerified = $true
  Invoke-Test 'diagnostic-directory-exact-acl' {
    Assert-ExactDiagnosticAcl $script:diagPath $allowedSids $true
    $rules = @( (Get-Acl -LiteralPath $script:diagPath).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) )
    $required = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
    $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (($actual -join ',') -cne ($required -join ',')) { throw 'Directory permissions differ from the exact SYSTEM, Administrators and test service SID allowlist.' }
    'exact protected DACL verified; no broad Users/Everyone ACEs'
  }
  Invoke-Test 'procmon-same-image-unrelated-pid-exclusion-fixture' { Test-ProcmonSameImagePidExclusion }
  $servicePathName = [string]$serviceInfo.PathName
  if ($servicePathName -match '^\s*"([^"]+)"') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  elseif ($servicePathName -match '^\s*(\S+\.exe)(?:\s|$)') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  else { throw 'SCM test service ImagePath is ambiguous.' }
  if ($serviceImage -ine $script:pythonServiceExe) { throw ('SCM did not register the exact selected pythonservice.exe: ' + $serviceImage) }
  $report.service.image = $serviceImage
  Invoke-Test 'service-file-write-through-restricted-acl' {
    $startTime = [DateTimeOffset]::UtcNow.ToString('o')
    $script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:wmiSourceId -ErrorAction Stop | Out-Null
    $procmonZip = Join-Path $script:diagPath 'ProcessMonitor.zip'
    $procmonTool = Join-Path $script:diagPath 'procmon-tool'
    Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/ProcessMonitor.zip' -OutFile $procmonZip -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $procmonZip -DestinationPath $procmonTool -Force
    $script:procmonExe = Join-Path $procmonTool 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:procmonExe -PathType Leaf)) { throw 'Sysinternals archive did not contain Procmon64.exe.' }
    $signature = Get-AuthenticodeSignature -FilePath $script:procmonExe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') { throw 'Procmon Authenticode signature was not verified.' }
    if (Get-Process -Name Procmon64 -ErrorAction SilentlyContinue) { throw 'An unexpected pre-existing Procmon64 process is present; refusing to terminate it.' }
    $script:procmonStarted = $true
    $procmonProcess = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', ('"' + $script:pmlPath + '"')) -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $readyDeadline -and (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0)) {
      if ($procmonProcess.HasExited) { throw ('Procmon exited before creating its backing trace; exit=' + $procmonProcess.ExitCode) }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0) { throw 'Procmon backing file did not become ready.' }
    Write-DurableText $script:sentinelPath 'capture-active-sentinel'
    Remove-Item -LiteralPath $script:sentinelPath -Force
    Start-Service -Name $script:serviceName -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $currentService = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
      if ($currentService -and $currentService.State -eq 'Running' -and [int]$currentService.ProcessId -gt 0) { break }
      Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $currentService -or $currentService.State -ne 'Running' -or [int]$currentService.ProcessId -le 0) { throw 'Harmless test service did not reach Running with an SCM PID.' }
    $script:scmPid = [int]$currentService.ProcessId
    $report.service.processId = $script:scmPid
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $serviceReadyPath = Join-Path $script:diagPath 'service-started.json'
    $childReadyPath = Join-Path $script:diagPath 'child-started.json'
    while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath))) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath)) { throw 'Test service did not write readiness evidence or spawn its harmless child.' }
    $servicePayload = Get-Content -LiteralPath $serviceReadyPath -Raw | ConvertFrom-Json
    $childPayload = Get-Content -LiteralPath $childReadyPath -Raw | ConvertFrom-Json
    $script:childPid = [int]$childPayload.pid
    $report.service.childProcessId = $script:childPid
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
    $ownerSidResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
    $actualOwner = if ($ownerResult.Domain) { $ownerResult.Domain + '\' + $ownerResult.User } else { [string]$ownerResult.User }
    if ([int]$ownerSidResult.ReturnValue -ne 0 -or [string]$ownerSidResult.Sid -cne $script:serviceSid -or $actualOwner -ine ('NT SERVICE\' + $script:serviceName)) {
      throw ('Live harmless service process account/SID mismatch: account=' + $actualOwner + '; SID=' + [string]$ownerSidResult.Sid)
    }
    $report.service.actualTokenAccount = $actualOwner
    $report.diagnosticDirectory.serviceWriteVerified = $true
    Assert-ExactDiagnosticAcl $serviceReadyPath $allowedSids $false
    'service identity wrote readiness file; SCM PID=' + $script:scmPid + '; child PID=' + $script:childPid + '; actual token SID=' + $script:serviceSid
  }
  if ($script:procmonStarted) {
    $script:unrelatedProcess = Start-Process -FilePath $script:pythonServiceExe -PassThru -WindowStyle Hidden
    $script:unrelatedPid = [int]$script:unrelatedProcess.Id
    $report.service.unrelatedPid = $script:unrelatedPid
    $null = $script:unrelatedProcess.WaitForExit(10000)
    if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
  }
  Invoke-Test 'unauthorized-identity-write-denied' {
    $script:probeExe = Join-Path $env:RUNNER_TEMP ('unauthorized-write-probe-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $probeCode = @'
param([string]$Target)
try { [IO.File]::WriteAllText($Target, 'UNAUTHORIZED_WRITE'); exit 21 }
catch [System.UnauthorizedAccessException] { exit 0 }
catch [System.Security.SecurityException] { exit 0 }
catch { exit 22 }
'@
    Write-DurableText $script:probeExe $probeCode
    $target = Join-Path $script:diagPath 'unauthorized-write.txt'
    $cred = [pscredential]::new($script:probeUser, $script:probeUserSecurePassword)
    $child = Start-Process -FilePath (Get-Command pwsh.exe -ErrorAction Stop).Source -Credential $cred -LoadUserProfile -ArgumentList @('-NoProfile', '-File', ('"' + $script:probeExe + '"'), ('"' + $target + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($child.ExitCode -ne 0 -or (Test-Path -LiteralPath $target)) { throw ('Unauthorized user write was not denied; child exit=' + $child.ExitCode) }
    $report.diagnosticDirectory.unauthorizedWriteDenied = $true
    'local non-admin identity received access denied; no target file created'
  }
  Invoke-Test 'wmi-scm-procmon-pid-attribution' {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    if ([int]$process.ProcessId -ne $script:scmPid) { throw 'SCM PID did not resolve to a live process.' }
    $unrelatedInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:unrelatedPid) -ErrorAction SilentlyContinue
    if ($unrelatedInfo -and [string]$unrelatedInfo.ExecutablePath -ine $script:pythonServiceExe) { throw 'Unrelated PID did not use the same pythonservice.exe image.' }
    $stopOutput = @(& $script:procmonExe '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
    $script:procmonStarted = $false
    if ($LASTEXITCODE -ne 0) { throw ('Procmon stop returned ' + $LASTEXITCODE) }
    $exportArgs = @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"'))
    $export = Start-Process -FilePath $script:procmonExe -ArgumentList $exportArgs -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $script:fullCsvPath)) { throw ('Procmon CSV export failed: exit=' + $export.ExitCode) }
    $summary = Get-ProcmonCsvPath $script:pythonServiceExe $script:sentinelPath @([string]$script:scmPid)
    $report.service.processFilterRoots = @($summary.rootPids)
    $wmiRecords = Receive-HarnessWmiEvents
    Write-DurableText $script:wmiEvidencePath ($wmiRecords | ConvertTo-Json -Depth 6)
    $report.service.wmiPids = @($wmiRecords | ForEach-Object { [string]$_.processId } | Sort-Object -Unique)
    $rootMatches = @($summary.rootPids | Where-Object { [int]$_ -eq $script:scmPid })
    if ($rootMatches.Count -ne 1 -or @($summary.rootPids).Count -ne 1) { throw ('Procmon roots did not equal the exact SCM PID; roots=' + (@($summary.rootPids) -join ',')) }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0 -or @($summary.processTreePids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0) {
      throw ('Unrelated same-image PID was incorrectly included by process attribution: ' + $script:unrelatedPid)
    }
    if (@($summary.processTreePids | Where-Object { [int]$_ -eq $script:childPid }).Count -ne 1) { throw 'Procmon PID tree did not include the harmless service child process.' }
    if (-not $summary.captureSentinelObserved) { throw 'Procmon filter did not observe the capture sentinel.' }
    if (@($wmiRecords | Where-Object { [int]$_.processId -eq $script:scmPid }).Count -eq 0 -or @($wmiRecords | Where-Object { [int]$_.processId -eq $script:childPid }).Count -eq 0) { throw 'WMI start events did not independently observe SCM and child PIDs.' }
    'SCM PID=' + $script:scmPid + '; WMI PIDs=' + ($report.service.wmiPids -join ',') + '; Procmon roots=' + (@($summary.rootPids) -join ',') + '; child=' + $script:childPid + '; unrelated same-image PID excluded=' + $script:unrelatedPid
  }
  Invoke-Test 'event-log-report-from-harmless-service' {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $found = $false
    do {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $script:sourceName; StartTime = [DateTime]::UtcNow.AddMinutes(-15) } -ErrorAction SilentlyContinue | Select-Object -First 100)
      if (@($events | Where-Object { $_.Message -and $_.Message.Contains($script:eventMarker) }).Count -gt 0) { $found = $true; break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $found) { throw 'Service-account pywin32 Event Log message was not observed from the registered Python Service source.' }
    $report.eventLog.eventObserved = $true
    'Application event from Python Service contains the unique synthetic harness marker'
  }
  Invoke-Test 'secret-scan-and-write-failure-contract' {
    $utf8Path = Join-Path $script:diagPath 'scan-utf8.txt'
    $utf16Path = Join-Path $script:diagPath 'scan-utf16.txt'
    $binaryPath = Join-Path $script:diagPath 'scan-binary.bin'
    $prefix = 'A' * 65530
    Write-DurableText $utf8Path ($prefix + $script:syntheticSecret + ' tail')
    [IO.File]::WriteAllText($utf16Path, ('wide:' + $script:syntheticSecret), [Text.Encoding]::Unicode)
    $binary = [byte[]]([Text.Encoding]::UTF8.GetBytes(('B' * 65520 + $script:syntheticSecret)) + [Text.Encoding]::Unicode.GetBytes($script:syntheticSecret))
    [IO.File]::WriteAllBytes($binaryPath, $binary)
    $report.evidence.scanTextUtf8Detected = Test-FileContainsSecret $utf8Path $script:syntheticSecret
    $report.evidence.scanTextUtf16Detected = Test-FileContainsSecret $utf16Path $script:syntheticSecret
    $report.evidence.scanBinaryDetected = Test-FileContainsSecret $binaryPath $script:syntheticSecret
    if (-not $report.evidence.scanTextUtf8Detected -or -not $report.evidence.scanTextUtf16Detected -or -not $report.evidence.scanBinaryDetected) {
      throw 'Streaming scan missed a synthetic secret in UTF-8, UTF-16 or binary evidence.'
    }
    Remove-Item -LiteralPath $utf8Path, $utf16Path, $binaryPath -Force
    try { Write-DiagnosticRecord (Join-Path $script:diagPath 'missing-parent\failure.json') '{}' } catch {
      if ([string]$_.Exception.Message -notmatch '^DIAGNOSTIC_WRITE_FAILED:') { throw 'Diagnostic write failure was not reported with the clear error prefix.' }
    }
    if (-not $script:writeFailureObserved) { throw 'Injected diagnostic write failure was not surfaced.' }
    $report.evidence.writeFailureWasClear = $true
    'UTF-8/UTF-16/binary secret scan detected across chunk boundary; injected file write failure returned DIAGNOSTIC_WRITE_FAILED'
  }
} catch {
  $script:failures.Add('harness-abort: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' '))
  Write-Error ('Harness stopped safely: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) -ErrorAction Continue
} finally {
  if ($script:unrelatedProcess) {
    try {
      if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
      if (-not $script:unrelatedProcess.HasExited) { throw 'Disposable same-image process did not exit after cleanup.' }
      $script:cleanup.unrelatedProcessRemoved = $true
    } catch { $script:failures.Add('cleanup-unrelated-process: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:procmonStarted -and $script:procmonExe) {
      $null = & $script:procmonExe '/Terminate' 2>&1
      $script:procmonStarted = $false
    }
  } catch { $script:failures.Add('cleanup-procmon: ' + $_.Exception.GetType().Name) }
  if ($script:serviceInstallAttempted) {
    try {
      $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue
      if ($running) {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        $owned = $false
        if ($script:serviceInstalledByTest -and (Test-Path -LiteralPath $serviceRegistryPath)) {
          $serviceKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          $currentInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
          $owned = ([string]$serviceKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) -and
            ([string]$currentInfo.PathName).IndexOf($script:pythonServiceExe, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
        if (-not $owned) {
          $script:cleanup.servicePreservedNotProvenOwned = $true
        } else {
          if ($running.Status -ne 'Stopped') { Stop-Service -Name $script:serviceName -Force -ErrorAction Stop }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $running -or $running.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) {
            $null = & $script:pythonExe $script:serviceScript remove 2>&1
            if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue)) { $null = & sc.exe delete $script:serviceName }
          }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $remaining = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $remaining) { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Disposable service remains after cleanup.' }
          $script:cleanup.serviceRemoved = $true
          $report.service.cleanupRemoved = $true
        }
      } else {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        if (Test-Path -LiteralPath $serviceRegistryPath) {
          $remainingKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          if ([string]$remainingKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) {
            throw 'Owned disposable service registry key remains after service removal.'
          }
          $script:cleanup.serviceRegistryKeyPreservedNotProvenOwned = $true
        }
        $script:cleanup.serviceRemoved = $true
        $report.service.cleanupRemoved = $true
      }
    } catch { $script:failures.Add('cleanup-service: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
  if ($script:probeUserCreatedByTest) {
    try {
      Remove-LocalUser -Name $script:probeUser -ErrorAction Stop
      if (Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue) { throw 'Temporary unauthorized-write account remains.' }
      $script:cleanup.probeUserRemoved = $true
      $script:probeUserPassword = $null
      $script:probeUserSecurePassword = $null
    } catch { $script:failures.Add('cleanup-probe-user: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:wmiSourceId) { Unregister-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue; Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue }
  } catch { $script:failures.Add('cleanup-wmi-subscription: ' + $_.Exception.GetType().Name) }
  foreach ($ownedSource in @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and -not $_.removed })) {
    try {
      $null = Remove-OwnedEventSource $ownedSource.path $ownedSource.messageFile $ownedSource.name $true
    } catch { $script:failures.Add('cleanup-owned-test-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
  }
  $script:cleanup.testEventSourcesCreated = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest }).Count
  $script:cleanup.testEventSourcesRemoved = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and $_.removed }).Count
  $script:cleanup.testEventSourceCleanupVerified = ($script:cleanup.testEventSourcesCreated -eq $script:cleanup.testEventSourcesRemoved)
  if (-not $script:cleanup.testEventSourceCleanupVerified) { $script:failures.Add('cleanup-test-event-sources: one or more harness-owned Event Log sources remain') }
  try {
    $removedSource = Remove-OwnedEventSource $script:sourcePath $script:pythonServiceExe $script:sourceName $script:sourceCreatedByTest
    $script:cleanup.pythonServiceSourceRemoved = [bool]$removedSource
    $script:cleanup.pythonServiceSourcePreservedWhenPreexisting = (-not $script:sourceCreatedByTest -and (Test-Path -LiteralPath $script:sourcePath))
    $report.eventLog.cleanupRemovedOwnedSource = [bool]$removedSource
    $sourceCleanupVerified = if ($script:sourceCreatedByTest) { [bool]$removedSource -and -not (Test-Path -LiteralPath $script:sourcePath) } else { (Test-Path -LiteralPath $script:sourcePath) }
    Add-TestResult 'python-service-source-cleanup' $sourceCleanupVerified $(if ($script:sourceCreatedByTest) { 'test-created source removed after service cleanup' } else { 'pre-existing matching source preserved' })
  } catch {
    $script:failures.Add('cleanup-python-event-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
    Add-TestResult 'python-service-source-cleanup' $false ('cleanup error: ' + $_.Exception.GetType().Name)
  }
  try {
    if ($script:procmonExe -and (Test-Path -LiteralPath $script:pmlPath) -and -not (Test-Path -LiteralPath $script:fullCsvPath)) {
      $export = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"')) -WindowStyle Hidden -Wait -PassThru
      if ($export.ExitCode -eq 0 -and (Test-Path -LiteralPath $script:fullCsvPath)) {
        $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
        $hints = if ($script:scmPid) { @([int]$script:scmPid) } else { @() }
        Write-DurableText $script:pidHintsPath (ConvertTo-Json -InputObject ([int[]]$hints) -Compress)
        $filterResult = @(& $script:pythonExe $filterScript $script:fullCsvPath $script:filteredCsvPath $script:pythonServiceExe $script:sentinelPath $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
        $script:cleanup.postFailureFilteredEvidenceCreated = ($LASTEXITCODE -eq 0 -and (Test-Path $script:filteredCsvPath))
      }
    }
  } catch { $script:failures.Add('cleanup-final-evidence: ' + $_.Exception.GetType().Name) }
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:fullCsvPath, $script:pidHintsPath, $script:probeExe -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path -LiteralPath $script:diagPath) {
      $pmlExists = Test-Path -LiteralPath $script:pmlPath -PathType Leaf
      if ($pmlExists) { $report.evidence.pmlSha256 = (Get-FileHash -LiteralPath $script:pmlPath -Algorithm SHA256).Hash }
      $textExtensions = @('.json', '.jsonl', '.csv', '.txt', '.log', '.xml', '.py', '.ps1', '.yaml', '.yml', '.md', '.ini', '.config', '.bat', '.cmd')
      foreach ($file in Get-ChildItem -LiteralPath $script:diagPath -File -Recurse -Force) {
        if (-not (Test-FileContainsSecret $file.FullName $script:syntheticSecret)) { continue }
        if ($file.Extension.ToLowerInvariant() -in $textExtensions) {
          $bytes = [IO.File]::ReadAllBytes($file.FullName)
          $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
          $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
          $useUtf16 = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) -or
            ($utf16.Contains($script:syntheticSecret) -and -not $utf8.Contains($script:syntheticSecret))
          $content = if ($useUtf16) { $utf16 } else { $utf8 }
          Write-DurableText $file.FullName ($content.Replace($script:syntheticSecret, '[REDACTED]'))
          $script:cleanup.syntheticSecretsRedacted++
          if (Test-FileContainsSecret $file.FullName $script:syntheticSecret) { throw ('Secret remained after text sanitization: ' + $file.Name) }
        } else {
          Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
          $script:cleanup.binaryWithSyntheticSecretRemoved = $true
        }
      }
      $machinePathAfter = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $script:cleanup.machinePathUnchanged = ($machinePathAfter -ceq $script:machinePathBefore)
      if (-not $script:cleanup.machinePathUnchanged) { $script:failures.Add('machine-path: machine-wide PATH changed during harness; investigate disposable runner') }
      $requiredEvidence = @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath)
      $evidenceSurvived = @($requiredEvidence | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -eq $requiredEvidence.Count
      $report.evidence.survivesCleanup = [bool]$evidenceSurvived
      $script:cleanup.runnerTempEvidenceDirectory = $script:diagPath
      $script:cleanup.includedEvidenceHashesMatch = [bool]$evidenceSurvived
      $script:cleanup.pmlSha256 = $report.evidence.pmlSha256
      if (-not $evidenceSurvived) { $script:failures.Add('evidence-survival: filtered evidence missing after normal cleanup') }
      $report.cleanup = $script:cleanup
      $report.tests = @($script:tests.ToArray())
      $report.failures = @($script:failures.ToArray())
      $report.evidence.pmlExcludedFromArtifact = $true
      Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)

      $manifestFiles = @()
      foreach ($file in @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath, $script:reportPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
          $item = Get-Item -LiteralPath $file
          $manifestFiles += [ordered]@{ path = $item.Name; bytes = [long]$item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
        }
      }
      $hashesMatch = ($manifestFiles.Count -eq 4)
      foreach ($entry in $manifestFiles) {
        $path = Join-Path $script:diagPath $entry.path
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $entry.sha256) { $hashesMatch = $false }
      }
      if (-not $hashesMatch) {
        $script:failures.Add('evidence-manifest: included file hashes did not match immediately before manifest write')
        $report.evidence.survivesCleanup = $false
        $report.cleanup.includedEvidenceHashesMatch = $false
        $report.failures = @($script:failures.ToArray())
        Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)
        $reportEntry = @($manifestFiles | Where-Object { $_.path -eq 'validation-report.json' } | Select-Object -First 1)
        if ($reportEntry.Count -gt 0) {
          $reportEntry[0].sha256 = (Get-FileHash -LiteralPath $script:reportPath -Algorithm SHA256).Hash
          $reportEntry[0].bytes = (Get-Item -LiteralPath $script:reportPath).Length
        }
      }
      $manifest = [ordered]@{
        createdAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        commitSha = $env:HARNESS_SOURCE_SHA
        runUrl = $report.runUrl
        runner = $report.runner
        python = $report.python
        files = $manifestFiles
        excludedPml = [ordered]@{ name = 'process-monitor-full.pml'; presentOnRunner = $pmlExists; sha256 = $report.evidence.pmlSha256; excludedFromArtifact = $true }
        evidenceSurvivedServiceAndIdentityCleanup = [bool]$evidenceSurvived
        cleanup = $script:cleanup
      }
      Write-DurableText $script:manifestPath ($manifest | ConvertTo-Json -Depth 12)
      $finalManifestHash = (Get-FileHash -LiteralPath $script:manifestPath -Algorithm SHA256).Hash
      Write-Host ('MANIFEST_SHA256=' + $finalManifestHash)
      Write-Host ('RUN_URL=' + $report.runUrl)
      Write-Host ('COMMIT_SHA=' + $env:HARNESS_SOURCE_SHA)
      foreach ($entry in $manifestFiles) { Write-Host ('EVIDENCE_SHA256 ' + $entry.path + '=' + $entry.sha256) }
      if (-not (Test-Path -LiteralPath $script:pmlPath)) { Write-Host 'PML_LOCAL_STATE=not-present-or-removed-after-secret-scan' }
    }
  } catch { $script:failures.Add('cleanup-evidence-manifest: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
}
$report.tests = @($script:tests.ToArray())
$report.failures = @($script:failures.ToArray())
$report.cleanup = $script:cleanup
if ($script:failures.Count -gt 0 -or @($script:tests | Where-Object { -not $_.passed }).Count -gt 0) {
  Write-Error ('Independent diagnostic harness validation FAILED: ' + (@($script:failures) -join '; ')) -ErrorAction Continue
  exit 1
}
Write-Host 'Independent diagnostic harness validation PASSED.'
exit 0
) { throw 'Harness source commit SHA is missing or invalid.' }
    if (Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue) { throw 'Bridge service exists on runner; refusing to touch it.' }
    if (Test-Path -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\Install-BridgeService.ps1')) {
      if (Select-String -LiteralPath $PSCommandPath -Pattern 'Install-BridgeService\.ps1\s+-|Test-InstalledProvisioningService\.ps1\s*$' -Quiet) {
        throw 'Independent harness contains a forbidden actual bridge invocation.'
      }
    }
    'manual workflow_dispatch only; current branch; bridge service absent; no bridge installer/probe invocation'
  }
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $report.runner.os = [string]$osInfo.Caption
  $report.runner.osVersion = [string]$osInfo.Version
  Invoke-Test 'fresh-windows-server-2022-runner' {
    if ([string]$osInfo.Caption -notmatch 'Windows Server 2022') { throw ('Unexpected OS: ' + $osInfo.Caption) }
    if ($env:ImageOS -notmatch '(?i)windows2022|win22') { throw ('Unexpected hosted runner image: ' + $env:ImageOS) }
    $osInfo.Caption + '; build=' + $osInfo.BuildNumber + '; image=' + $env:ImageOS + '; imageVersion=' + $env:ImageVersion
  }
  $pyInfo = & $script:pythonExe -c 'import importlib.metadata,json,platform,sys; print(json.dumps({"version":platform.python_version(),"sys_version":sys.version,"pywin32":importlib.metadata.version("pywin32")}))'
  $pythonMetadata = $pyInfo | ConvertFrom-Json -ErrorAction Stop
  $report.python.version = [string]$pythonMetadata.sys_version
  $report.python.pywin32Version = [string]$pythonMetadata.pywin32
  $report.python.basePrefix = [string](& $script:pythonExe -c 'import sys; print(sys.base_prefix)')
  Invoke-Test 'pinned-python-and-pywin32' {
    if ($pythonMetadata.version -ne '3.11.9') { throw ('Expected Python 3.11.9, got ' + $pythonMetadata.version) }
    if ($pythonMetadata.pywin32 -ne '306') { throw ('Expected pywin32 306, got ' + $pythonMetadata.pywin32) }
    'Python ' + $pythonMetadata.sys_version + '; pywin32=' + $pythonMetadata.pywin32
  }
  $pythonServiceCandidate = & $script:pythonExe -c 'import pathlib,win32; root=pathlib.Path(win32.__file__).resolve().parent; matches=[p for p in root.rglob("*") if p.is_file() and p.name.lower()=="pythonservice.exe"]; print(matches[0] if matches else "")'
  $script:pythonServiceExe = ([string]$pythonServiceCandidate).Trim()
  $report.python.pythonServiceExe = $script:pythonServiceExe
  Invoke-Test 'pythonservice-exe-resource-discovery' {
    if (-not $script:pythonServiceExe -or -not (Test-Path -LiteralPath $script:pythonServiceExe -PathType Leaf)) { throw 'pywin32 wheel did not provide pythonservice.exe.' }
    'exact resource image=' + $script:pythonServiceExe
  }
  if (-not $script:pythonServiceExe) { throw 'Cannot proceed without the exact pywin32 pythonservice.exe resource.' }
  $script:eventMarker = 'VX-DIAG-HARNESS-' + [guid]::NewGuid().ToString('N')
  $eventPath = $script:sourcePath
  if (Test-Path -LiteralPath $eventPath) {
    $existing = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$existing.EventMessageFile -ine $script:pythonServiceExe -or [int]$existing.TypesSupported -ne 7) {
      throw 'Pre-existing Python Service Event Log source does not match exact test resource; refusing modification.'
    }
    $report.eventLog.preexistingSourcePreserved = $true
  } else {
    New-Item -Path $eventPath -ErrorAction Stop | Out-Null
    $script:sourceCreatedByTest = $true
    New-ItemProperty -Path $eventPath -Name EventMessageFile -Value $script:pythonServiceExe -PropertyType String -ErrorAction Stop | Out-Null
    New-ItemProperty -Path $eventPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  }
  $report.eventLog.messageFile = $script:pythonServiceExe
  $report.eventLog.createdByTest = $script:sourceCreatedByTest
  Invoke-Test 'event-log-source-registration' {
    $current = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$current.EventMessageFile -ine $script:pythonServiceExe -or [int]$current.TypesSupported -ne 7) { throw 'Python Service Event Log source values mismatch.' }
    'EventMessageFile=' + $current.EventMessageFile + '; TypesSupported=' + $current.TypesSupported + '; createdByTest=' + $script:sourceCreatedByTest
  }
  $uniqueSourceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $uniqueSourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $uniqueSourceName
  $uniqueSourceOwned = $false
  Invoke-Test 'event-log-owned-source-create-remove-and-preserve' {
    Set-EventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName
    $uniqueSourceOwned = $true
    $preexistingSentinelName = 'VxDiagPreserve' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sentinelRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $preexistingSentinelName
    Set-EventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName
    $sentinelOwned = $true
    $removed = Remove-OwnedEventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName $uniqueSourceOwned
    if (-not $removed -or (Test-Path -LiteralPath $uniqueSourcePath)) { throw 'Harness-owned source was not removed.' }
    $preserved = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $false
    if ($preserved -or -not (Test-Path -LiteralPath $sentinelRegistryPath)) { throw 'Cleanup removed a source not owned by that cleanup scope.' }
    $null = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $sentinelOwned
    'owned test source removed; source outside owner scope remained until its separate cleanup'
  }
  $script:eventSourceOwnedForCleanup = $script:sourceCreatedByTest
  New-Item -ItemType Directory -Path $script:diagPath -ErrorAction Stop | Out-Null
  $script:probeUserPassword = ([guid]::NewGuid().ToString('N') + '!aA9')
  $script:probeUserSecurePassword = ConvertTo-SecureString $script:probeUserPassword -AsPlainText -Force
  $existingProbeUser = Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue
  if ($existingProbeUser) { throw 'Random unauthorized-write test user already exists; refusing to modify it.' }
  $null = New-LocalUser -Name $script:probeUser -Password $script:probeUserSecurePassword -Description 'Disposable diagnostic harness ACL test identity' -AccountNeverExpires -PasswordNeverExpires -ErrorAction Stop
  $script:probeUserCreatedByTest = $true
  $probeSid = (Get-LocalUser -Name $script:probeUser).SID.Value
  $script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Random harmless service name already exists; refusing to modify it.' }
  Start-HarmlessServiceFixture
  $script:serviceInstallAttempted = $true
  $installOutput = @(& $script:pythonExe $script:serviceScript install 2>&1 | ForEach-Object { [string]$_ })
  $installExit = $LASTEXITCODE
  $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
  Invoke-Test 'harmless-service-register-and-account' {
    if ($installExit -ne 0 -or -not $serviceInfo) { throw ('pywin32 test service install failed; exit=' + $installExit + '; output=' + ($installOutput -join ' ')) }
    if ([string]$serviceInfo.PathName -notmatch [regex]::Escape($script:pythonServiceExe)) { throw 'New service image does not match the exact selected pywin32 service host.' }
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name VxDiagnosticHarnessOwner -Value $script:serviceOwnershipMarker -PropertyType String -ErrorAction Stop | Out-Null
    $script:serviceInstalledByTest = $true
    $virtualAccount = 'NT SERVICE\' + $script:serviceName
    $configOutput = @(& sc.exe config $script:serviceName 'obj=' $virtualAccount 'password=' '' 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) { throw ('Could not assign only the newly-created test service its own virtual identity: ' + ($configOutput -join ' ')) }
    $script:serviceSid = ([Security.Principal.NTAccount]::new($virtualAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @('PATH=' + $report.python.basePrefix) -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    $script:cleanup.serviceAccount = $virtualAccount
    $script:cleanup.serviceSid = $script:serviceSid
    $script:cleanup.serviceSpecificPath = $report.python.basePrefix
    $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
    if ([string]$serviceInfo.StartName -ine $virtualAccount) { throw 'SCM account does not match the dedicated test virtual identity.' }
    'service=' + $script:serviceName + '; account=' + $serviceInfo.StartName + '; SID=' + $script:serviceSid
  }
  if (-not $script:serviceSid) { throw 'Cannot continue ACL test without the disposable service SID.' }
  $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
  $report.diagnosticDirectory.allowedSids = $allowedSids
  Set-ExactDiagnosticAcl $script:diagPath $true $allowedSids
  $report.diagnosticDirectory.aclVerified = $true
  Invoke-Test 'diagnostic-directory-exact-acl' {
    Assert-ExactDiagnosticAcl $script:diagPath $allowedSids $true
    $rules = @( (Get-Acl -LiteralPath $script:diagPath).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) )
    $required = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
    $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (($actual -join ',') -cne ($required -join ',')) { throw 'Directory permissions differ from the exact SYSTEM, Administrators and test service SID allowlist.' }
    'exact protected DACL verified; no broad Users/Everyone ACEs'
  }
  Invoke-Test 'procmon-same-image-unrelated-pid-exclusion-fixture' { Test-ProcmonSameImagePidExclusion }
  $servicePathName = [string]$serviceInfo.PathName
  if ($servicePathName -match '^\s*"([^"]+)"') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  elseif ($servicePathName -match '^\s*(\S+\.exe)(?:\s|$)') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  else { throw 'SCM test service ImagePath is ambiguous.' }
  if ($serviceImage -ine $script:pythonServiceExe) { throw ('SCM did not register the exact selected pythonservice.exe: ' + $serviceImage) }
  $report.service.image = $serviceImage
  Invoke-Test 'service-file-write-through-restricted-acl' {
    $startTime = [DateTimeOffset]::UtcNow.ToString('o')
    $script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:wmiSourceId -ErrorAction Stop | Out-Null
    $procmonZip = Join-Path $script:diagPath 'ProcessMonitor.zip'
    $procmonTool = Join-Path $script:diagPath 'procmon-tool'
    Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/ProcessMonitor.zip' -OutFile $procmonZip -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $procmonZip -DestinationPath $procmonTool -Force
    $script:procmonExe = Join-Path $procmonTool 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:procmonExe -PathType Leaf)) { throw 'Sysinternals archive did not contain Procmon64.exe.' }
    $signature = Get-AuthenticodeSignature -FilePath $script:procmonExe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') { throw 'Procmon Authenticode signature was not verified.' }
    if (Get-Process -Name Procmon64 -ErrorAction SilentlyContinue) { throw 'An unexpected pre-existing Procmon64 process is present; refusing to terminate it.' }
    $script:procmonStarted = $true
    $procmonProcess = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', ('"' + $script:pmlPath + '"')) -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $readyDeadline -and (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0)) {
      if ($procmonProcess.HasExited) { throw ('Procmon exited before creating its backing trace; exit=' + $procmonProcess.ExitCode) }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0) { throw 'Procmon backing file did not become ready.' }
    Write-DurableText $script:sentinelPath 'capture-active-sentinel'
    Remove-Item -LiteralPath $script:sentinelPath -Force
    Start-Service -Name $script:serviceName -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $currentService = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
      if ($currentService -and $currentService.State -eq 'Running' -and [int]$currentService.ProcessId -gt 0) { break }
      Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $currentService -or $currentService.State -ne 'Running' -or [int]$currentService.ProcessId -le 0) { throw 'Harmless test service did not reach Running with an SCM PID.' }
    $script:scmPid = [int]$currentService.ProcessId
    $report.service.processId = $script:scmPid
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $serviceReadyPath = Join-Path $script:diagPath 'service-started.json'
    $childReadyPath = Join-Path $script:diagPath 'child-started.json'
    while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath))) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath)) { throw 'Test service did not write readiness evidence or spawn its harmless child.' }
    $servicePayload = Get-Content -LiteralPath $serviceReadyPath -Raw | ConvertFrom-Json
    $childPayload = Get-Content -LiteralPath $childReadyPath -Raw | ConvertFrom-Json
    $script:childPid = [int]$childPayload.pid
    $report.service.childProcessId = $script:childPid
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
    $ownerSidResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
    $actualOwner = if ($ownerResult.Domain) { $ownerResult.Domain + '\' + $ownerResult.User } else { [string]$ownerResult.User }
    if ([int]$ownerSidResult.ReturnValue -ne 0 -or [string]$ownerSidResult.Sid -cne $script:serviceSid -or $actualOwner -ine ('NT SERVICE\' + $script:serviceName)) {
      throw ('Live harmless service process account/SID mismatch: account=' + $actualOwner + '; SID=' + [string]$ownerSidResult.Sid)
    }
    $report.service.actualTokenAccount = $actualOwner
    $report.diagnosticDirectory.serviceWriteVerified = $true
    Assert-ExactDiagnosticAcl $serviceReadyPath $allowedSids $false
    'service identity wrote readiness file; SCM PID=' + $script:scmPid + '; child PID=' + $script:childPid + '; actual token SID=' + $script:serviceSid
  }
  if ($script:procmonStarted) {
    $script:unrelatedProcess = Start-Process -FilePath $script:pythonServiceExe -PassThru -WindowStyle Hidden
    $script:unrelatedPid = [int]$script:unrelatedProcess.Id
    $report.service.unrelatedPid = $script:unrelatedPid
    $null = $script:unrelatedProcess.WaitForExit(10000)
    if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
  }
  Invoke-Test 'unauthorized-identity-write-denied' {
    $script:probeExe = Join-Path $env:RUNNER_TEMP ('unauthorized-write-probe-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $probeCode = @'
param([string]$Target)
try { [IO.File]::WriteAllText($Target, 'UNAUTHORIZED_WRITE'); exit 21 }
catch [System.UnauthorizedAccessException] { exit 0 }
catch [System.Security.SecurityException] { exit 0 }
catch { exit 22 }
'@
    Write-DurableText $script:probeExe $probeCode
    $target = Join-Path $script:diagPath 'unauthorized-write.txt'
    $cred = [pscredential]::new($script:probeUser, $script:probeUserSecurePassword)
    $child = Start-Process -FilePath (Get-Command pwsh.exe -ErrorAction Stop).Source -Credential $cred -LoadUserProfile -ArgumentList @('-NoProfile', '-File', ('"' + $script:probeExe + '"'), ('"' + $target + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($child.ExitCode -ne 0 -or (Test-Path -LiteralPath $target)) { throw ('Unauthorized user write was not denied; child exit=' + $child.ExitCode) }
    $report.diagnosticDirectory.unauthorizedWriteDenied = $true
    'local non-admin identity received access denied; no target file created'
  }
  Invoke-Test 'wmi-scm-procmon-pid-attribution' {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    if ([int]$process.ProcessId -ne $script:scmPid) { throw 'SCM PID did not resolve to a live process.' }
    $unrelatedInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:unrelatedPid) -ErrorAction SilentlyContinue
    if ($unrelatedInfo -and [string]$unrelatedInfo.ExecutablePath -ine $script:pythonServiceExe) { throw 'Unrelated PID did not use the same pythonservice.exe image.' }
    $stopOutput = @(& $script:procmonExe '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
    $script:procmonStarted = $false
    if ($LASTEXITCODE -ne 0) { throw ('Procmon stop returned ' + $LASTEXITCODE) }
    $exportArgs = @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"'))
    $export = Start-Process -FilePath $script:procmonExe -ArgumentList $exportArgs -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $script:fullCsvPath)) { throw ('Procmon CSV export failed: exit=' + $export.ExitCode) }
    $summary = Get-ProcmonCsvPath $script:pythonServiceExe $script:sentinelPath @([string]$script:scmPid)
    $report.service.processFilterRoots = @($summary.rootPids)
    $wmiRecords = Receive-HarnessWmiEvents
    Write-DurableText $script:wmiEvidencePath ($wmiRecords | ConvertTo-Json -Depth 6)
    $report.service.wmiPids = @($wmiRecords | ForEach-Object { [string]$_.processId } | Sort-Object -Unique)
    $rootMatches = @($summary.rootPids | Where-Object { [int]$_ -eq $script:scmPid })
    if ($rootMatches.Count -ne 1 -or @($summary.rootPids).Count -ne 1) { throw ('Procmon roots did not equal the exact SCM PID; roots=' + (@($summary.rootPids) -join ',')) }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0 -or @($summary.processTreePids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0) {
      throw ('Unrelated same-image PID was incorrectly included by process attribution: ' + $script:unrelatedPid)
    }
    if (@($summary.processTreePids | Where-Object { [int]$_ -eq $script:childPid }).Count -ne 1) { throw 'Procmon PID tree did not include the harmless service child process.' }
    if (-not $summary.captureSentinelObserved) { throw 'Procmon filter did not observe the capture sentinel.' }
    if (@($wmiRecords | Where-Object { [int]$_.processId -eq $script:scmPid }).Count -eq 0 -or @($wmiRecords | Where-Object { [int]$_.processId -eq $script:childPid }).Count -eq 0) { throw 'WMI start events did not independently observe SCM and child PIDs.' }
    'SCM PID=' + $script:scmPid + '; WMI PIDs=' + ($report.service.wmiPids -join ',') + '; Procmon roots=' + (@($summary.rootPids) -join ',') + '; child=' + $script:childPid + '; unrelated same-image PID excluded=' + $script:unrelatedPid
  }
  Invoke-Test 'event-log-report-from-harmless-service' {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $found = $false
    do {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $script:sourceName; StartTime = [DateTime]::UtcNow.AddMinutes(-15) } -ErrorAction SilentlyContinue | Select-Object -First 100)
      if (@($events | Where-Object { $_.Message -and $_.Message.Contains($script:eventMarker) }).Count -gt 0) { $found = $true; break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $found) { throw 'Service-account pywin32 Event Log message was not observed from the registered Python Service source.' }
    $report.eventLog.eventObserved = $true
    'Application event from Python Service contains the unique synthetic harness marker'
  }
  Invoke-Test 'secret-scan-and-write-failure-contract' {
    $utf8Path = Join-Path $script:diagPath 'scan-utf8.txt'
    $utf16Path = Join-Path $script:diagPath 'scan-utf16.txt'
    $binaryPath = Join-Path $script:diagPath 'scan-binary.bin'
    $prefix = 'A' * 65530
    Write-DurableText $utf8Path ($prefix + $script:syntheticSecret + ' tail')
    [IO.File]::WriteAllText($utf16Path, ('wide:' + $script:syntheticSecret), [Text.Encoding]::Unicode)
    $binary = [byte[]]([Text.Encoding]::UTF8.GetBytes(('B' * 65520 + $script:syntheticSecret)) + [Text.Encoding]::Unicode.GetBytes($script:syntheticSecret))
    [IO.File]::WriteAllBytes($binaryPath, $binary)
    $report.evidence.scanTextUtf8Detected = Test-FileContainsSecret $utf8Path $script:syntheticSecret
    $report.evidence.scanTextUtf16Detected = Test-FileContainsSecret $utf16Path $script:syntheticSecret
    $report.evidence.scanBinaryDetected = Test-FileContainsSecret $binaryPath $script:syntheticSecret
    if (-not $report.evidence.scanTextUtf8Detected -or -not $report.evidence.scanTextUtf16Detected -or -not $report.evidence.scanBinaryDetected) {
      throw 'Streaming scan missed a synthetic secret in UTF-8, UTF-16 or binary evidence.'
    }
    Remove-Item -LiteralPath $utf8Path, $utf16Path, $binaryPath -Force
    try { Write-DiagnosticRecord (Join-Path $script:diagPath 'missing-parent\failure.json') '{}' } catch {
      if ([string]$_.Exception.Message -notmatch '^DIAGNOSTIC_WRITE_FAILED:') { throw 'Diagnostic write failure was not reported with the clear error prefix.' }
    }
    if (-not $script:writeFailureObserved) { throw 'Injected diagnostic write failure was not surfaced.' }
    $report.evidence.writeFailureWasClear = $true
    'UTF-8/UTF-16/binary secret scan detected across chunk boundary; injected file write failure returned DIAGNOSTIC_WRITE_FAILED'
  }
} catch {
  $script:failures.Add('harness-abort: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' '))
  Write-Error ('Harness stopped safely: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) -ErrorAction Continue
} finally {
  if ($script:unrelatedProcess) {
    try {
      if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
      if (-not $script:unrelatedProcess.HasExited) { throw 'Disposable same-image process did not exit after cleanup.' }
      $script:cleanup.unrelatedProcessRemoved = $true
    } catch { $script:failures.Add('cleanup-unrelated-process: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:procmonStarted -and $script:procmonExe) {
      $null = & $script:procmonExe '/Terminate' 2>&1
      $script:procmonStarted = $false
    }
  } catch { $script:failures.Add('cleanup-procmon: ' + $_.Exception.GetType().Name) }
  if ($script:serviceInstallAttempted) {
    try {
      $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue
      if ($running) {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        $owned = $false
        if ($script:serviceInstalledByTest -and (Test-Path -LiteralPath $serviceRegistryPath)) {
          $serviceKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          $currentInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
          $owned = ([string]$serviceKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) -and
            ([string]$currentInfo.PathName).IndexOf($script:pythonServiceExe, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
        if (-not $owned) {
          $script:cleanup.servicePreservedNotProvenOwned = $true
        } else {
          if ($running.Status -ne 'Stopped') { Stop-Service -Name $script:serviceName -Force -ErrorAction Stop }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $running -or $running.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) {
            $null = & $script:pythonExe $script:serviceScript remove 2>&1
            if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue)) { $null = & sc.exe delete $script:serviceName }
          }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $remaining = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $remaining) { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Disposable service remains after cleanup.' }
          $script:cleanup.serviceRemoved = $true
          $report.service.cleanupRemoved = $true
        }
      } else {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        if (Test-Path -LiteralPath $serviceRegistryPath) {
          $remainingKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          if ([string]$remainingKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) {
            throw 'Owned disposable service registry key remains after service removal.'
          }
          $script:cleanup.serviceRegistryKeyPreservedNotProvenOwned = $true
        }
        $script:cleanup.serviceRemoved = $true
        $report.service.cleanupRemoved = $true
      }
    } catch { $script:failures.Add('cleanup-service: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
  if ($script:probeUserCreatedByTest) {
    try {
      Remove-LocalUser -Name $script:probeUser -ErrorAction Stop
      if (Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue) { throw 'Temporary unauthorized-write account remains.' }
      $script:cleanup.probeUserRemoved = $true
      $script:probeUserPassword = $null
      $script:probeUserSecurePassword = $null
    } catch { $script:failures.Add('cleanup-probe-user: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:wmiSourceId) { Unregister-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue; Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue }
  } catch { $script:failures.Add('cleanup-wmi-subscription: ' + $_.Exception.GetType().Name) }
  foreach ($ownedSource in @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and -not $_.removed })) {
    try {
      $null = Remove-OwnedEventSource $ownedSource.path $ownedSource.messageFile $ownedSource.name $true
    } catch { $script:failures.Add('cleanup-owned-test-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
  }
  $script:cleanup.testEventSourcesCreated = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest }).Count
  $script:cleanup.testEventSourcesRemoved = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and $_.removed }).Count
  $script:cleanup.testEventSourceCleanupVerified = ($script:cleanup.testEventSourcesCreated -eq $script:cleanup.testEventSourcesRemoved)
  if (-not $script:cleanup.testEventSourceCleanupVerified) { $script:failures.Add('cleanup-test-event-sources: one or more harness-owned Event Log sources remain') }
  try {
    $removedSource = Remove-OwnedEventSource $script:sourcePath $script:pythonServiceExe $script:sourceName $script:sourceCreatedByTest
    $script:cleanup.pythonServiceSourceRemoved = [bool]$removedSource
    $script:cleanup.pythonServiceSourcePreservedWhenPreexisting = (-not $script:sourceCreatedByTest -and (Test-Path -LiteralPath $script:sourcePath))
    $report.eventLog.cleanupRemovedOwnedSource = [bool]$removedSource
    $sourceCleanupVerified = if ($script:sourceCreatedByTest) { [bool]$removedSource -and -not (Test-Path -LiteralPath $script:sourcePath) } else { (Test-Path -LiteralPath $script:sourcePath) }
    Add-TestResult 'python-service-source-cleanup' $sourceCleanupVerified $(if ($script:sourceCreatedByTest) { 'test-created source removed after service cleanup' } else { 'pre-existing matching source preserved' })
  } catch {
    $script:failures.Add('cleanup-python-event-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
    Add-TestResult 'python-service-source-cleanup' $false ('cleanup error: ' + $_.Exception.GetType().Name)
  }
  try {
    if ($script:procmonExe -and (Test-Path -LiteralPath $script:pmlPath) -and -not (Test-Path -LiteralPath $script:fullCsvPath)) {
      $export = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"')) -WindowStyle Hidden -Wait -PassThru
      if ($export.ExitCode -eq 0 -and (Test-Path -LiteralPath $script:fullCsvPath)) {
        $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
        $hints = if ($script:scmPid) { @([int]$script:scmPid) } else { @() }
        Write-DurableText $script:pidHintsPath (ConvertTo-Json -InputObject ([int[]]$hints) -Compress)
        $filterResult = @(& $script:pythonExe $filterScript $script:fullCsvPath $script:filteredCsvPath $script:pythonServiceExe $script:sentinelPath $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
        $script:cleanup.postFailureFilteredEvidenceCreated = ($LASTEXITCODE -eq 0 -and (Test-Path $script:filteredCsvPath))
      }
    }
  } catch { $script:failures.Add('cleanup-final-evidence: ' + $_.Exception.GetType().Name) }
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:fullCsvPath, $script:pidHintsPath, $script:probeExe -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path -LiteralPath $script:diagPath) {
      $pmlExists = Test-Path -LiteralPath $script:pmlPath -PathType Leaf
      if ($pmlExists) { $report.evidence.pmlSha256 = (Get-FileHash -LiteralPath $script:pmlPath -Algorithm SHA256).Hash }
      $textExtensions = @('.json', '.jsonl', '.csv', '.txt', '.log', '.xml', '.py', '.ps1', '.yaml', '.yml', '.md', '.ini', '.config', '.bat', '.cmd')
      foreach ($file in Get-ChildItem -LiteralPath $script:diagPath -File -Recurse -Force) {
        if (-not (Test-FileContainsSecret $file.FullName $script:syntheticSecret)) { continue }
        if ($file.Extension.ToLowerInvariant() -in $textExtensions) {
          $bytes = [IO.File]::ReadAllBytes($file.FullName)
          $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
          $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
          $useUtf16 = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) -or
            ($utf16.Contains($script:syntheticSecret) -and -not $utf8.Contains($script:syntheticSecret))
          $content = if ($useUtf16) { $utf16 } else { $utf8 }
          Write-DurableText $file.FullName ($content.Replace($script:syntheticSecret, '[REDACTED]'))
          $script:cleanup.syntheticSecretsRedacted++
          if (Test-FileContainsSecret $file.FullName $script:syntheticSecret) { throw ('Secret remained after text sanitization: ' + $file.Name) }
        } else {
          Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
          $script:cleanup.binaryWithSyntheticSecretRemoved = $true
        }
      }
      $machinePathAfter = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $script:cleanup.machinePathUnchanged = ($machinePathAfter -ceq $script:machinePathBefore)
      if (-not $script:cleanup.machinePathUnchanged) { $script:failures.Add('machine-path: machine-wide PATH changed during harness; investigate disposable runner') }
      $requiredEvidence = @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath)
      $evidenceSurvived = @($requiredEvidence | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -eq $requiredEvidence.Count
      $report.evidence.survivesCleanup = [bool]$evidenceSurvived
      $script:cleanup.runnerTempEvidenceDirectory = $script:diagPath
      $script:cleanup.includedEvidenceHashesMatch = [bool]$evidenceSurvived
      $script:cleanup.pmlSha256 = $report.evidence.pmlSha256
      if (-not $evidenceSurvived) { $script:failures.Add('evidence-survival: filtered evidence missing after normal cleanup') }
      $report.cleanup = $script:cleanup
      $report.tests = @($script:tests.ToArray())
      $report.failures = @($script:failures.ToArray())
      $report.evidence.pmlExcludedFromArtifact = $true
      Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)

      $manifestFiles = @()
      foreach ($file in @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath, $script:reportPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
          $item = Get-Item -LiteralPath $file
          $manifestFiles += [ordered]@{ path = $item.Name; bytes = [long]$item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
        }
      }
      $hashesMatch = ($manifestFiles.Count -eq 4)
      foreach ($entry in $manifestFiles) {
        $path = Join-Path $script:diagPath $entry.path
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $entry.sha256) { $hashesMatch = $false }
      }
      if (-not $hashesMatch) {
        $script:failures.Add('evidence-manifest: included file hashes did not match immediately before manifest write')
        $report.evidence.survivesCleanup = $false
        $report.cleanup.includedEvidenceHashesMatch = $false
        $report.failures = @($script:failures.ToArray())
        Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)
        $reportEntry = @($manifestFiles | Where-Object { $_.path -eq 'validation-report.json' } | Select-Object -First 1)
        if ($reportEntry.Count -gt 0) {
          $reportEntry[0].sha256 = (Get-FileHash -LiteralPath $script:reportPath -Algorithm SHA256).Hash
          $reportEntry[0].bytes = (Get-Item -LiteralPath $script:reportPath).Length
        }
      }
      $manifest = [ordered]@{
        createdAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        commitSha = $env:HARNESS_SOURCE_SHA
        runUrl = $report.runUrl
        runner = $report.runner
        python = $report.python
        files = $manifestFiles
        excludedPml = [ordered]@{ name = 'process-monitor-full.pml'; presentOnRunner = $pmlExists; sha256 = $report.evidence.pmlSha256; excludedFromArtifact = $true }
        evidenceSurvivedServiceAndIdentityCleanup = [bool]$evidenceSurvived
        cleanup = $script:cleanup
      }
      Write-DurableText $script:manifestPath ($manifest | ConvertTo-Json -Depth 12)
      $finalManifestHash = (Get-FileHash -LiteralPath $script:manifestPath -Algorithm SHA256).Hash
      Write-Host ('MANIFEST_SHA256=' + $finalManifestHash)
      Write-Host ('RUN_URL=' + $report.runUrl)
      Write-Host ('SOURCE_COMMIT_SHA=' + $env:HARNESS_SOURCE_SHA)
      foreach ($entry in $manifestFiles) { Write-Host ('EVIDENCE_SHA256 ' + $entry.path + '=' + $entry.sha256) }
      if (-not (Test-Path -LiteralPath $script:pmlPath)) { Write-Host 'PML_LOCAL_STATE=not-present-or-removed-after-secret-scan' }
    }
  } catch { $script:failures.Add('cleanup-evidence-manifest: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
}
$report.tests = @($script:tests.ToArray())
$report.failures = @($script:failures.ToArray())
$report.cleanup = $script:cleanup
if ($script:failures.Count -gt 0 -or @($script:tests | Where-Object { -not $_.passed }).Count -gt 0) {
  Write-Error ('Independent diagnostic harness validation FAILED: ' + (@($script:failures) -join '; ')) -ErrorAction Continue
  exit 1
}
Write-Host 'Independent diagnostic harness validation PASSED.'
exit 0
) { throw 'Exact source branch commit SHA is required.' }
    if (Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue) { throw 'Bridge service exists on runner; refusing to touch it.' }
    if (Test-Path -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\Install-BridgeService.ps1')) {
      if (Select-String -LiteralPath $PSCommandPath -Pattern 'Install-BridgeService\.ps1\s+-|Test-InstalledProvisioningService\.ps1\s*$' -Quiet) {
        throw 'Independent harness contains a forbidden actual bridge invocation.'
      }
    }
    'manual workflow_dispatch only; current branch; bridge service absent; no bridge installer/probe invocation'
  }
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $report.runner.os = [string]$osInfo.Caption
  $report.runner.osVersion = [string]$osInfo.Version
  Invoke-Test 'fresh-windows-server-2022-runner' {
    if ([string]$osInfo.Caption -notmatch 'Windows Server 2022') { throw ('Unexpected OS: ' + $osInfo.Caption) }
    if ($env:ImageOS -notmatch '(?i)windows2022|win22') { throw ('Unexpected hosted runner image: ' + $env:ImageOS) }
    $osInfo.Caption + '; build=' + $osInfo.BuildNumber + '; image=' + $env:ImageOS + '; imageVersion=' + $env:ImageVersion
  }
  $pyInfo = & $script:pythonExe -c 'import importlib.metadata,json,platform,sys; print(json.dumps({"version":platform.python_version(),"sys_version":sys.version,"pywin32":importlib.metadata.version("pywin32")}))'
  $pythonMetadata = $pyInfo | ConvertFrom-Json -ErrorAction Stop
  $report.python.version = [string]$pythonMetadata.sys_version
  $report.python.pywin32Version = [string]$pythonMetadata.pywin32
  $report.python.basePrefix = [string](& $script:pythonExe -c 'import sys; print(sys.base_prefix)')
  Invoke-Test 'pinned-python-and-pywin32' {
    if ($pythonMetadata.version -ne '3.11.9') { throw ('Expected Python 3.11.9, got ' + $pythonMetadata.version) }
    if ($pythonMetadata.pywin32 -ne '306') { throw ('Expected pywin32 306, got ' + $pythonMetadata.pywin32) }
    'Python ' + $pythonMetadata.sys_version + '; pywin32=' + $pythonMetadata.pywin32
  }
  $pythonServiceCandidate = & $script:pythonExe -c 'import pathlib,win32; root=pathlib.Path(win32.__file__).resolve().parent; matches=[p for p in root.rglob("*") if p.is_file() and p.name.lower()=="pythonservice.exe"]; print(matches[0] if matches else "")'
  $script:pythonServiceExe = ([string]$pythonServiceCandidate).Trim()
  $report.python.pythonServiceExe = $script:pythonServiceExe
  Invoke-Test 'pythonservice-exe-resource-discovery' {
    if (-not $script:pythonServiceExe -or -not (Test-Path -LiteralPath $script:pythonServiceExe -PathType Leaf)) { throw 'pywin32 wheel did not provide pythonservice.exe.' }
    'exact resource image=' + $script:pythonServiceExe
  }
  if (-not $script:pythonServiceExe) { throw 'Cannot proceed without the exact pywin32 pythonservice.exe resource.' }
  $script:eventMarker = 'VX-DIAG-HARNESS-' + [guid]::NewGuid().ToString('N')
  $eventPath = $script:sourcePath
  if (Test-Path -LiteralPath $eventPath) {
    $existing = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$existing.EventMessageFile -ine $script:pythonServiceExe -or [int]$existing.TypesSupported -ne 7) {
      throw 'Pre-existing Python Service Event Log source does not match exact test resource; refusing modification.'
    }
    $report.eventLog.preexistingSourcePreserved = $true
  } else {
    New-Item -Path $eventPath -ErrorAction Stop | Out-Null
    $script:sourceCreatedByTest = $true
    New-ItemProperty -Path $eventPath -Name EventMessageFile -Value $script:pythonServiceExe -PropertyType String -ErrorAction Stop | Out-Null
    New-ItemProperty -Path $eventPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  }
  $report.eventLog.messageFile = $script:pythonServiceExe
  $report.eventLog.createdByTest = $script:sourceCreatedByTest
  Invoke-Test 'event-log-source-registration' {
    $current = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$current.EventMessageFile -ine $script:pythonServiceExe -or [int]$current.TypesSupported -ne 7) { throw 'Python Service Event Log source values mismatch.' }
    'EventMessageFile=' + $current.EventMessageFile + '; TypesSupported=' + $current.TypesSupported + '; createdByTest=' + $script:sourceCreatedByTest
  }
  $uniqueSourceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $uniqueSourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $uniqueSourceName
  $uniqueSourceOwned = $false
  Invoke-Test 'event-log-owned-source-create-remove-and-preserve' {
    Set-EventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName
    $uniqueSourceOwned = $true
    $preexistingSentinelName = 'VxDiagPreserve' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sentinelRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $preexistingSentinelName
    Set-EventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName
    $sentinelOwned = $true
    $removed = Remove-OwnedEventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName $uniqueSourceOwned
    if (-not $removed -or (Test-Path -LiteralPath $uniqueSourcePath)) { throw 'Harness-owned source was not removed.' }
    $preserved = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $false
    if ($preserved -or -not (Test-Path -LiteralPath $sentinelRegistryPath)) { throw 'Cleanup removed a source not owned by that cleanup scope.' }
    $null = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $sentinelOwned
    'owned test source removed; source outside owner scope remained until its separate cleanup'
  }
  $script:eventSourceOwnedForCleanup = $script:sourceCreatedByTest
  New-Item -ItemType Directory -Path $script:diagPath -ErrorAction Stop | Out-Null
  $script:probeUserPassword = ([guid]::NewGuid().ToString('N') + '!aA9')
  $script:probeUserSecurePassword = ConvertTo-SecureString $script:probeUserPassword -AsPlainText -Force
  $existingProbeUser = Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue
  if ($existingProbeUser) { throw 'Random unauthorized-write test user already exists; refusing to modify it.' }
  $null = New-LocalUser -Name $script:probeUser -Password $script:probeUserSecurePassword -Description 'Disposable diagnostic harness ACL test identity' -AccountNeverExpires -PasswordNeverExpires -ErrorAction Stop
  $script:probeUserCreatedByTest = $true
  $probeSid = (Get-LocalUser -Name $script:probeUser).SID.Value
  $script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Random harmless service name already exists; refusing to modify it.' }
  Start-HarmlessServiceFixture
  $script:serviceInstallAttempted = $true
  $installOutput = @(& $script:pythonExe $script:serviceScript install 2>&1 | ForEach-Object { [string]$_ })
  $installExit = $LASTEXITCODE
  $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
  Invoke-Test 'harmless-service-register-and-account' {
    if ($installExit -ne 0 -or -not $serviceInfo) { throw ('pywin32 test service install failed; exit=' + $installExit + '; output=' + ($installOutput -join ' ')) }
    if ([string]$serviceInfo.PathName -notmatch [regex]::Escape($script:pythonServiceExe)) { throw 'New service image does not match the exact selected pywin32 service host.' }
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name VxDiagnosticHarnessOwner -Value $script:serviceOwnershipMarker -PropertyType String -ErrorAction Stop | Out-Null
    $script:serviceInstalledByTest = $true
    $virtualAccount = 'NT SERVICE\' + $script:serviceName
    $configOutput = @(& sc.exe config $script:serviceName 'obj=' $virtualAccount 'password=' '' 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) { throw ('Could not assign only the newly-created test service its own virtual identity: ' + ($configOutput -join ' ')) }
    $script:serviceSid = ([Security.Principal.NTAccount]::new($virtualAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @('PATH=' + $report.python.basePrefix) -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    $script:cleanup.serviceAccount = $virtualAccount
    $script:cleanup.serviceSid = $script:serviceSid
    $script:cleanup.serviceSpecificPath = $report.python.basePrefix
    $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
    if ([string]$serviceInfo.StartName -ine $virtualAccount) { throw 'SCM account does not match the dedicated test virtual identity.' }
    'service=' + $script:serviceName + '; account=' + $serviceInfo.StartName + '; SID=' + $script:serviceSid
  }
  if (-not $script:serviceSid) { throw 'Cannot continue ACL test without the disposable service SID.' }
  $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
  $report.diagnosticDirectory.allowedSids = $allowedSids
  Set-ExactDiagnosticAcl $script:diagPath $true $allowedSids
  $report.diagnosticDirectory.aclVerified = $true
  Invoke-Test 'diagnostic-directory-exact-acl' {
    Assert-ExactDiagnosticAcl $script:diagPath $allowedSids $true
    $rules = @( (Get-Acl -LiteralPath $script:diagPath).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) )
    $required = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
    $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (($actual -join ',') -cne ($required -join ',')) { throw 'Directory permissions differ from the exact SYSTEM, Administrators and test service SID allowlist.' }
    'exact protected DACL verified; no broad Users/Everyone ACEs'
  }
  Invoke-Test 'procmon-same-image-unrelated-pid-exclusion-fixture' { Test-ProcmonSameImagePidExclusion }
  $servicePathName = [string]$serviceInfo.PathName
  if ($servicePathName -match '^\s*"([^"]+)"') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  elseif ($servicePathName -match '^\s*(\S+\.exe)(?:\s|$)') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  else { throw 'SCM test service ImagePath is ambiguous.' }
  if ($serviceImage -ine $script:pythonServiceExe) { throw ('SCM did not register the exact selected pythonservice.exe: ' + $serviceImage) }
  $report.service.image = $serviceImage
  Invoke-Test 'service-file-write-through-restricted-acl' {
    $startTime = [DateTimeOffset]::UtcNow.ToString('o')
    $script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:wmiSourceId -ErrorAction Stop | Out-Null
    $procmonZip = Join-Path $script:diagPath 'ProcessMonitor.zip'
    $procmonTool = Join-Path $script:diagPath 'procmon-tool'
    Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/ProcessMonitor.zip' -OutFile $procmonZip -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $procmonZip -DestinationPath $procmonTool -Force
    $script:procmonExe = Join-Path $procmonTool 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:procmonExe -PathType Leaf)) { throw 'Sysinternals archive did not contain Procmon64.exe.' }
    $signature = Get-AuthenticodeSignature -FilePath $script:procmonExe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') { throw 'Procmon Authenticode signature was not verified.' }
    if (Get-Process -Name Procmon64 -ErrorAction SilentlyContinue) { throw 'An unexpected pre-existing Procmon64 process is present; refusing to terminate it.' }
    $script:procmonStarted = $true
    $procmonProcess = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', ('"' + $script:pmlPath + '"')) -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $readyDeadline -and (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0)) {
      if ($procmonProcess.HasExited) { throw ('Procmon exited before creating its backing trace; exit=' + $procmonProcess.ExitCode) }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0) { throw 'Procmon backing file did not become ready.' }
    Write-DurableText $script:sentinelPath 'capture-active-sentinel'
    Remove-Item -LiteralPath $script:sentinelPath -Force
    Start-Service -Name $script:serviceName -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $currentService = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
      if ($currentService -and $currentService.State -eq 'Running' -and [int]$currentService.ProcessId -gt 0) { break }
      Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $currentService -or $currentService.State -ne 'Running' -or [int]$currentService.ProcessId -le 0) { throw 'Harmless test service did not reach Running with an SCM PID.' }
    $script:scmPid = [int]$currentService.ProcessId
    $report.service.processId = $script:scmPid
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $serviceReadyPath = Join-Path $script:diagPath 'service-started.json'
    $childReadyPath = Join-Path $script:diagPath 'child-started.json'
    while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath))) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath)) { throw 'Test service did not write readiness evidence or spawn its harmless child.' }
    $servicePayload = Get-Content -LiteralPath $serviceReadyPath -Raw | ConvertFrom-Json
    $childPayload = Get-Content -LiteralPath $childReadyPath -Raw | ConvertFrom-Json
    $script:childPid = [int]$childPayload.pid
    $report.service.childProcessId = $script:childPid
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
    $ownerSidResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
    $actualOwner = if ($ownerResult.Domain) { $ownerResult.Domain + '\' + $ownerResult.User } else { [string]$ownerResult.User }
    if ([int]$ownerSidResult.ReturnValue -ne 0 -or [string]$ownerSidResult.Sid -cne $script:serviceSid -or $actualOwner -ine ('NT SERVICE\' + $script:serviceName)) {
      throw ('Live harmless service process account/SID mismatch: account=' + $actualOwner + '; SID=' + [string]$ownerSidResult.Sid)
    }
    $report.service.actualTokenAccount = $actualOwner
    $report.diagnosticDirectory.serviceWriteVerified = $true
    Assert-ExactDiagnosticAcl $serviceReadyPath $allowedSids $false
    'service identity wrote readiness file; SCM PID=' + $script:scmPid + '; child PID=' + $script:childPid + '; actual token SID=' + $script:serviceSid
  }
  if ($script:procmonStarted) {
    $script:unrelatedProcess = Start-Process -FilePath $script:pythonServiceExe -PassThru -WindowStyle Hidden
    $script:unrelatedPid = [int]$script:unrelatedProcess.Id
    $report.service.unrelatedPid = $script:unrelatedPid
    $null = $script:unrelatedProcess.WaitForExit(10000)
    if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
  }
  Invoke-Test 'unauthorized-identity-write-denied' {
    $script:probeExe = Join-Path $env:RUNNER_TEMP ('unauthorized-write-probe-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $probeCode = @'
param([string]$Target)
try { [IO.File]::WriteAllText($Target, 'UNAUTHORIZED_WRITE'); exit 21 }
catch [System.UnauthorizedAccessException] { exit 0 }
catch [System.Security.SecurityException] { exit 0 }
catch { exit 22 }
'@
    Write-DurableText $script:probeExe $probeCode
    $target = Join-Path $script:diagPath 'unauthorized-write.txt'
    $cred = [pscredential]::new($script:probeUser, $script:probeUserSecurePassword)
    $child = Start-Process -FilePath (Get-Command pwsh.exe -ErrorAction Stop).Source -Credential $cred -LoadUserProfile -ArgumentList @('-NoProfile', '-File', ('"' + $script:probeExe + '"'), ('"' + $target + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($child.ExitCode -ne 0 -or (Test-Path -LiteralPath $target)) { throw ('Unauthorized user write was not denied; child exit=' + $child.ExitCode) }
    $report.diagnosticDirectory.unauthorizedWriteDenied = $true
    'local non-admin identity received access denied; no target file created'
  }
  Invoke-Test 'wmi-scm-procmon-pid-attribution' {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    if ([int]$process.ProcessId -ne $script:scmPid) { throw 'SCM PID did not resolve to a live process.' }
    $unrelatedInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:unrelatedPid) -ErrorAction SilentlyContinue
    if ($unrelatedInfo -and [string]$unrelatedInfo.ExecutablePath -ine $script:pythonServiceExe) { throw 'Unrelated PID did not use the same pythonservice.exe image.' }
    $stopOutput = @(& $script:procmonExe '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
    $script:procmonStarted = $false
    if ($LASTEXITCODE -ne 0) { throw ('Procmon stop returned ' + $LASTEXITCODE) }
    $exportArgs = @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"'))
    $export = Start-Process -FilePath $script:procmonExe -ArgumentList $exportArgs -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $script:fullCsvPath)) { throw ('Procmon CSV export failed: exit=' + $export.ExitCode) }
    $summary = Get-ProcmonCsvPath $script:pythonServiceExe $script:sentinelPath @([string]$script:scmPid)
    $report.service.processFilterRoots = @($summary.rootPids)
    $wmiRecords = Receive-HarnessWmiEvents
    Write-DurableText $script:wmiEvidencePath ($wmiRecords | ConvertTo-Json -Depth 6)
    $report.service.wmiPids = @($wmiRecords | ForEach-Object { [string]$_.processId } | Sort-Object -Unique)
    $rootMatches = @($summary.rootPids | Where-Object { [int]$_ -eq $script:scmPid })
    if ($rootMatches.Count -ne 1 -or @($summary.rootPids).Count -ne 1) { throw ('Procmon roots did not equal the exact SCM PID; roots=' + (@($summary.rootPids) -join ',')) }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0 -or @($summary.processTreePids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0) {
      throw ('Unrelated same-image PID was incorrectly included by process attribution: ' + $script:unrelatedPid)
    }
    if (@($summary.processTreePids | Where-Object { [int]$_ -eq $script:childPid }).Count -ne 1) { throw 'Procmon PID tree did not include the harmless service child process.' }
    if (-not $summary.captureSentinelObserved) { throw 'Procmon filter did not observe the capture sentinel.' }
    if (@($wmiRecords | Where-Object { [int]$_.processId -eq $script:scmPid }).Count -eq 0 -or @($wmiRecords | Where-Object { [int]$_.processId -eq $script:childPid }).Count -eq 0) { throw 'WMI start events did not independently observe SCM and child PIDs.' }
    'SCM PID=' + $script:scmPid + '; WMI PIDs=' + ($report.service.wmiPids -join ',') + '; Procmon roots=' + (@($summary.rootPids) -join ',') + '; child=' + $script:childPid + '; unrelated same-image PID excluded=' + $script:unrelatedPid
  }
  Invoke-Test 'event-log-report-from-harmless-service' {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $found = $false
    do {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $script:sourceName; StartTime = [DateTime]::UtcNow.AddMinutes(-15) } -ErrorAction SilentlyContinue | Select-Object -First 100)
      if (@($events | Where-Object { $_.Message -and $_.Message.Contains($script:eventMarker) }).Count -gt 0) { $found = $true; break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $found) { throw 'Service-account pywin32 Event Log message was not observed from the registered Python Service source.' }
    $report.eventLog.eventObserved = $true
    'Application event from Python Service contains the unique synthetic harness marker'
  }
  Invoke-Test 'secret-scan-and-write-failure-contract' {
    $utf8Path = Join-Path $script:diagPath 'scan-utf8.txt'
    $utf16Path = Join-Path $script:diagPath 'scan-utf16.txt'
    $binaryPath = Join-Path $script:diagPath 'scan-binary.bin'
    $prefix = 'A' * 65530
    Write-DurableText $utf8Path ($prefix + $script:syntheticSecret + ' tail')
    [IO.File]::WriteAllText($utf16Path, ('wide:' + $script:syntheticSecret), [Text.Encoding]::Unicode)
    $binary = [byte[]]([Text.Encoding]::UTF8.GetBytes(('B' * 65520 + $script:syntheticSecret)) + [Text.Encoding]::Unicode.GetBytes($script:syntheticSecret))
    [IO.File]::WriteAllBytes($binaryPath, $binary)
    $report.evidence.scanTextUtf8Detected = Test-FileContainsSecret $utf8Path $script:syntheticSecret
    $report.evidence.scanTextUtf16Detected = Test-FileContainsSecret $utf16Path $script:syntheticSecret
    $report.evidence.scanBinaryDetected = Test-FileContainsSecret $binaryPath $script:syntheticSecret
    if (-not $report.evidence.scanTextUtf8Detected -or -not $report.evidence.scanTextUtf16Detected -or -not $report.evidence.scanBinaryDetected) {
      throw 'Streaming scan missed a synthetic secret in UTF-8, UTF-16 or binary evidence.'
    }
    Remove-Item -LiteralPath $utf8Path, $utf16Path, $binaryPath -Force
    try { Write-DiagnosticRecord (Join-Path $script:diagPath 'missing-parent\failure.json') '{}' } catch {
      if ([string]$_.Exception.Message -notmatch '^DIAGNOSTIC_WRITE_FAILED:') { throw 'Diagnostic write failure was not reported with the clear error prefix.' }
    }
    if (-not $script:writeFailureObserved) { throw 'Injected diagnostic write failure was not surfaced.' }
    $report.evidence.writeFailureWasClear = $true
    'UTF-8/UTF-16/binary secret scan detected across chunk boundary; injected file write failure returned DIAGNOSTIC_WRITE_FAILED'
  }
} catch {
  $script:failures.Add('harness-abort: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' '))
  Write-Error ('Harness stopped safely: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) -ErrorAction Continue
} finally {
  if ($script:unrelatedProcess) {
    try {
      if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
      if (-not $script:unrelatedProcess.HasExited) { throw 'Disposable same-image process did not exit after cleanup.' }
      $script:cleanup.unrelatedProcessRemoved = $true
    } catch { $script:failures.Add('cleanup-unrelated-process: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:procmonStarted -and $script:procmonExe) {
      $null = & $script:procmonExe '/Terminate' 2>&1
      $script:procmonStarted = $false
    }
  } catch { $script:failures.Add('cleanup-procmon: ' + $_.Exception.GetType().Name) }
  if ($script:serviceInstallAttempted) {
    try {
      $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue
      if ($running) {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        $owned = $false
        if ($script:serviceInstalledByTest -and (Test-Path -LiteralPath $serviceRegistryPath)) {
          $serviceKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          $currentInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
          $owned = ([string]$serviceKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) -and
            ([string]$currentInfo.PathName).IndexOf($script:pythonServiceExe, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
        if (-not $owned) {
          $script:cleanup.servicePreservedNotProvenOwned = $true
        } else {
          if ($running.Status -ne 'Stopped') { Stop-Service -Name $script:serviceName -Force -ErrorAction Stop }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $running -or $running.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) {
            $null = & $script:pythonExe $script:serviceScript remove 2>&1
            if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue)) { $null = & sc.exe delete $script:serviceName }
          }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $remaining = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $remaining) { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Disposable service remains after cleanup.' }
          $script:cleanup.serviceRemoved = $true
          $report.service.cleanupRemoved = $true
        }
      } else {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        if (Test-Path -LiteralPath $serviceRegistryPath) {
          $remainingKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          if ([string]$remainingKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) {
            throw 'Owned disposable service registry key remains after service removal.'
          }
          $script:cleanup.serviceRegistryKeyPreservedNotProvenOwned = $true
        }
        $script:cleanup.serviceRemoved = $true
        $report.service.cleanupRemoved = $true
      }
    } catch { $script:failures.Add('cleanup-service: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
  if ($script:probeUserCreatedByTest) {
    try {
      Remove-LocalUser -Name $script:probeUser -ErrorAction Stop
      if (Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue) { throw 'Temporary unauthorized-write account remains.' }
      $script:cleanup.probeUserRemoved = $true
      $script:probeUserPassword = $null
      $script:probeUserSecurePassword = $null
    } catch { $script:failures.Add('cleanup-probe-user: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:wmiSourceId) { Unregister-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue; Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue }
  } catch { $script:failures.Add('cleanup-wmi-subscription: ' + $_.Exception.GetType().Name) }
  foreach ($ownedSource in @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and -not $_.removed })) {
    try {
      $null = Remove-OwnedEventSource $ownedSource.path $ownedSource.messageFile $ownedSource.name $true
    } catch { $script:failures.Add('cleanup-owned-test-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
  }
  $script:cleanup.testEventSourcesCreated = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest }).Count
  $script:cleanup.testEventSourcesRemoved = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and $_.removed }).Count
  $script:cleanup.testEventSourceCleanupVerified = ($script:cleanup.testEventSourcesCreated -eq $script:cleanup.testEventSourcesRemoved)
  if (-not $script:cleanup.testEventSourceCleanupVerified) { $script:failures.Add('cleanup-test-event-sources: one or more harness-owned Event Log sources remain') }
  try {
    $removedSource = Remove-OwnedEventSource $script:sourcePath $script:pythonServiceExe $script:sourceName $script:sourceCreatedByTest
    $script:cleanup.pythonServiceSourceRemoved = [bool]$removedSource
    $script:cleanup.pythonServiceSourcePreservedWhenPreexisting = (-not $script:sourceCreatedByTest -and (Test-Path -LiteralPath $script:sourcePath))
    $report.eventLog.cleanupRemovedOwnedSource = [bool]$removedSource
    $sourceCleanupVerified = if ($script:sourceCreatedByTest) { [bool]$removedSource -and -not (Test-Path -LiteralPath $script:sourcePath) } else { (Test-Path -LiteralPath $script:sourcePath) }
    Add-TestResult 'python-service-source-cleanup' $sourceCleanupVerified $(if ($script:sourceCreatedByTest) { 'test-created source removed after service cleanup' } else { 'pre-existing matching source preserved' })
  } catch {
    $script:failures.Add('cleanup-python-event-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
    Add-TestResult 'python-service-source-cleanup' $false ('cleanup error: ' + $_.Exception.GetType().Name)
  }
  try {
    if ($script:procmonExe -and (Test-Path -LiteralPath $script:pmlPath) -and -not (Test-Path -LiteralPath $script:fullCsvPath)) {
      $export = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"')) -WindowStyle Hidden -Wait -PassThru
      if ($export.ExitCode -eq 0 -and (Test-Path -LiteralPath $script:fullCsvPath)) {
        $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
        $hints = if ($script:scmPid) { @([int]$script:scmPid) } else { @() }
        Write-DurableText $script:pidHintsPath (ConvertTo-Json -InputObject ([int[]]$hints) -Compress)
        $filterResult = @(& $script:pythonExe $filterScript $script:fullCsvPath $script:filteredCsvPath $script:pythonServiceExe $script:sentinelPath $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
        $script:cleanup.postFailureFilteredEvidenceCreated = ($LASTEXITCODE -eq 0 -and (Test-Path $script:filteredCsvPath))
      }
    }
  } catch { $script:failures.Add('cleanup-final-evidence: ' + $_.Exception.GetType().Name) }
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:fullCsvPath, $script:pidHintsPath, $script:probeExe -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path -LiteralPath $script:diagPath) {
      $pmlExists = Test-Path -LiteralPath $script:pmlPath -PathType Leaf
      if ($pmlExists) { $report.evidence.pmlSha256 = (Get-FileHash -LiteralPath $script:pmlPath -Algorithm SHA256).Hash }
      $textExtensions = @('.json', '.jsonl', '.csv', '.txt', '.log', '.xml', '.py', '.ps1', '.yaml', '.yml', '.md', '.ini', '.config', '.bat', '.cmd')
      foreach ($file in Get-ChildItem -LiteralPath $script:diagPath -File -Recurse -Force) {
        if (-not (Test-FileContainsSecret $file.FullName $script:syntheticSecret)) { continue }
        if ($file.Extension.ToLowerInvariant() -in $textExtensions) {
          $bytes = [IO.File]::ReadAllBytes($file.FullName)
          $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
          $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
          $useUtf16 = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) -or
            ($utf16.Contains($script:syntheticSecret) -and -not $utf8.Contains($script:syntheticSecret))
          $content = if ($useUtf16) { $utf16 } else { $utf8 }
          Write-DurableText $file.FullName ($content.Replace($script:syntheticSecret, '[REDACTED]'))
          $script:cleanup.syntheticSecretsRedacted++
          if (Test-FileContainsSecret $file.FullName $script:syntheticSecret) { throw ('Secret remained after text sanitization: ' + $file.Name) }
        } else {
          Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
          $script:cleanup.binaryWithSyntheticSecretRemoved = $true
        }
      }
      $machinePathAfter = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $script:cleanup.machinePathUnchanged = ($machinePathAfter -ceq $script:machinePathBefore)
      if (-not $script:cleanup.machinePathUnchanged) { $script:failures.Add('machine-path: machine-wide PATH changed during harness; investigate disposable runner') }
      $requiredEvidence = @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath)
      $evidenceSurvived = @($requiredEvidence | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -eq $requiredEvidence.Count
      $report.evidence.survivesCleanup = [bool]$evidenceSurvived
      $script:cleanup.runnerTempEvidenceDirectory = $script:diagPath
      $script:cleanup.includedEvidenceHashesMatch = [bool]$evidenceSurvived
      $script:cleanup.pmlSha256 = $report.evidence.pmlSha256
      if (-not $evidenceSurvived) { $script:failures.Add('evidence-survival: filtered evidence missing after normal cleanup') }
      $report.cleanup = $script:cleanup
      $report.tests = @($script:tests.ToArray())
      $report.failures = @($script:failures.ToArray())
      $report.evidence.pmlExcludedFromArtifact = $true
      Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)

      $manifestFiles = @()
      foreach ($file in @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath, $script:reportPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
          $item = Get-Item -LiteralPath $file
          $manifestFiles += [ordered]@{ path = $item.Name; bytes = [long]$item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
        }
      }
      $hashesMatch = ($manifestFiles.Count -eq 4)
      foreach ($entry in $manifestFiles) {
        $path = Join-Path $script:diagPath $entry.path
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $entry.sha256) { $hashesMatch = $false }
      }
      if (-not $hashesMatch) {
        $script:failures.Add('evidence-manifest: included file hashes did not match immediately before manifest write')
        $report.evidence.survivesCleanup = $false
        $report.cleanup.includedEvidenceHashesMatch = $false
        $report.failures = @($script:failures.ToArray())
        Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)
        $reportEntry = @($manifestFiles | Where-Object { $_.path -eq 'validation-report.json' } | Select-Object -First 1)
        if ($reportEntry.Count -gt 0) {
          $reportEntry[0].sha256 = (Get-FileHash -LiteralPath $script:reportPath -Algorithm SHA256).Hash
          $reportEntry[0].bytes = (Get-Item -LiteralPath $script:reportPath).Length
        }
      }
      $manifest = [ordered]@{
        createdAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        commitSha = $env:HARNESS_SOURCE_SHA
        runUrl = $report.runUrl
        runner = $report.runner
        python = $report.python
        files = $manifestFiles
        excludedPml = [ordered]@{ name = 'process-monitor-full.pml'; presentOnRunner = $pmlExists; sha256 = $report.evidence.pmlSha256; excludedFromArtifact = $true }
        evidenceSurvivedServiceAndIdentityCleanup = [bool]$evidenceSurvived
        cleanup = $script:cleanup
      }
      Write-DurableText $script:manifestPath ($manifest | ConvertTo-Json -Depth 12)
      $finalManifestHash = (Get-FileHash -LiteralPath $script:manifestPath -Algorithm SHA256).Hash
      Write-Host ('MANIFEST_SHA256=' + $finalManifestHash)
      Write-Host ('RUN_URL=' + $report.runUrl)
      Write-Host ('COMMIT_SHA=' + $env:HARNESS_SOURCE_SHA)
      foreach ($entry in $manifestFiles) { Write-Host ('EVIDENCE_SHA256 ' + $entry.path + '=' + $entry.sha256) }
      if (-not (Test-Path -LiteralPath $script:pmlPath)) { Write-Host 'PML_LOCAL_STATE=not-present-or-removed-after-secret-scan' }
    }
  } catch { $script:failures.Add('cleanup-evidence-manifest: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
}
$report.tests = @($script:tests.ToArray())
$report.failures = @($script:failures.ToArray())
$report.cleanup = $script:cleanup
if ($script:failures.Count -gt 0 -or @($script:tests | Where-Object { -not $_.passed }).Count -gt 0) {
  Write-Error ('Independent diagnostic harness validation FAILED: ' + (@($script:failures) -join '; ')) -ErrorAction Continue
  exit 1
}
Write-Host 'Independent diagnostic harness validation PASSED.'
exit 0
) { throw 'Harness source commit SHA is missing or invalid.' }
    if (Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue) { throw 'Bridge service exists on runner; refusing to touch it.' }
    if (Test-Path -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\Install-BridgeService.ps1')) {
      if (Select-String -LiteralPath $PSCommandPath -Pattern 'Install-BridgeService\.ps1\s+-|Test-InstalledProvisioningService\.ps1\s*$' -Quiet) {
        throw 'Independent harness contains a forbidden actual bridge invocation.'
      }
    }
    'manual workflow_dispatch only; current branch; bridge service absent; no bridge installer/probe invocation'
  }
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $report.runner.os = [string]$osInfo.Caption
  $report.runner.osVersion = [string]$osInfo.Version
  Invoke-Test 'fresh-windows-server-2022-runner' {
    if ([string]$osInfo.Caption -notmatch 'Windows Server 2022') { throw ('Unexpected OS: ' + $osInfo.Caption) }
    if ($env:ImageOS -notmatch '(?i)windows2022|win22') { throw ('Unexpected hosted runner image: ' + $env:ImageOS) }
    $osInfo.Caption + '; build=' + $osInfo.BuildNumber + '; image=' + $env:ImageOS + '; imageVersion=' + $env:ImageVersion
  }
  $pyInfo = & $script:pythonExe -c 'import importlib.metadata,json,platform,sys; print(json.dumps({"version":platform.python_version(),"sys_version":sys.version,"pywin32":importlib.metadata.version("pywin32")}))'
  $pythonMetadata = $pyInfo | ConvertFrom-Json -ErrorAction Stop
  $report.python.version = [string]$pythonMetadata.sys_version
  $report.python.pywin32Version = [string]$pythonMetadata.pywin32
  $report.python.basePrefix = [string](& $script:pythonExe -c 'import sys; print(sys.base_prefix)')
  Invoke-Test 'pinned-python-and-pywin32' {
    if ($pythonMetadata.version -ne '3.11.9') { throw ('Expected Python 3.11.9, got ' + $pythonMetadata.version) }
    if ($pythonMetadata.pywin32 -ne '306') { throw ('Expected pywin32 306, got ' + $pythonMetadata.pywin32) }
    'Python ' + $pythonMetadata.sys_version + '; pywin32=' + $pythonMetadata.pywin32
  }
  $pythonServiceCandidate = & $script:pythonExe -c 'import pathlib,win32; root=pathlib.Path(win32.__file__).resolve().parent; matches=[p for p in root.rglob("*") if p.is_file() and p.name.lower()=="pythonservice.exe"]; print(matches[0] if matches else "")'
  $script:pythonServiceExe = ([string]$pythonServiceCandidate).Trim()
  $report.python.pythonServiceExe = $script:pythonServiceExe
  Invoke-Test 'pythonservice-exe-resource-discovery' {
    if (-not $script:pythonServiceExe -or -not (Test-Path -LiteralPath $script:pythonServiceExe -PathType Leaf)) { throw 'pywin32 wheel did not provide pythonservice.exe.' }
    'exact resource image=' + $script:pythonServiceExe
  }
  if (-not $script:pythonServiceExe) { throw 'Cannot proceed without the exact pywin32 pythonservice.exe resource.' }
  $script:eventMarker = 'VX-DIAG-HARNESS-' + [guid]::NewGuid().ToString('N')
  $eventPath = $script:sourcePath
  if (Test-Path -LiteralPath $eventPath) {
    $existing = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$existing.EventMessageFile -ine $script:pythonServiceExe -or [int]$existing.TypesSupported -ne 7) {
      throw 'Pre-existing Python Service Event Log source does not match exact test resource; refusing modification.'
    }
    $report.eventLog.preexistingSourcePreserved = $true
  } else {
    New-Item -Path $eventPath -ErrorAction Stop | Out-Null
    $script:sourceCreatedByTest = $true
    New-ItemProperty -Path $eventPath -Name EventMessageFile -Value $script:pythonServiceExe -PropertyType String -ErrorAction Stop | Out-Null
    New-ItemProperty -Path $eventPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  }
  $report.eventLog.messageFile = $script:pythonServiceExe
  $report.eventLog.createdByTest = $script:sourceCreatedByTest
  Invoke-Test 'event-log-source-registration' {
    $current = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$current.EventMessageFile -ine $script:pythonServiceExe -or [int]$current.TypesSupported -ne 7) { throw 'Python Service Event Log source values mismatch.' }
    'EventMessageFile=' + $current.EventMessageFile + '; TypesSupported=' + $current.TypesSupported + '; createdByTest=' + $script:sourceCreatedByTest
  }
  $uniqueSourceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $uniqueSourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $uniqueSourceName
  $uniqueSourceOwned = $false
  Invoke-Test 'event-log-owned-source-create-remove-and-preserve' {
    Set-EventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName
    $uniqueSourceOwned = $true
    $preexistingSentinelName = 'VxDiagPreserve' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sentinelRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $preexistingSentinelName
    Set-EventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName
    $sentinelOwned = $true
    $removed = Remove-OwnedEventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName $uniqueSourceOwned
    if (-not $removed -or (Test-Path -LiteralPath $uniqueSourcePath)) { throw 'Harness-owned source was not removed.' }
    $preserved = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $false
    if ($preserved -or -not (Test-Path -LiteralPath $sentinelRegistryPath)) { throw 'Cleanup removed a source not owned by that cleanup scope.' }
    $null = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $sentinelOwned
    'owned test source removed; source outside owner scope remained until its separate cleanup'
  }
  $script:eventSourceOwnedForCleanup = $script:sourceCreatedByTest
  New-Item -ItemType Directory -Path $script:diagPath -ErrorAction Stop | Out-Null
  $script:probeUserPassword = ([guid]::NewGuid().ToString('N') + '!aA9')
  $script:probeUserSecurePassword = ConvertTo-SecureString $script:probeUserPassword -AsPlainText -Force
  $existingProbeUser = Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue
  if ($existingProbeUser) { throw 'Random unauthorized-write test user already exists; refusing to modify it.' }
  $null = New-LocalUser -Name $script:probeUser -Password $script:probeUserSecurePassword -Description 'Disposable diagnostic harness ACL test identity' -AccountNeverExpires -PasswordNeverExpires -ErrorAction Stop
  $script:probeUserCreatedByTest = $true
  $probeSid = (Get-LocalUser -Name $script:probeUser).SID.Value
  $script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Random harmless service name already exists; refusing to modify it.' }
  Start-HarmlessServiceFixture
  $script:serviceInstallAttempted = $true
  $installOutput = @(& $script:pythonExe $script:serviceScript install 2>&1 | ForEach-Object { [string]$_ })
  $installExit = $LASTEXITCODE
  $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
  Invoke-Test 'harmless-service-register-and-account' {
    if ($installExit -ne 0 -or -not $serviceInfo) { throw ('pywin32 test service install failed; exit=' + $installExit + '; output=' + ($installOutput -join ' ')) }
    if ([string]$serviceInfo.PathName -notmatch [regex]::Escape($script:pythonServiceExe)) { throw 'New service image does not match the exact selected pywin32 service host.' }
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name VxDiagnosticHarnessOwner -Value $script:serviceOwnershipMarker -PropertyType String -ErrorAction Stop | Out-Null
    $script:serviceInstalledByTest = $true
    $virtualAccount = 'NT SERVICE\' + $script:serviceName
    $configOutput = @(& sc.exe config $script:serviceName 'obj=' $virtualAccount 'password=' '' 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) { throw ('Could not assign only the newly-created test service its own virtual identity: ' + ($configOutput -join ' ')) }
    $script:serviceSid = ([Security.Principal.NTAccount]::new($virtualAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @('PATH=' + $report.python.basePrefix) -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    $script:cleanup.serviceAccount = $virtualAccount
    $script:cleanup.serviceSid = $script:serviceSid
    $script:cleanup.serviceSpecificPath = $report.python.basePrefix
    $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
    if ([string]$serviceInfo.StartName -ine $virtualAccount) { throw 'SCM account does not match the dedicated test virtual identity.' }
    'service=' + $script:serviceName + '; account=' + $serviceInfo.StartName + '; SID=' + $script:serviceSid
  }
  if (-not $script:serviceSid) { throw 'Cannot continue ACL test without the disposable service SID.' }
  $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
  $report.diagnosticDirectory.allowedSids = $allowedSids
  Set-ExactDiagnosticAcl $script:diagPath $true $allowedSids
  $report.diagnosticDirectory.aclVerified = $true
  Invoke-Test 'diagnostic-directory-exact-acl' {
    Assert-ExactDiagnosticAcl $script:diagPath $allowedSids $true
    $rules = @( (Get-Acl -LiteralPath $script:diagPath).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) )
    $required = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
    $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (($actual -join ',') -cne ($required -join ',')) { throw 'Directory permissions differ from the exact SYSTEM, Administrators and test service SID allowlist.' }
    'exact protected DACL verified; no broad Users/Everyone ACEs'
  }
  Invoke-Test 'procmon-same-image-unrelated-pid-exclusion-fixture' { Test-ProcmonSameImagePidExclusion }
  $servicePathName = [string]$serviceInfo.PathName
  if ($servicePathName -match '^\s*"([^"]+)"') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  elseif ($servicePathName -match '^\s*(\S+\.exe)(?:\s|$)') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  else { throw 'SCM test service ImagePath is ambiguous.' }
  if ($serviceImage -ine $script:pythonServiceExe) { throw ('SCM did not register the exact selected pythonservice.exe: ' + $serviceImage) }
  $report.service.image = $serviceImage
  Invoke-Test 'service-file-write-through-restricted-acl' {
    $startTime = [DateTimeOffset]::UtcNow.ToString('o')
    $script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:wmiSourceId -ErrorAction Stop | Out-Null
    $procmonZip = Join-Path $script:diagPath 'ProcessMonitor.zip'
    $procmonTool = Join-Path $script:diagPath 'procmon-tool'
    Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/ProcessMonitor.zip' -OutFile $procmonZip -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $procmonZip -DestinationPath $procmonTool -Force
    $script:procmonExe = Join-Path $procmonTool 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:procmonExe -PathType Leaf)) { throw 'Sysinternals archive did not contain Procmon64.exe.' }
    $signature = Get-AuthenticodeSignature -FilePath $script:procmonExe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') { throw 'Procmon Authenticode signature was not verified.' }
    if (Get-Process -Name Procmon64 -ErrorAction SilentlyContinue) { throw 'An unexpected pre-existing Procmon64 process is present; refusing to terminate it.' }
    $script:procmonStarted = $true
    $procmonProcess = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', ('"' + $script:pmlPath + '"')) -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $readyDeadline -and (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0)) {
      if ($procmonProcess.HasExited) { throw ('Procmon exited before creating its backing trace; exit=' + $procmonProcess.ExitCode) }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0) { throw 'Procmon backing file did not become ready.' }
    Write-DurableText $script:sentinelPath 'capture-active-sentinel'
    Remove-Item -LiteralPath $script:sentinelPath -Force
    Start-Service -Name $script:serviceName -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $currentService = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
      if ($currentService -and $currentService.State -eq 'Running' -and [int]$currentService.ProcessId -gt 0) { break }
      Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $currentService -or $currentService.State -ne 'Running' -or [int]$currentService.ProcessId -le 0) { throw 'Harmless test service did not reach Running with an SCM PID.' }
    $script:scmPid = [int]$currentService.ProcessId
    $report.service.processId = $script:scmPid
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $serviceReadyPath = Join-Path $script:diagPath 'service-started.json'
    $childReadyPath = Join-Path $script:diagPath 'child-started.json'
    while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath))) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath)) { throw 'Test service did not write readiness evidence or spawn its harmless child.' }
    $servicePayload = Get-Content -LiteralPath $serviceReadyPath -Raw | ConvertFrom-Json
    $childPayload = Get-Content -LiteralPath $childReadyPath -Raw | ConvertFrom-Json
    $script:childPid = [int]$childPayload.pid
    $report.service.childProcessId = $script:childPid
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
    $ownerSidResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
    $actualOwner = if ($ownerResult.Domain) { $ownerResult.Domain + '\' + $ownerResult.User } else { [string]$ownerResult.User }
    if ([int]$ownerSidResult.ReturnValue -ne 0 -or [string]$ownerSidResult.Sid -cne $script:serviceSid -or $actualOwner -ine ('NT SERVICE\' + $script:serviceName)) {
      throw ('Live harmless service process account/SID mismatch: account=' + $actualOwner + '; SID=' + [string]$ownerSidResult.Sid)
    }
    $report.service.actualTokenAccount = $actualOwner
    $report.diagnosticDirectory.serviceWriteVerified = $true
    Assert-ExactDiagnosticAcl $serviceReadyPath $allowedSids $false
    'service identity wrote readiness file; SCM PID=' + $script:scmPid + '; child PID=' + $script:childPid + '; actual token SID=' + $script:serviceSid
  }
  if ($script:procmonStarted) {
    $script:unrelatedProcess = Start-Process -FilePath $script:pythonServiceExe -PassThru -WindowStyle Hidden
    $script:unrelatedPid = [int]$script:unrelatedProcess.Id
    $report.service.unrelatedPid = $script:unrelatedPid
    $null = $script:unrelatedProcess.WaitForExit(10000)
    if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
  }
  Invoke-Test 'unauthorized-identity-write-denied' {
    $script:probeExe = Join-Path $env:RUNNER_TEMP ('unauthorized-write-probe-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $probeCode = @'
param([string]$Target)
try { [IO.File]::WriteAllText($Target, 'UNAUTHORIZED_WRITE'); exit 21 }
catch [System.UnauthorizedAccessException] { exit 0 }
catch [System.Security.SecurityException] { exit 0 }
catch { exit 22 }
'@
    Write-DurableText $script:probeExe $probeCode
    $target = Join-Path $script:diagPath 'unauthorized-write.txt'
    $cred = [pscredential]::new($script:probeUser, $script:probeUserSecurePassword)
    $child = Start-Process -FilePath (Get-Command pwsh.exe -ErrorAction Stop).Source -Credential $cred -LoadUserProfile -ArgumentList @('-NoProfile', '-File', ('"' + $script:probeExe + '"'), ('"' + $target + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($child.ExitCode -ne 0 -or (Test-Path -LiteralPath $target)) { throw ('Unauthorized user write was not denied; child exit=' + $child.ExitCode) }
    $report.diagnosticDirectory.unauthorizedWriteDenied = $true
    'local non-admin identity received access denied; no target file created'
  }
  Invoke-Test 'wmi-scm-procmon-pid-attribution' {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    if ([int]$process.ProcessId -ne $script:scmPid) { throw 'SCM PID did not resolve to a live process.' }
    $unrelatedInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:unrelatedPid) -ErrorAction SilentlyContinue
    if ($unrelatedInfo -and [string]$unrelatedInfo.ExecutablePath -ine $script:pythonServiceExe) { throw 'Unrelated PID did not use the same pythonservice.exe image.' }
    $stopOutput = @(& $script:procmonExe '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
    $script:procmonStarted = $false
    if ($LASTEXITCODE -ne 0) { throw ('Procmon stop returned ' + $LASTEXITCODE) }
    $exportArgs = @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"'))
    $export = Start-Process -FilePath $script:procmonExe -ArgumentList $exportArgs -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $script:fullCsvPath)) { throw ('Procmon CSV export failed: exit=' + $export.ExitCode) }
    $summary = Get-ProcmonCsvPath $script:pythonServiceExe $script:sentinelPath @([string]$script:scmPid)
    $report.service.processFilterRoots = @($summary.rootPids)
    $wmiRecords = Receive-HarnessWmiEvents
    Write-DurableText $script:wmiEvidencePath ($wmiRecords | ConvertTo-Json -Depth 6)
    $report.service.wmiPids = @($wmiRecords | ForEach-Object { [string]$_.processId } | Sort-Object -Unique)
    $rootMatches = @($summary.rootPids | Where-Object { [int]$_ -eq $script:scmPid })
    if ($rootMatches.Count -ne 1 -or @($summary.rootPids).Count -ne 1) { throw ('Procmon roots did not equal the exact SCM PID; roots=' + (@($summary.rootPids) -join ',')) }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0 -or @($summary.processTreePids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0) {
      throw ('Unrelated same-image PID was incorrectly included by process attribution: ' + $script:unrelatedPid)
    }
    if (@($summary.processTreePids | Where-Object { [int]$_ -eq $script:childPid }).Count -ne 1) { throw 'Procmon PID tree did not include the harmless service child process.' }
    if (-not $summary.captureSentinelObserved) { throw 'Procmon filter did not observe the capture sentinel.' }
    if (@($wmiRecords | Where-Object { [int]$_.processId -eq $script:scmPid }).Count -eq 0 -or @($wmiRecords | Where-Object { [int]$_.processId -eq $script:childPid }).Count -eq 0) { throw 'WMI start events did not independently observe SCM and child PIDs.' }
    'SCM PID=' + $script:scmPid + '; WMI PIDs=' + ($report.service.wmiPids -join ',') + '; Procmon roots=' + (@($summary.rootPids) -join ',') + '; child=' + $script:childPid + '; unrelated same-image PID excluded=' + $script:unrelatedPid
  }
  Invoke-Test 'event-log-report-from-harmless-service' {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $found = $false
    do {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $script:sourceName; StartTime = [DateTime]::UtcNow.AddMinutes(-15) } -ErrorAction SilentlyContinue | Select-Object -First 100)
      if (@($events | Where-Object { $_.Message -and $_.Message.Contains($script:eventMarker) }).Count -gt 0) { $found = $true; break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $found) { throw 'Service-account pywin32 Event Log message was not observed from the registered Python Service source.' }
    $report.eventLog.eventObserved = $true
    'Application event from Python Service contains the unique synthetic harness marker'
  }
  Invoke-Test 'secret-scan-and-write-failure-contract' {
    $utf8Path = Join-Path $script:diagPath 'scan-utf8.txt'
    $utf16Path = Join-Path $script:diagPath 'scan-utf16.txt'
    $binaryPath = Join-Path $script:diagPath 'scan-binary.bin'
    $prefix = 'A' * 65530
    Write-DurableText $utf8Path ($prefix + $script:syntheticSecret + ' tail')
    [IO.File]::WriteAllText($utf16Path, ('wide:' + $script:syntheticSecret), [Text.Encoding]::Unicode)
    $binary = [byte[]]([Text.Encoding]::UTF8.GetBytes(('B' * 65520 + $script:syntheticSecret)) + [Text.Encoding]::Unicode.GetBytes($script:syntheticSecret))
    [IO.File]::WriteAllBytes($binaryPath, $binary)
    $report.evidence.scanTextUtf8Detected = Test-FileContainsSecret $utf8Path $script:syntheticSecret
    $report.evidence.scanTextUtf16Detected = Test-FileContainsSecret $utf16Path $script:syntheticSecret
    $report.evidence.scanBinaryDetected = Test-FileContainsSecret $binaryPath $script:syntheticSecret
    if (-not $report.evidence.scanTextUtf8Detected -or -not $report.evidence.scanTextUtf16Detected -or -not $report.evidence.scanBinaryDetected) {
      throw 'Streaming scan missed a synthetic secret in UTF-8, UTF-16 or binary evidence.'
    }
    Remove-Item -LiteralPath $utf8Path, $utf16Path, $binaryPath -Force
    try { Write-DiagnosticRecord (Join-Path $script:diagPath 'missing-parent\failure.json') '{}' } catch {
      if ([string]$_.Exception.Message -notmatch '^DIAGNOSTIC_WRITE_FAILED:') { throw 'Diagnostic write failure was not reported with the clear error prefix.' }
    }
    if (-not $script:writeFailureObserved) { throw 'Injected diagnostic write failure was not surfaced.' }
    $report.evidence.writeFailureWasClear = $true
    'UTF-8/UTF-16/binary secret scan detected across chunk boundary; injected file write failure returned DIAGNOSTIC_WRITE_FAILED'
  }
} catch {
  $script:failures.Add('harness-abort: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' '))
  Write-Error ('Harness stopped safely: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) -ErrorAction Continue
} finally {
  if ($script:unrelatedProcess) {
    try {
      if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
      if (-not $script:unrelatedProcess.HasExited) { throw 'Disposable same-image process did not exit after cleanup.' }
      $script:cleanup.unrelatedProcessRemoved = $true
    } catch { $script:failures.Add('cleanup-unrelated-process: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:procmonStarted -and $script:procmonExe) {
      $null = & $script:procmonExe '/Terminate' 2>&1
      $script:procmonStarted = $false
    }
  } catch { $script:failures.Add('cleanup-procmon: ' + $_.Exception.GetType().Name) }
  if ($script:serviceInstallAttempted) {
    try {
      $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue
      if ($running) {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        $owned = $false
        if ($script:serviceInstalledByTest -and (Test-Path -LiteralPath $serviceRegistryPath)) {
          $serviceKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          $currentInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
          $owned = ([string]$serviceKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) -and
            ([string]$currentInfo.PathName).IndexOf($script:pythonServiceExe, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
        if (-not $owned) {
          $script:cleanup.servicePreservedNotProvenOwned = $true
        } else {
          if ($running.Status -ne 'Stopped') { Stop-Service -Name $script:serviceName -Force -ErrorAction Stop }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $running -or $running.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) {
            $null = & $script:pythonExe $script:serviceScript remove 2>&1
            if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue)) { $null = & sc.exe delete $script:serviceName }
          }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $remaining = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $remaining) { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Disposable service remains after cleanup.' }
          $script:cleanup.serviceRemoved = $true
          $report.service.cleanupRemoved = $true
        }
      } else {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        if (Test-Path -LiteralPath $serviceRegistryPath) {
          $remainingKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          if ([string]$remainingKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) {
            throw 'Owned disposable service registry key remains after service removal.'
          }
          $script:cleanup.serviceRegistryKeyPreservedNotProvenOwned = $true
        }
        $script:cleanup.serviceRemoved = $true
        $report.service.cleanupRemoved = $true
      }
    } catch { $script:failures.Add('cleanup-service: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
  if ($script:probeUserCreatedByTest) {
    try {
      Remove-LocalUser -Name $script:probeUser -ErrorAction Stop
      if (Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue) { throw 'Temporary unauthorized-write account remains.' }
      $script:cleanup.probeUserRemoved = $true
      $script:probeUserPassword = $null
      $script:probeUserSecurePassword = $null
    } catch { $script:failures.Add('cleanup-probe-user: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:wmiSourceId) { Unregister-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue; Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue }
  } catch { $script:failures.Add('cleanup-wmi-subscription: ' + $_.Exception.GetType().Name) }
  foreach ($ownedSource in @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and -not $_.removed })) {
    try {
      $null = Remove-OwnedEventSource $ownedSource.path $ownedSource.messageFile $ownedSource.name $true
    } catch { $script:failures.Add('cleanup-owned-test-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
  }
  $script:cleanup.testEventSourcesCreated = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest }).Count
  $script:cleanup.testEventSourcesRemoved = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and $_.removed }).Count
  $script:cleanup.testEventSourceCleanupVerified = ($script:cleanup.testEventSourcesCreated -eq $script:cleanup.testEventSourcesRemoved)
  if (-not $script:cleanup.testEventSourceCleanupVerified) { $script:failures.Add('cleanup-test-event-sources: one or more harness-owned Event Log sources remain') }
  try {
    $removedSource = Remove-OwnedEventSource $script:sourcePath $script:pythonServiceExe $script:sourceName $script:sourceCreatedByTest
    $script:cleanup.pythonServiceSourceRemoved = [bool]$removedSource
    $script:cleanup.pythonServiceSourcePreservedWhenPreexisting = (-not $script:sourceCreatedByTest -and (Test-Path -LiteralPath $script:sourcePath))
    $report.eventLog.cleanupRemovedOwnedSource = [bool]$removedSource
    $sourceCleanupVerified = if ($script:sourceCreatedByTest) { [bool]$removedSource -and -not (Test-Path -LiteralPath $script:sourcePath) } else { (Test-Path -LiteralPath $script:sourcePath) }
    Add-TestResult 'python-service-source-cleanup' $sourceCleanupVerified $(if ($script:sourceCreatedByTest) { 'test-created source removed after service cleanup' } else { 'pre-existing matching source preserved' })
  } catch {
    $script:failures.Add('cleanup-python-event-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
    Add-TestResult 'python-service-source-cleanup' $false ('cleanup error: ' + $_.Exception.GetType().Name)
  }
  try {
    if ($script:procmonExe -and (Test-Path -LiteralPath $script:pmlPath) -and -not (Test-Path -LiteralPath $script:fullCsvPath)) {
      $export = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"')) -WindowStyle Hidden -Wait -PassThru
      if ($export.ExitCode -eq 0 -and (Test-Path -LiteralPath $script:fullCsvPath)) {
        $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
        $hints = if ($script:scmPid) { @([int]$script:scmPid) } else { @() }
        Write-DurableText $script:pidHintsPath (ConvertTo-Json -InputObject ([int[]]$hints) -Compress)
        $filterResult = @(& $script:pythonExe $filterScript $script:fullCsvPath $script:filteredCsvPath $script:pythonServiceExe $script:sentinelPath $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
        $script:cleanup.postFailureFilteredEvidenceCreated = ($LASTEXITCODE -eq 0 -and (Test-Path $script:filteredCsvPath))
      }
    }
  } catch { $script:failures.Add('cleanup-final-evidence: ' + $_.Exception.GetType().Name) }
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:fullCsvPath, $script:pidHintsPath, $script:probeExe -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path -LiteralPath $script:diagPath) {
      $pmlExists = Test-Path -LiteralPath $script:pmlPath -PathType Leaf
      if ($pmlExists) { $report.evidence.pmlSha256 = (Get-FileHash -LiteralPath $script:pmlPath -Algorithm SHA256).Hash }
      $textExtensions = @('.json', '.jsonl', '.csv', '.txt', '.log', '.xml', '.py', '.ps1', '.yaml', '.yml', '.md', '.ini', '.config', '.bat', '.cmd')
      foreach ($file in Get-ChildItem -LiteralPath $script:diagPath -File -Recurse -Force) {
        if (-not (Test-FileContainsSecret $file.FullName $script:syntheticSecret)) { continue }
        if ($file.Extension.ToLowerInvariant() -in $textExtensions) {
          $bytes = [IO.File]::ReadAllBytes($file.FullName)
          $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
          $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
          $useUtf16 = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) -or
            ($utf16.Contains($script:syntheticSecret) -and -not $utf8.Contains($script:syntheticSecret))
          $content = if ($useUtf16) { $utf16 } else { $utf8 }
          Write-DurableText $file.FullName ($content.Replace($script:syntheticSecret, '[REDACTED]'))
          $script:cleanup.syntheticSecretsRedacted++
          if (Test-FileContainsSecret $file.FullName $script:syntheticSecret) { throw ('Secret remained after text sanitization: ' + $file.Name) }
        } else {
          Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
          $script:cleanup.binaryWithSyntheticSecretRemoved = $true
        }
      }
      $machinePathAfter = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $script:cleanup.machinePathUnchanged = ($machinePathAfter -ceq $script:machinePathBefore)
      if (-not $script:cleanup.machinePathUnchanged) { $script:failures.Add('machine-path: machine-wide PATH changed during harness; investigate disposable runner') }
      $requiredEvidence = @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath)
      $evidenceSurvived = @($requiredEvidence | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -eq $requiredEvidence.Count
      $report.evidence.survivesCleanup = [bool]$evidenceSurvived
      $script:cleanup.runnerTempEvidenceDirectory = $script:diagPath
      $script:cleanup.includedEvidenceHashesMatch = [bool]$evidenceSurvived
      $script:cleanup.pmlSha256 = $report.evidence.pmlSha256
      if (-not $evidenceSurvived) { $script:failures.Add('evidence-survival: filtered evidence missing after normal cleanup') }
      $report.cleanup = $script:cleanup
      $report.tests = @($script:tests.ToArray())
      $report.failures = @($script:failures.ToArray())
      $report.evidence.pmlExcludedFromArtifact = $true
      Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)

      $manifestFiles = @()
      foreach ($file in @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath, $script:reportPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
          $item = Get-Item -LiteralPath $file
          $manifestFiles += [ordered]@{ path = $item.Name; bytes = [long]$item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
        }
      }
      $hashesMatch = ($manifestFiles.Count -eq 4)
      foreach ($entry in $manifestFiles) {
        $path = Join-Path $script:diagPath $entry.path
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $entry.sha256) { $hashesMatch = $false }
      }
      if (-not $hashesMatch) {
        $script:failures.Add('evidence-manifest: included file hashes did not match immediately before manifest write')
        $report.evidence.survivesCleanup = $false
        $report.cleanup.includedEvidenceHashesMatch = $false
        $report.failures = @($script:failures.ToArray())
        Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)
        $reportEntry = @($manifestFiles | Where-Object { $_.path -eq 'validation-report.json' } | Select-Object -First 1)
        if ($reportEntry.Count -gt 0) {
          $reportEntry[0].sha256 = (Get-FileHash -LiteralPath $script:reportPath -Algorithm SHA256).Hash
          $reportEntry[0].bytes = (Get-Item -LiteralPath $script:reportPath).Length
        }
      }
      $manifest = [ordered]@{
        createdAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        commitSha = $env:HARNESS_SOURCE_SHA
        runUrl = $report.runUrl
        runner = $report.runner
        python = $report.python
        files = $manifestFiles
        excludedPml = [ordered]@{ name = 'process-monitor-full.pml'; presentOnRunner = $pmlExists; sha256 = $report.evidence.pmlSha256; excludedFromArtifact = $true }
        evidenceSurvivedServiceAndIdentityCleanup = [bool]$evidenceSurvived
        cleanup = $script:cleanup
      }
      Write-DurableText $script:manifestPath ($manifest | ConvertTo-Json -Depth 12)
      $finalManifestHash = (Get-FileHash -LiteralPath $script:manifestPath -Algorithm SHA256).Hash
      Write-Host ('MANIFEST_SHA256=' + $finalManifestHash)
      Write-Host ('RUN_URL=' + $report.runUrl)
      Write-Host ('SOURCE_COMMIT_SHA=' + $env:HARNESS_SOURCE_SHA)
      foreach ($entry in $manifestFiles) { Write-Host ('EVIDENCE_SHA256 ' + $entry.path + '=' + $entry.sha256) }
      if (-not (Test-Path -LiteralPath $script:pmlPath)) { Write-Host 'PML_LOCAL_STATE=not-present-or-removed-after-secret-scan' }
    }
  } catch { $script:failures.Add('cleanup-evidence-manifest: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
}
$report.tests = @($script:tests.ToArray())
$report.failures = @($script:failures.ToArray())
$report.cleanup = $script:cleanup
if ($script:failures.Count -gt 0 -or @($script:tests | Where-Object { -not $_.passed }).Count -gt 0) {
  Write-Error ('Independent diagnostic harness validation FAILED: ' + (@($script:failures) -join '; ')) -ErrorAction Continue
  exit 1
}
Write-Host 'Independent diagnostic harness validation PASSED.'
exit 0
) { throw 'Exact source branch commit SHA is required.' }
    if (Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue) { throw 'Bridge service exists on runner; refusing to touch it.' }
    if (Test-Path -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\Install-BridgeService.ps1')) {
      if (Select-String -LiteralPath $PSCommandPath -Pattern 'Install-BridgeService\.ps1\s+-|Test-InstalledProvisioningService\.ps1\s*$' -Quiet) {
        throw 'Independent harness contains a forbidden actual bridge invocation.'
      }
    }
    'manual workflow_dispatch only; current branch; bridge service absent; no bridge installer/probe invocation'
  }
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
  $report.runner.os = [string]$osInfo.Caption
  $report.runner.osVersion = [string]$osInfo.Version
  Invoke-Test 'fresh-windows-server-2022-runner' {
    if ([string]$osInfo.Caption -notmatch 'Windows Server 2022') { throw ('Unexpected OS: ' + $osInfo.Caption) }
    if ($env:ImageOS -notmatch '(?i)windows2022|win22') { throw ('Unexpected hosted runner image: ' + $env:ImageOS) }
    $osInfo.Caption + '; build=' + $osInfo.BuildNumber + '; image=' + $env:ImageOS + '; imageVersion=' + $env:ImageVersion
  }
  $pyInfo = & $script:pythonExe -c 'import importlib.metadata,json,platform,sys; print(json.dumps({"version":platform.python_version(),"sys_version":sys.version,"pywin32":importlib.metadata.version("pywin32")}))'
  $pythonMetadata = $pyInfo | ConvertFrom-Json -ErrorAction Stop
  $report.python.version = [string]$pythonMetadata.sys_version
  $report.python.pywin32Version = [string]$pythonMetadata.pywin32
  $report.python.basePrefix = [string](& $script:pythonExe -c 'import sys; print(sys.base_prefix)')
  Invoke-Test 'pinned-python-and-pywin32' {
    if ($pythonMetadata.version -ne '3.11.9') { throw ('Expected Python 3.11.9, got ' + $pythonMetadata.version) }
    if ($pythonMetadata.pywin32 -ne '306') { throw ('Expected pywin32 306, got ' + $pythonMetadata.pywin32) }
    'Python ' + $pythonMetadata.sys_version + '; pywin32=' + $pythonMetadata.pywin32
  }
  $pythonServiceCandidate = & $script:pythonExe -c 'import pathlib,win32; root=pathlib.Path(win32.__file__).resolve().parent; matches=[p for p in root.rglob("*") if p.is_file() and p.name.lower()=="pythonservice.exe"]; print(matches[0] if matches else "")'
  $script:pythonServiceExe = ([string]$pythonServiceCandidate).Trim()
  $report.python.pythonServiceExe = $script:pythonServiceExe
  Invoke-Test 'pythonservice-exe-resource-discovery' {
    if (-not $script:pythonServiceExe -or -not (Test-Path -LiteralPath $script:pythonServiceExe -PathType Leaf)) { throw 'pywin32 wheel did not provide pythonservice.exe.' }
    'exact resource image=' + $script:pythonServiceExe
  }
  if (-not $script:pythonServiceExe) { throw 'Cannot proceed without the exact pywin32 pythonservice.exe resource.' }
  $script:eventMarker = 'VX-DIAG-HARNESS-' + [guid]::NewGuid().ToString('N')
  $eventPath = $script:sourcePath
  if (Test-Path -LiteralPath $eventPath) {
    $existing = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$existing.EventMessageFile -ine $script:pythonServiceExe -or [int]$existing.TypesSupported -ne 7) {
      throw 'Pre-existing Python Service Event Log source does not match exact test resource; refusing modification.'
    }
    $report.eventLog.preexistingSourcePreserved = $true
  } else {
    New-Item -Path $eventPath -ErrorAction Stop | Out-Null
    $script:sourceCreatedByTest = $true
    New-ItemProperty -Path $eventPath -Name EventMessageFile -Value $script:pythonServiceExe -PropertyType String -ErrorAction Stop | Out-Null
    New-ItemProperty -Path $eventPath -Name TypesSupported -Value 7 -PropertyType DWord -ErrorAction Stop | Out-Null
  }
  $report.eventLog.messageFile = $script:pythonServiceExe
  $report.eventLog.createdByTest = $script:sourceCreatedByTest
  Invoke-Test 'event-log-source-registration' {
    $current = Get-ItemProperty -LiteralPath $eventPath -ErrorAction Stop
    if ([string]$current.EventMessageFile -ine $script:pythonServiceExe -or [int]$current.TypesSupported -ne 7) { throw 'Python Service Event Log source values mismatch.' }
    'EventMessageFile=' + $current.EventMessageFile + '; TypesSupported=' + $current.TypesSupported + '; createdByTest=' + $script:sourceCreatedByTest
  }
  $uniqueSourceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $uniqueSourcePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $uniqueSourceName
  $uniqueSourceOwned = $false
  Invoke-Test 'event-log-owned-source-create-remove-and-preserve' {
    Set-EventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName
    $uniqueSourceOwned = $true
    $preexistingSentinelName = 'VxDiagPreserve' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sentinelRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\' + $preexistingSentinelName
    Set-EventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName
    $sentinelOwned = $true
    $removed = Remove-OwnedEventSource $uniqueSourcePath $script:pythonServiceExe $uniqueSourceName $uniqueSourceOwned
    if (-not $removed -or (Test-Path -LiteralPath $uniqueSourcePath)) { throw 'Harness-owned source was not removed.' }
    $preserved = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $false
    if ($preserved -or -not (Test-Path -LiteralPath $sentinelRegistryPath)) { throw 'Cleanup removed a source not owned by that cleanup scope.' }
    $null = Remove-OwnedEventSource $sentinelRegistryPath $script:pythonServiceExe $preexistingSentinelName $sentinelOwned
    'owned test source removed; source outside owner scope remained until its separate cleanup'
  }
  $script:eventSourceOwnedForCleanup = $script:sourceCreatedByTest
  New-Item -ItemType Directory -Path $script:diagPath -ErrorAction Stop | Out-Null
  $script:probeUserPassword = ([guid]::NewGuid().ToString('N') + '!aA9')
  $script:probeUserSecurePassword = ConvertTo-SecureString $script:probeUserPassword -AsPlainText -Force
  $existingProbeUser = Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue
  if ($existingProbeUser) { throw 'Random unauthorized-write test user already exists; refusing to modify it.' }
  $null = New-LocalUser -Name $script:probeUser -Password $script:probeUserSecurePassword -Description 'Disposable diagnostic harness ACL test identity' -AccountNeverExpires -PasswordNeverExpires -ErrorAction Stop
  $script:probeUserCreatedByTest = $true
  $probeSid = (Get-LocalUser -Name $script:probeUser).SID.Value
  $script:serviceName = 'VxDiagHarness' + [guid]::NewGuid().ToString('N').Substring(0, 10)
  if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Random harmless service name already exists; refusing to modify it.' }
  Start-HarmlessServiceFixture
  $script:serviceInstallAttempted = $true
  $installOutput = @(& $script:pythonExe $script:serviceScript install 2>&1 | ForEach-Object { [string]$_ })
  $installExit = $LASTEXITCODE
  $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
  Invoke-Test 'harmless-service-register-and-account' {
    if ($installExit -ne 0 -or -not $serviceInfo) { throw ('pywin32 test service install failed; exit=' + $installExit + '; output=' + ($installOutput -join ' ')) }
    if ([string]$serviceInfo.PathName -notmatch [regex]::Escape($script:pythonServiceExe)) { throw 'New service image does not match the exact selected pywin32 service host.' }
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name VxDiagnosticHarnessOwner -Value $script:serviceOwnershipMarker -PropertyType String -ErrorAction Stop | Out-Null
    $script:serviceInstalledByTest = $true
    $virtualAccount = 'NT SERVICE\' + $script:serviceName
    $configOutput = @(& sc.exe config $script:serviceName 'obj=' $virtualAccount 'password=' '' 'start=' 'demand' 2>&1 | ForEach-Object { [string]$_ })
    if ($LASTEXITCODE -ne 0) { throw ('Could not assign only the newly-created test service its own virtual identity: ' + ($configOutput -join ' ')) }
    $script:serviceSid = ([Security.Principal.NTAccount]::new($virtualAccount)).Translate([Security.Principal.SecurityIdentifier]).Value
    $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
    New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @('PATH=' + $report.python.basePrefix) -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    $script:cleanup.serviceAccount = $virtualAccount
    $script:cleanup.serviceSid = $script:serviceSid
    $script:cleanup.serviceSpecificPath = $report.python.basePrefix
    $serviceInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
    if ([string]$serviceInfo.StartName -ine $virtualAccount) { throw 'SCM account does not match the dedicated test virtual identity.' }
    'service=' + $script:serviceName + '; account=' + $serviceInfo.StartName + '; SID=' + $script:serviceSid
  }
  if (-not $script:serviceSid) { throw 'Cannot continue ACL test without the disposable service SID.' }
  $allowedSids = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
  $report.diagnosticDirectory.allowedSids = $allowedSids
  Set-ExactDiagnosticAcl $script:diagPath $true $allowedSids
  $report.diagnosticDirectory.aclVerified = $true
  Invoke-Test 'diagnostic-directory-exact-acl' {
    Assert-ExactDiagnosticAcl $script:diagPath $allowedSids $true
    $rules = @( (Get-Acl -LiteralPath $script:diagPath).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) )
    $required = @('S-1-5-18', 'S-1-5-32-544', $script:serviceSid) | Sort-Object -Unique
    $actual = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (($actual -join ',') -cne ($required -join ',')) { throw 'Directory permissions differ from the exact SYSTEM, Administrators and test service SID allowlist.' }
    'exact protected DACL verified; no broad Users/Everyone ACEs'
  }
  Invoke-Test 'procmon-same-image-unrelated-pid-exclusion-fixture' { Test-ProcmonSameImagePidExclusion }
  $servicePathName = [string]$serviceInfo.PathName
  if ($servicePathName -match '^\s*"([^"]+)"') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  elseif ($servicePathName -match '^\s*(\S+\.exe)(?:\s|$)') { $serviceImage = [IO.Path]::GetFullPath($Matches[1]) }
  else { throw 'SCM test service ImagePath is ambiguous.' }
  if ($serviceImage -ine $script:pythonServiceExe) { throw ('SCM did not register the exact selected pythonservice.exe: ' + $serviceImage) }
  $report.service.image = $serviceImage
  Invoke-Test 'service-file-write-through-restricted-acl' {
    $startTime = [DateTimeOffset]::UtcNow.ToString('o')
    $script:wmiSourceId = 'VxDiagnosticHarness-' + [guid]::NewGuid().ToString('N')
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:wmiSourceId -ErrorAction Stop | Out-Null
    $procmonZip = Join-Path $script:diagPath 'ProcessMonitor.zip'
    $procmonTool = Join-Path $script:diagPath 'procmon-tool'
    Invoke-WebRequest -Uri 'https://download.sysinternals.com/files/ProcessMonitor.zip' -OutFile $procmonZip -UseBasicParsing -ErrorAction Stop
    Expand-Archive -LiteralPath $procmonZip -DestinationPath $procmonTool -Force
    $script:procmonExe = Join-Path $procmonTool 'Procmon64.exe'
    if (-not (Test-Path -LiteralPath $script:procmonExe -PathType Leaf)) { throw 'Sysinternals archive did not contain Procmon64.exe.' }
    $signature = Get-AuthenticodeSignature -FilePath $script:procmonExe
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(?i)Microsoft Corporation') { throw 'Procmon Authenticode signature was not verified.' }
    if (Get-Process -Name Procmon64 -ErrorAction SilentlyContinue) { throw 'An unexpected pre-existing Procmon64 process is present; refusing to terminate it.' }
    $script:procmonStarted = $true
    $procmonProcess = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/Minimized', '/NoFilter', '/BackingFile', ('"' + $script:pmlPath + '"')) -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $readyDeadline -and (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0)) {
      if ($procmonProcess.HasExited) { throw ('Procmon exited before creating its backing trace; exit=' + $procmonProcess.ExitCode) }
      Start-Sleep -Milliseconds 250
    }
    if (-not (Test-Path -LiteralPath $script:pmlPath) -or (Get-Item -LiteralPath $script:pmlPath).Length -le 0) { throw 'Procmon backing file did not become ready.' }
    Write-DurableText $script:sentinelPath 'capture-active-sentinel'
    Remove-Item -LiteralPath $script:sentinelPath -Force
    Start-Service -Name $script:serviceName -ErrorAction Stop
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $currentService = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction SilentlyContinue
      if ($currentService -and $currentService.State -eq 'Running' -and [int]$currentService.ProcessId -gt 0) { break }
      Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $currentService -or $currentService.State -ne 'Running' -or [int]$currentService.ProcessId -le 0) { throw 'Harmless test service did not reach Running with an SCM PID.' }
    $script:scmPid = [int]$currentService.ProcessId
    $report.service.processId = $script:scmPid
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $serviceReadyPath = Join-Path $script:diagPath 'service-started.json'
    $childReadyPath = Join-Path $script:diagPath 'child-started.json'
    while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath))) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $serviceReadyPath) -or -not (Test-Path $childReadyPath)) { throw 'Test service did not write readiness evidence or spawn its harmless child.' }
    $servicePayload = Get-Content -LiteralPath $serviceReadyPath -Raw | ConvertFrom-Json
    $childPayload = Get-Content -LiteralPath $childReadyPath -Raw | ConvertFrom-Json
    $script:childPid = [int]$childPayload.pid
    $report.service.childProcessId = $script:childPid
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    $ownerResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
    $ownerSidResult = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid -ErrorAction Stop
    $actualOwner = if ($ownerResult.Domain) { $ownerResult.Domain + '\' + $ownerResult.User } else { [string]$ownerResult.User }
    if ([int]$ownerSidResult.ReturnValue -ne 0 -or [string]$ownerSidResult.Sid -cne $script:serviceSid -or $actualOwner -ine ('NT SERVICE\' + $script:serviceName)) {
      throw ('Live harmless service process account/SID mismatch: account=' + $actualOwner + '; SID=' + [string]$ownerSidResult.Sid)
    }
    $report.service.actualTokenAccount = $actualOwner
    $report.diagnosticDirectory.serviceWriteVerified = $true
    Assert-ExactDiagnosticAcl $serviceReadyPath $allowedSids $false
    'service identity wrote readiness file; SCM PID=' + $script:scmPid + '; child PID=' + $script:childPid + '; actual token SID=' + $script:serviceSid
  }
  if ($script:procmonStarted) {
    $script:unrelatedProcess = Start-Process -FilePath $script:pythonServiceExe -PassThru -WindowStyle Hidden
    $script:unrelatedPid = [int]$script:unrelatedProcess.Id
    $report.service.unrelatedPid = $script:unrelatedPid
    $null = $script:unrelatedProcess.WaitForExit(10000)
    if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
  }
  Invoke-Test 'unauthorized-identity-write-denied' {
    $script:probeExe = Join-Path $env:RUNNER_TEMP ('unauthorized-write-probe-' + [guid]::NewGuid().ToString('N') + '.ps1')
    $probeCode = @'
param([string]$Target)
try { [IO.File]::WriteAllText($Target, 'UNAUTHORIZED_WRITE'); exit 21 }
catch [System.UnauthorizedAccessException] { exit 0 }
catch [System.Security.SecurityException] { exit 0 }
catch { exit 22 }
'@
    Write-DurableText $script:probeExe $probeCode
    $target = Join-Path $script:diagPath 'unauthorized-write.txt'
    $cred = [pscredential]::new($script:probeUser, $script:probeUserSecurePassword)
    $child = Start-Process -FilePath (Get-Command pwsh.exe -ErrorAction Stop).Source -Credential $cred -LoadUserProfile -ArgumentList @('-NoProfile', '-File', ('"' + $script:probeExe + '"'), ('"' + $target + '"')) -Wait -PassThru -WindowStyle Hidden
    if ($child.ExitCode -ne 0 -or (Test-Path -LiteralPath $target)) { throw ('Unauthorized user write was not denied; child exit=' + $child.ExitCode) }
    $report.diagnosticDirectory.unauthorizedWriteDenied = $true
    'local non-admin identity received access denied; no target file created'
  }
  Invoke-Test 'wmi-scm-procmon-pid-attribution' {
    $process = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:scmPid) -ErrorAction Stop
    if ([int]$process.ProcessId -ne $script:scmPid) { throw 'SCM PID did not resolve to a live process.' }
    $unrelatedInfo = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $script:unrelatedPid) -ErrorAction SilentlyContinue
    if ($unrelatedInfo -and [string]$unrelatedInfo.ExecutablePath -ine $script:pythonServiceExe) { throw 'Unrelated PID did not use the same pythonservice.exe image.' }
    $stopOutput = @(& $script:procmonExe '/Terminate' 2>&1 | ForEach-Object { [string]$_ })
    $script:procmonStarted = $false
    if ($LASTEXITCODE -ne 0) { throw ('Procmon stop returned ' + $LASTEXITCODE) }
    $exportArgs = @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"'))
    $export = Start-Process -FilePath $script:procmonExe -ArgumentList $exportArgs -WindowStyle Hidden -Wait -PassThru
    if ($export.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $script:fullCsvPath)) { throw ('Procmon CSV export failed: exit=' + $export.ExitCode) }
    $summary = Get-ProcmonCsvPath $script:pythonServiceExe $script:sentinelPath @([string]$script:scmPid)
    $report.service.processFilterRoots = @($summary.rootPids)
    $wmiRecords = Receive-HarnessWmiEvents
    Write-DurableText $script:wmiEvidencePath ($wmiRecords | ConvertTo-Json -Depth 6)
    $report.service.wmiPids = @($wmiRecords | ForEach-Object { [string]$_.processId } | Sort-Object -Unique)
    $rootMatches = @($summary.rootPids | Where-Object { [int]$_ -eq $script:scmPid })
    if ($rootMatches.Count -ne 1 -or @($summary.rootPids).Count -ne 1) { throw ('Procmon roots did not equal the exact SCM PID; roots=' + (@($summary.rootPids) -join ',')) }
    if (@($summary.rootPids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0 -or @($summary.processTreePids | Where-Object { [int]$_ -eq $script:unrelatedPid }).Count -gt 0) {
      throw ('Unrelated same-image PID was incorrectly included by process attribution: ' + $script:unrelatedPid)
    }
    if (@($summary.processTreePids | Where-Object { [int]$_ -eq $script:childPid }).Count -ne 1) { throw 'Procmon PID tree did not include the harmless service child process.' }
    if (-not $summary.captureSentinelObserved) { throw 'Procmon filter did not observe the capture sentinel.' }
    if (@($wmiRecords | Where-Object { [int]$_.processId -eq $script:scmPid }).Count -eq 0 -or @($wmiRecords | Where-Object { [int]$_.processId -eq $script:childPid }).Count -eq 0) { throw 'WMI start events did not independently observe SCM and child PIDs.' }
    'SCM PID=' + $script:scmPid + '; WMI PIDs=' + ($report.service.wmiPids -join ',') + '; Procmon roots=' + (@($summary.rootPids) -join ',') + '; child=' + $script:childPid + '; unrelated same-image PID excluded=' + $script:unrelatedPid
  }
  Invoke-Test 'event-log-report-from-harmless-service' {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $found = $false
    do {
      $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $script:sourceName; StartTime = [DateTime]::UtcNow.AddMinutes(-15) } -ErrorAction SilentlyContinue | Select-Object -First 100)
      if (@($events | Where-Object { $_.Message -and $_.Message.Contains($script:eventMarker) }).Count -gt 0) { $found = $true; break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $found) { throw 'Service-account pywin32 Event Log message was not observed from the registered Python Service source.' }
    $report.eventLog.eventObserved = $true
    'Application event from Python Service contains the unique synthetic harness marker'
  }
  Invoke-Test 'secret-scan-and-write-failure-contract' {
    $utf8Path = Join-Path $script:diagPath 'scan-utf8.txt'
    $utf16Path = Join-Path $script:diagPath 'scan-utf16.txt'
    $binaryPath = Join-Path $script:diagPath 'scan-binary.bin'
    $prefix = 'A' * 65530
    Write-DurableText $utf8Path ($prefix + $script:syntheticSecret + ' tail')
    [IO.File]::WriteAllText($utf16Path, ('wide:' + $script:syntheticSecret), [Text.Encoding]::Unicode)
    $binary = [byte[]]([Text.Encoding]::UTF8.GetBytes(('B' * 65520 + $script:syntheticSecret)) + [Text.Encoding]::Unicode.GetBytes($script:syntheticSecret))
    [IO.File]::WriteAllBytes($binaryPath, $binary)
    $report.evidence.scanTextUtf8Detected = Test-FileContainsSecret $utf8Path $script:syntheticSecret
    $report.evidence.scanTextUtf16Detected = Test-FileContainsSecret $utf16Path $script:syntheticSecret
    $report.evidence.scanBinaryDetected = Test-FileContainsSecret $binaryPath $script:syntheticSecret
    if (-not $report.evidence.scanTextUtf8Detected -or -not $report.evidence.scanTextUtf16Detected -or -not $report.evidence.scanBinaryDetected) {
      throw 'Streaming scan missed a synthetic secret in UTF-8, UTF-16 or binary evidence.'
    }
    Remove-Item -LiteralPath $utf8Path, $utf16Path, $binaryPath -Force
    try { Write-DiagnosticRecord (Join-Path $script:diagPath 'missing-parent\failure.json') '{}' } catch {
      if ([string]$_.Exception.Message -notmatch '^DIAGNOSTIC_WRITE_FAILED:') { throw 'Diagnostic write failure was not reported with the clear error prefix.' }
    }
    if (-not $script:writeFailureObserved) { throw 'Injected diagnostic write failure was not surfaced.' }
    $report.evidence.writeFailureWasClear = $true
    'UTF-8/UTF-16/binary secret scan detected across chunk boundary; injected file write failure returned DIAGNOSTIC_WRITE_FAILED'
  }
} catch {
  $script:failures.Add('harness-abort: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' '))
  Write-Error ('Harness stopped safely: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) -ErrorAction Continue
} finally {
  if ($script:unrelatedProcess) {
    try {
      if (-not $script:unrelatedProcess.HasExited) { $script:unrelatedProcess.Kill(); $script:unrelatedProcess.WaitForExit(5000) | Out-Null }
      if (-not $script:unrelatedProcess.HasExited) { throw 'Disposable same-image process did not exit after cleanup.' }
      $script:cleanup.unrelatedProcessRemoved = $true
    } catch { $script:failures.Add('cleanup-unrelated-process: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:procmonStarted -and $script:procmonExe) {
      $null = & $script:procmonExe '/Terminate' 2>&1
      $script:procmonStarted = $false
    }
  } catch { $script:failures.Add('cleanup-procmon: ' + $_.Exception.GetType().Name) }
  if ($script:serviceInstallAttempted) {
    try {
      $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue
      if ($running) {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        $owned = $false
        if ($script:serviceInstalledByTest -and (Test-Path -LiteralPath $serviceRegistryPath)) {
          $serviceKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          $currentInfo = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $script:serviceName) -ErrorAction Stop
          $owned = ([string]$serviceKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) -and
            ([string]$currentInfo.PathName).IndexOf($script:pythonServiceExe, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
        if (-not $owned) {
          $script:cleanup.servicePreservedNotProvenOwned = $true
        } else {
          if ($running.Status -ne 'Stopped') { Stop-Service -Name $script:serviceName -Force -ErrorAction Stop }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $running = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $running -or $running.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) {
            $null = & $script:pythonExe $script:serviceScript remove 2>&1
            if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue)) { $null = & sc.exe delete $script:serviceName }
          }
          $deadline = [DateTime]::UtcNow.AddSeconds(20)
          do { $remaining = Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue; if (-not $remaining) { break }; Start-Sleep -Milliseconds 250 } while ([DateTime]::UtcNow -lt $deadline)
          if (Get-Service -Name $script:serviceName -ErrorAction SilentlyContinue) { throw 'Disposable service remains after cleanup.' }
          $script:cleanup.serviceRemoved = $true
          $report.service.cleanupRemoved = $true
        }
      } else {
        $serviceRegistryPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $script:serviceName
        if (Test-Path -LiteralPath $serviceRegistryPath) {
          $remainingKey = Get-ItemProperty -LiteralPath $serviceRegistryPath -ErrorAction Stop
          if ([string]$remainingKey.VxDiagnosticHarnessOwner -ceq $script:serviceOwnershipMarker) {
            throw 'Owned disposable service registry key remains after service removal.'
          }
          $script:cleanup.serviceRegistryKeyPreservedNotProvenOwned = $true
        }
        $script:cleanup.serviceRemoved = $true
        $report.service.cleanupRemoved = $true
      }
    } catch { $script:failures.Add('cleanup-service: ' + $_.Exception.GetType().Name + ': ' + ([string]$_.Exception.Message -replace '[\r\n]+', ' ')) }
  }
  if ($script:probeUserCreatedByTest) {
    try {
      Remove-LocalUser -Name $script:probeUser -ErrorAction Stop
      if (Get-LocalUser -Name $script:probeUser -ErrorAction SilentlyContinue) { throw 'Temporary unauthorized-write account remains.' }
      $script:cleanup.probeUserRemoved = $true
      $script:probeUserPassword = $null
      $script:probeUserSecurePassword = $null
    } catch { $script:failures.Add('cleanup-probe-user: ' + $_.Exception.GetType().Name) }
  }
  try {
    if ($script:wmiSourceId) { Unregister-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue; Get-Event -SourceIdentifier $script:wmiSourceId -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue }
  } catch { $script:failures.Add('cleanup-wmi-subscription: ' + $_.Exception.GetType().Name) }
  foreach ($ownedSource in @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and -not $_.removed })) {
    try {
      $null = Remove-OwnedEventSource $ownedSource.path $ownedSource.messageFile $ownedSource.name $true
    } catch { $script:failures.Add('cleanup-owned-test-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
  }
  $script:cleanup.testEventSourcesCreated = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest }).Count
  $script:cleanup.testEventSourcesRemoved = @($script:cleanupActions | Where-Object { $_.resource -eq 'event-source' -and $_.createdByTest -and $_.removed }).Count
  $script:cleanup.testEventSourceCleanupVerified = ($script:cleanup.testEventSourcesCreated -eq $script:cleanup.testEventSourcesRemoved)
  if (-not $script:cleanup.testEventSourceCleanupVerified) { $script:failures.Add('cleanup-test-event-sources: one or more harness-owned Event Log sources remain') }
  try {
    $removedSource = Remove-OwnedEventSource $script:sourcePath $script:pythonServiceExe $script:sourceName $script:sourceCreatedByTest
    $script:cleanup.pythonServiceSourceRemoved = [bool]$removedSource
    $script:cleanup.pythonServiceSourcePreservedWhenPreexisting = (-not $script:sourceCreatedByTest -and (Test-Path -LiteralPath $script:sourcePath))
    $report.eventLog.cleanupRemovedOwnedSource = [bool]$removedSource
    $sourceCleanupVerified = if ($script:sourceCreatedByTest) { [bool]$removedSource -and -not (Test-Path -LiteralPath $script:sourcePath) } else { (Test-Path -LiteralPath $script:sourcePath) }
    Add-TestResult 'python-service-source-cleanup' $sourceCleanupVerified $(if ($script:sourceCreatedByTest) { 'test-created source removed after service cleanup' } else { 'pre-existing matching source preserved' })
  } catch {
    $script:failures.Add('cleanup-python-event-source: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
    Add-TestResult 'python-service-source-cleanup' $false ('cleanup error: ' + $_.Exception.GetType().Name)
  }
  try {
    if ($script:procmonExe -and (Test-Path -LiteralPath $script:pmlPath) -and -not (Test-Path -LiteralPath $script:fullCsvPath)) {
      $export = Start-Process -FilePath $script:procmonExe -ArgumentList @('/AcceptEula', '/Quiet', '/OpenLog', ('"' + $script:pmlPath + '"'), '/SaveAs', ('"' + $script:fullCsvPath + '"')) -WindowStyle Hidden -Wait -PassThru
      if ($export.ExitCode -eq 0 -and (Test-Path -LiteralPath $script:fullCsvPath)) {
        $filterScript = Join-Path $env:GITHUB_WORKSPACE 'scripts\mt5-bridge\filter_procmon_process_tree.py'
        $hints = if ($script:scmPid) { @([int]$script:scmPid) } else { @() }
        Write-DurableText $script:pidHintsPath (ConvertTo-Json -InputObject ([int[]]$hints) -Compress)
        $filterResult = @(& $script:pythonExe $filterScript $script:fullCsvPath $script:filteredCsvPath $script:pythonServiceExe $script:sentinelPath $script:pidHintsPath 2>&1 | ForEach-Object { [string]$_ })
        $script:cleanup.postFailureFilteredEvidenceCreated = ($LASTEXITCODE -eq 0 -and (Test-Path $script:filteredCsvPath))
      }
    }
  } catch { $script:failures.Add('cleanup-final-evidence: ' + $_.Exception.GetType().Name) }
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'procmon-tool') -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $script:diagPath 'ProcessMonitor.zip') -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:fullCsvPath, $script:pidHintsPath, $script:probeExe -Force -ErrorAction SilentlyContinue
  try {
    if (Test-Path -LiteralPath $script:diagPath) {
      $pmlExists = Test-Path -LiteralPath $script:pmlPath -PathType Leaf
      if ($pmlExists) { $report.evidence.pmlSha256 = (Get-FileHash -LiteralPath $script:pmlPath -Algorithm SHA256).Hash }
      $textExtensions = @('.json', '.jsonl', '.csv', '.txt', '.log', '.xml', '.py', '.ps1', '.yaml', '.yml', '.md', '.ini', '.config', '.bat', '.cmd')
      foreach ($file in Get-ChildItem -LiteralPath $script:diagPath -File -Recurse -Force) {
        if (-not (Test-FileContainsSecret $file.FullName $script:syntheticSecret)) { continue }
        if ($file.Extension.ToLowerInvariant() -in $textExtensions) {
          $bytes = [IO.File]::ReadAllBytes($file.FullName)
          $utf8 = [Text.Encoding]::UTF8.GetString($bytes)
          $utf16 = [Text.Encoding]::Unicode.GetString($bytes)
          $useUtf16 = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) -or
            ($utf16.Contains($script:syntheticSecret) -and -not $utf8.Contains($script:syntheticSecret))
          $content = if ($useUtf16) { $utf16 } else { $utf8 }
          Write-DurableText $file.FullName ($content.Replace($script:syntheticSecret, '[REDACTED]'))
          $script:cleanup.syntheticSecretsRedacted++
          if (Test-FileContainsSecret $file.FullName $script:syntheticSecret) { throw ('Secret remained after text sanitization: ' + $file.Name) }
        } else {
          Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
          $script:cleanup.binaryWithSyntheticSecretRemoved = $true
        }
      }
      $machinePathAfter = [Environment]::GetEnvironmentVariable('Path', 'Machine')
      $script:cleanup.machinePathUnchanged = ($machinePathAfter -ceq $script:machinePathBefore)
      if (-not $script:cleanup.machinePathUnchanged) { $script:failures.Add('machine-path: machine-wide PATH changed during harness; investigate disposable runner') }
      $requiredEvidence = @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath)
      $evidenceSurvived = @($requiredEvidence | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }).Count -eq $requiredEvidence.Count
      $report.evidence.survivesCleanup = [bool]$evidenceSurvived
      $script:cleanup.runnerTempEvidenceDirectory = $script:diagPath
      $script:cleanup.includedEvidenceHashesMatch = [bool]$evidenceSurvived
      $script:cleanup.pmlSha256 = $report.evidence.pmlSha256
      if (-not $evidenceSurvived) { $script:failures.Add('evidence-survival: filtered evidence missing after normal cleanup') }
      $report.cleanup = $script:cleanup
      $report.tests = @($script:tests.ToArray())
      $report.failures = @($script:failures.ToArray())
      $report.evidence.pmlExcludedFromArtifact = $true
      Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)

      $manifestFiles = @()
      foreach ($file in @($script:filteredCsvPath, $script:summaryPath, $script:wmiEvidencePath, $script:reportPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
          $item = Get-Item -LiteralPath $file
          $manifestFiles += [ordered]@{ path = $item.Name; bytes = [long]$item.Length; sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
        }
      }
      $hashesMatch = ($manifestFiles.Count -eq 4)
      foreach ($entry in $manifestFiles) {
        $path = Join-Path $script:diagPath $entry.path
        if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $entry.sha256) { $hashesMatch = $false }
      }
      if (-not $hashesMatch) {
        $script:failures.Add('evidence-manifest: included file hashes did not match immediately before manifest write')
        $report.evidence.survivesCleanup = $false
        $report.cleanup.includedEvidenceHashesMatch = $false
        $report.failures = @($script:failures.ToArray())
        Write-DurableText $script:reportPath ($report | ConvertTo-Json -Depth 12)
        $reportEntry = @($manifestFiles | Where-Object { $_.path -eq 'validation-report.json' } | Select-Object -First 1)
        if ($reportEntry.Count -gt 0) {
          $reportEntry[0].sha256 = (Get-FileHash -LiteralPath $script:reportPath -Algorithm SHA256).Hash
          $reportEntry[0].bytes = (Get-Item -LiteralPath $script:reportPath).Length
        }
      }
      $manifest = [ordered]@{
        createdAtUtc = [DateTimeOffset]::UtcNow.ToString('o')
        commitSha = $env:HARNESS_SOURCE_SHA
        runUrl = $report.runUrl
        runner = $report.runner
        python = $report.python
        files = $manifestFiles
        excludedPml = [ordered]@{ name = 'process-monitor-full.pml'; presentOnRunner = $pmlExists; sha256 = $report.evidence.pmlSha256; excludedFromArtifact = $true }
        evidenceSurvivedServiceAndIdentityCleanup = [bool]$evidenceSurvived
        cleanup = $script:cleanup
      }
      Write-DurableText $script:manifestPath ($manifest | ConvertTo-Json -Depth 12)
      $finalManifestHash = (Get-FileHash -LiteralPath $script:manifestPath -Algorithm SHA256).Hash
      Write-Host ('MANIFEST_SHA256=' + $finalManifestHash)
      Write-Host ('RUN_URL=' + $report.runUrl)
      Write-Host ('COMMIT_SHA=' + $env:HARNESS_SOURCE_SHA)
      foreach ($entry in $manifestFiles) { Write-Host ('EVIDENCE_SHA256 ' + $entry.path + '=' + $entry.sha256) }
      if (-not (Test-Path -LiteralPath $script:pmlPath)) { Write-Host 'PML_LOCAL_STATE=not-present-or-removed-after-secret-scan' }
    }
  } catch { $script:failures.Add('cleanup-evidence-manifest: ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message) }
}
$report.tests = @($script:tests.ToArray())
$report.failures = @($script:failures.ToArray())
$report.cleanup = $script:cleanup
if ($script:failures.Count -gt 0 -or @($script:tests | Where-Object { -not $_.passed }).Count -gt 0) {
  Write-Error ('Independent diagnostic harness validation FAILED: ' + (@($script:failures) -join '; ')) -ErrorAction Continue
  exit 1
}
Write-Host 'Independent diagnostic harness validation PASSED.'
exit 0
