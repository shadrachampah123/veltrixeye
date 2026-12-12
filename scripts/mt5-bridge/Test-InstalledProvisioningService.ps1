[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$serviceName = 'VeltrixEyeMT5Bridge'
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
$script:startProcessSnapshots = [Collections.Generic.List[string]]::new()
$script:startEventError = ''
$script:startEventSource = 'VeltrixEyeBridgeProcessStart-' + [guid]::NewGuid().ToString('N')
$script:startEventRegistered = $false
$script:startEventWasRegistered = $false

function Write-Evidence([string]$Message) { Write-Output "[installed-provisioning-service] $Message" }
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
  $pythonInfoCode = 'import sys, win32service; print("python=" + sys.version.split()[0] + "; pywin32=" + str(win32service.__file__) + "; base_prefix=" + sys.base_prefix)'
  $pythonRuntimeEvidence = Invoke-PythonCapture $servicePython @('-c', $pythonInfoCode)
  $pythonBasePrefix = Invoke-PythonCapture $servicePython @('-c', 'import sys; print(sys.base_prefix)')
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
  Write-Evidence ("OS: {0} ({1})" -f $os.Caption, $os.Version)
  Write-Evidence 'Mode: provisioning-only; no broker/server, terminal, TLS listener, journal, or execution settings supplied.'
  $firewallRuleId = 'VeltrixEyeMT5Bridge-mTLS-allowlist'
  $firewallBefore = @(Get-NetFirewallRule | Select-Object -ExpandProperty Name | Sort-Object -Unique)
  if (@($firewallBefore | Where-Object { $_ -eq $firewallRuleId }).Count -ne 0) {
    throw 'Owned bridge firewall rule unexpectedly existed before installation.'
  }

  $stage = 'run project service installer'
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
  foreach ($filePath in @($root, $bridgeDirectory, $environmentDirectory, $configDirectory, $serviceImage, $servicePython, $configPath, $pythonBasePrefix, (Join-Path $pythonBasePrefix 'python311.dll'))) {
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

  $stage = 'start installed service'
  $startJob = Start-Job -ArgumentList $serviceName -ScriptBlock {
    param($name)
    try {
      Start-Service -Name $name -ErrorAction Stop
      [pscustomobject]@{ Succeeded = $true; Type = ''; Message = '' }
    } catch {
      $chain = @()
      $current = $_.Exception
      while ($current) {
        $code = if ($current -is [System.ComponentModel.Win32Exception]) { $current.NativeErrorCode } else { $current.HResult }
        $message = ([string]$current.Message -replace '[\r\n]+', ' ')
        if ($message.Length -gt 250) { $message = $message.Substring(0, 250) }
        $chain += ('{0} code={1}: {2}' -f $current.GetType().Name, $code, $message)
        $current = $current.InnerException
      }
      [pscustomobject]@{ Succeeded = $false; Type = $_.Exception.GetType().Name; Message = ($chain -join ' -> ') }
    }
  }
  try {
    Register-WmiEvent -Query "SELECT * FROM Win32_ProcessStartTrace WHERE ProcessName = 'pythonservice.exe' OR ProcessName = 'python.exe'" -SourceIdentifier $script:startEventSource -ErrorAction Stop | Out-Null
    $script:startEventRegistered = $true
    $script:startEventWasRegistered = $true
  } catch {
    $script:startEventError = $_.Exception.GetType().Name
    $script:startupDiagnostics.Add(('Process-start event subscription unavailable: ' + $script:startEventError))
  }
  Write-Evidence ('Process-start event observer registered: ' + $script:startEventRegistered)
  $startDeadline = [DateTime]::UtcNow.AddSeconds(135)
  while ($startJob.State -notin @('Completed', 'Failed', 'Stopped') -and [DateTime]::UtcNow -lt $startDeadline) {
    $serviceDuringStart = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue
    $startEvents = if ($script:startEventRegistered) { @(Get-Event -SourceIdentifier $script:startEventSource -ErrorAction SilentlyContinue) } else { @() }
    foreach ($startEvent in $startEvents) {
      $newProcessEvent = $startEvent.SourceEventArgs.NewEvent
      $startedPid = [int]$newProcessEvent.ProcessID
      $startedProcess = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $startedPid) -ErrorAction SilentlyContinue
      $startedOwner = if ($startedProcess) { Invoke-CimMethod -InputObject $startedProcess -MethodName GetOwner -ErrorAction SilentlyContinue } else { $null }
      $startedUser = if ($startedOwner -and $startedOwner.Domain) { $startedOwner.Domain + '\' + $startedOwner.User } elseif ($startedOwner) { $startedOwner.User } else { 'process exited before owner query' }
      $startedImage = if ($startedProcess -and $startedProcess.ExecutablePath) { ([string]$startedProcess.ExecutablePath).Replace($root, '[TEST_ROOT]') } else { '[process exited before image query]' }
      $eventSnapshot = ('processStart name={0}; pid={1}; parentPid={2}; owner={3}; image={4}' -f
        $newProcessEvent.ProcessName, $startedPid, $newProcessEvent.ParentProcessID, $startedUser, $startedImage)
      if (-not @($script:startProcessSnapshots | Where-Object { $_ -eq $eventSnapshot }).Count) { $script:startProcessSnapshots.Add($eventSnapshot) }
      Remove-Event -EventIdentifier $startEvent.EventIdentifier -ErrorAction SilentlyContinue
    }
    $candidateProcesses = @(Get-CimInstance Win32_Process -Filter "Name='pythonservice.exe' OR Name='python.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($environmentDirectory, [StringComparison]::OrdinalIgnoreCase) })
    foreach ($processInfo in $candidateProcesses) {
      if (-not @($script:startProcessSnapshots | Where-Object { $_ -match ('^pid=' + [int]$processInfo.ProcessId + ';') }).Count) {
        $processOwner = Invoke-CimMethod -InputObject $processInfo -MethodName GetOwner -ErrorAction SilentlyContinue
        $processUser = if ($processOwner.Domain) { $processOwner.Domain + '\' + $processOwner.User } else { $processOwner.User }
        $script:startProcessSnapshots.Add(('pid={0}; owner={1}; image={2}; serviceState={3}; servicePid={4}' -f
          $processInfo.ProcessId, $processUser, ([string]$processInfo.ExecutablePath).Replace($root, '[TEST_ROOT]'),
          $serviceDuringStart.State, $serviceDuringStart.ProcessId))
      }
    }
    Start-Sleep -Milliseconds 250
  }
  if ($startJob.State -notin @('Completed', 'Failed', 'Stopped')) {
    Stop-Job -Job $startJob -ErrorAction SilentlyContinue
    throw 'SCM service start request exceeded the bounded diagnostic wait.'
  }
  $startResult = @(Receive-Job -Job $startJob -ErrorAction SilentlyContinue | Where-Object { $_ -is [pscustomobject] }) | Select-Object -Last 1
  Remove-Job -Job $startJob -Force -ErrorAction SilentlyContinue
  $remainingStartEvents = if ($script:startEventRegistered) { @(Get-Event -SourceIdentifier $script:startEventSource -ErrorAction SilentlyContinue) } else { @() }
  foreach ($startEvent in $remainingStartEvents) {
    $newProcessEvent = $startEvent.SourceEventArgs.NewEvent
    $script:startProcessSnapshots.Add(('processStart name={0}; pid={1}; parentPid={2}; owner=not captured during active poll; image=not captured during active poll' -f
      $newProcessEvent.ProcessName, $newProcessEvent.ProcessID, $newProcessEvent.ParentProcessID))
    Remove-Event -EventIdentifier $startEvent.EventIdentifier -ErrorAction SilentlyContinue
  }
  Unregister-Event -SourceIdentifier $script:startEventSource -ErrorAction SilentlyContinue
  $script:startEventRegistered = $false
  foreach ($snapshot in $script:startProcessSnapshots) { Write-Evidence ('Service process observed during start: ' + $snapshot) }
  if (-not $startResult -or -not $startResult.Succeeded) {
    $startFailure = if ($startResult) { ($startResult.Type + ': ' + $startResult.Message).Replace($root, '[TEST_ROOT]').Replace($syntheticSecret, '[REDACTED]') } else { 'SCM start job returned no structured result.' }
    throw $startFailure
  }
  $service = Wait-ServiceState 'Running' 30
  $serviceProcess = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f [int]$service.ProcessId) -ErrorAction SilentlyContinue
  if (-not $serviceProcess) { throw 'SCM reported Running without a queryable service process.' }
  $serviceOwner = Invoke-CimMethod -InputObject $serviceProcess -MethodName GetOwner -ErrorAction Stop
  $ownerName = if ($serviceOwner.Domain) { $serviceOwner.Domain + '\' + $serviceOwner.User } else { $serviceOwner.User }
  Write-Evidence ("Installed process identity: pid={0}; owner={1}; image={2}" -f $service.ProcessId, $ownerName, $serviceProcess.ExecutablePath.Replace($root, '[TEST_ROOT]'))
  if ($ownerName -cne $serviceAccount) { throw 'Running service process owner did not match the configured virtual service identity.' }
  Write-Evidence 'Installed service started; provisioning startup also validates the service SID in the actual process token before creating its pipe.'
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
  if (-not (Test-Path -LiteralPath $journalSentinel) -or -not (Test-Path -LiteralPath $backupSentinel)) {
    throw 'Service removal did not preserve journal/backup sentinel data.'
  }
  Write-Evidence 'Actual installer removal deleted service registration/configuration and preserved journal and backup sentinel files.'
} catch {
  $failureMessage = ('FAILURE during ' + $stage + ': ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message)
  $failureMessage = $failureMessage.Replace($syntheticSecret, '[REDACTED]')
  Write-Evidence $failureMessage
  $stackMessage = ([string]$_.ScriptStackTrace).Replace($syntheticSecret, '[REDACTED]')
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
      foreach ($startupItem in $script:startupDiagnostics) {
        $safeStartupItem = $startupItem.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
        Write-Output ('::notice title=Pre-start SCM evidence::' + $safeStartupItem)
      }
      try {
        $baseDll = Join-Path $pythonBasePrefix 'python311.dll'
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
      $observedProcesses = ('observerWasRegistered={0}; observerError={1}; {2}' -f $script:startEventWasRegistered, $script:startEventError,
        $(if ($script:startProcessSnapshots.Count -gt 0) { $script:startProcessSnapshots -join ' | ' } else { 'no service-runtime process was observed during the SCM start request' }))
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
      $exceptionAnnotation = ($exceptionDetails -join ' -> ').Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Output ('::error title=Service start exception chain::' + $exceptionAnnotation)
      $serviceDiagnostics = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction SilentlyContinue
      if ($serviceDiagnostics) {
        $serviceStatus = 'SCM snapshot: State={0}; StartName={1}; ProcessId={2}; ExitCode={3}; ServiceSpecificExitCode={4}' -f `
          $serviceDiagnostics.State, $serviceDiagnostics.StartName, $serviceDiagnostics.ProcessId,
          $serviceDiagnostics.ExitCode, $serviceDiagnostics.ServiceSpecificExitCode
        Write-Output ('::error title=Installed service SCM state::' + $serviceStatus)
        $serviceSecurity = @(& sc.exe sdshow $serviceName 2>&1) -join '; '
        $serviceSecurity = $serviceSecurity.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
        Write-Output ('::error title=Installed service security descriptor::' + $serviceSecurity)
      }
      $eventDetails = @()
      foreach ($logName in @('System', 'Application', 'Microsoft-Windows-CodeIntegrity/Operational',
          'Microsoft-Windows-AppLocker/EXE and DLL', 'Microsoft-Windows-User Profile Service/Operational')) {
        $events = @(Get-WinEvent -FilterHashtable @{ LogName = $logName; StartTime = $runStartedAt } -ErrorAction SilentlyContinue |
          Where-Object {
            ($_.ProviderName -match 'Service Control Manager' -and ($_.Id -in @(7000, 7009, 7011, 7023, 7031, 7034, 7038, 7041) -or ($_.Message -and $_.Message.Contains($serviceName)))) -or
            ($_.ProviderName -match 'Python|User Profiles|CodeIntegrity|AppLocker|Application Error|Windows Error Reporting|.NET Runtime' -and ($_.Level -le 3 -or $_.Id -in @(1500, 1509, 1511, 1515, 1530, 1534, 3033, 3077, 8004))) -or
            ($_.Message -and ($_.Message.Contains($serviceName) -or $_.Message.Contains($serviceImage) -or $_.Message.Contains('pythonservice.exe') -or $_.Message.Contains('python311.dll')))
          } | Sort-Object TimeCreated -Descending | Select-Object -First 20)
        foreach ($event in $events) {
          $message = ([string]$event.Message).Replace($syntheticSecret, '[REDACTED]').Replace($root, '[TEST_ROOT]')
          if ($message.Length -gt 500) { $message = $message.Substring(0, 500) }
          $eventDetails += ('{0} {1} EventID={2}: {3}' -f $logName, $event.ProviderName, $event.Id, $message)
        }
      }
      if ($eventDetails.Count -gt 0) {
        $eventAnnotation = ($eventDetails -join ' | ').Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
        Write-Output ('::error title=Installed service start event details::' + $eventAnnotation)
      } else {
        Write-Evidence 'No matching SCM/Python Application or System events were present for the failed service start.'
      }
    } catch {
      Write-Evidence 'Windows event-log diagnostics could not be read.'
    }
  }
  $annotationMessage = $failureMessage.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
  Write-Output ('::error title=Installed provisioning service failure::' + $annotationMessage)
  throw
} finally {
  if ($script:startEventRegistered) {
    Unregister-Event -SourceIdentifier $script:startEventSource -ErrorAction SilentlyContinue
    $script:startEventRegistered = $false
  }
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
