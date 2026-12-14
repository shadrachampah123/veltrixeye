[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$BridgeDirectory,
  [Parameter(Mandatory = $true)][string]$ConfigFile,
  [string]$JournalDirectory,
  [string]$CertificateDirectory,
  [string]$TerminalDirectory,
  [Parameter(Mandatory = $true)][string]$PythonExecutable,
  [string]$ServiceAccount = 'NT SERVICE\VeltrixEyeMT5Bridge'
)
$ErrorActionPreference = 'Stop'
$serviceName = 'VeltrixEyeMT5Bridge'
$script:AclSnapshots = [Collections.Generic.List[object]]::new()
Import-Module (Join-Path $PSScriptRoot 'BridgeValidation.psm1') -Force

function Assert-Administrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this installer from an elevated PowerShell session.'
  }
}
function Invoke-Icacls([string]$Path, [string[]]$Arguments) {
  & icacls.exe $Path @Arguments | Out-Host
  if ($LASTEXITCODE -ne 0) { throw 'icacls failed for a protected bridge path.' }
}
function Save-DeploymentAcl([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  $items = @($item)
  if ($item.PSIsContainer) { $items += @(Get-ChildItem -LiteralPath $Path -Force -Recurse -ErrorAction Stop) }
  foreach ($entry in $items) {
    if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw 'Protected deployment paths may not contain reparse points.'
    }
    $script:AclSnapshots.Add([pscustomobject]@{ Path = $entry.FullName; Acl = Get-Acl -LiteralPath $entry.FullName })
  }
}
function Restore-DeploymentAcls {
  $failures = @()
  for ($index = $script:AclSnapshots.Count - 1; $index -ge 0; $index--) {
    try { Set-Acl -LiteralPath $script:AclSnapshots[$index].Path -AclObject $script:AclSnapshots[$index].Acl -ErrorAction Stop }
    catch { $failures += $script:AclSnapshots[$index].Path }
  }
  return ,$failures
}

Assert-Administrator
if (-not (Test-BridgeServiceAccount $ServiceAccount)) {
  throw 'Use NT SERVICE\VeltrixEyeMT5Bridge or a dedicated domain gMSA (DOMAIN\account$).'
}
foreach ($path in @($BridgeDirectory, $ConfigFile, $PythonExecutable)) {
  if (-not (Test-Path -LiteralPath $path)) { throw "Required deployment path does not exist: $path" }
}
$pythonScriptsDirectory = Split-Path -Parent $PythonExecutable
if ((Split-Path -Leaf $pythonScriptsDirectory) -ine 'Scripts' -or (Split-Path -Leaf $PythonExecutable) -ine 'python.exe') {
  throw 'Use a dedicated Windows virtual environment with its Python executable under Scripts\python.exe.'
}
$pythonEnvironmentDirectory = Split-Path -Parent $pythonScriptsDirectory
$runtimeResolver = Join-Path $PSScriptRoot 'Resolve-PythonRuntime.py'
if (-not (Test-Path -LiteralPath $runtimeResolver -PathType Leaf)) {
  throw 'Python runtime resolver is missing; no service was installed.'
}
$runtimeOutput = @(& $PythonExecutable $runtimeResolver 2>&1 | ForEach-Object { [string]$_ })
$runtimeExitCode = $LASTEXITCODE
if ($runtimeExitCode -ne 0) {
  $runtimeDiagnostic = ($runtimeOutput -join '; ')
  throw ('Selected Python runtime validation failed; no alternate installation will be used: ' + $runtimeDiagnostic)
}
try {
  $pythonRuntime = ($runtimeOutput -join "`n") | ConvertFrom-Json -ErrorAction Stop
  $pythonBasePrefix = [IO.Path]::GetFullPath([string]$pythonRuntime.base_prefix)
  $pythonRuntimeDll = [IO.Path]::GetFullPath([string]$pythonRuntime.python_dll)
  $expectedPythonDll = [IO.Path]::GetFullPath((Join-Path $pythonBasePrefix ('python' + ([string]$pythonRuntime.python_version).Replace('.', '') + '.dll')))
  if ($pythonRuntimeDll -ine $expectedPythonDll -or -not (Test-Path -LiteralPath $pythonRuntimeDll -PathType Leaf)) {
    throw 'Resolved Python DLL does not match the selected interpreter base_prefix.'
  }
} catch {
  throw ('Selected Python runtime layout is invalid; no alternate installation will be used: ' + $_.Exception.Message)
}
foreach ($file in @('bridge.py', 'service_runtime.py', 'windows_service.py', 'journal_backup.py', 'provision_credential.py', 'credential_provisioning.py')) {
  if (-not (Test-Path -LiteralPath (Join-Path $BridgeDirectory $file))) { throw "Bridge package is incomplete: $file" }
}
try {
  $config = Get-Content -LiteralPath $ConfigFile -Raw | ConvertFrom-Json -ErrorAction Stop
  $modeProperty = $config.PSObject.Properties['BRIDGE_STARTUP_MODE']
  $startupMode = if ($null -eq $modeProperty) { 'execution' } else { $modeProperty.Value }
  if ($startupMode -ceq 'provisioning-only') {
    Assert-BridgeProvisioningOnlyConfig $config
    $requiredDeploymentPaths = @()
    $deploymentRoots = @($BridgeDirectory, $pythonEnvironmentDirectory)
    & $PythonExecutable -c 'import sys; sys.path.insert(0, sys.argv[1]); import win32cred, win32serviceutil; from credential_provisioning import CredentialProvisioningServer' $BridgeDirectory
    if ($LASTEXITCODE -ne 0) { throw 'Provisioning-only Windows dependencies failed import preflight.' }
  } elseif ($startupMode -ceq 'execution') {
    Assert-BridgeConfig $config
    $requiredDeploymentPaths = @($JournalDirectory, $CertificateDirectory, $TerminalDirectory)
    foreach ($path in $requiredDeploymentPaths) {
      if (-not $path -or -not (Test-Path -LiteralPath $path)) { throw 'Required execution deployment path does not exist.' }
    }
    foreach ($file in @($config.MT5_TERMINAL_PATH, $config.BRIDGE_TLS_CERT, $config.BRIDGE_TLS_KEY, $config.BRIDGE_CLIENT_CA)) {
      if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Configured terminal/certificate file is missing.' }
    }
    $deploymentRoots = @($BridgeDirectory, $JournalDirectory, $CertificateDirectory, $pythonEnvironmentDirectory) | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) }
    if ([IO.Path]::GetFullPath((Split-Path -Parent $config.BRIDGE_DATABASE_PATH)).TrimEnd('\') -ine [IO.Path]::GetFullPath($JournalDirectory).TrimEnd('\')) {
      throw 'Journal directory does not match BRIDGE_DATABASE_PATH parent.'
    }
    foreach ($file in @($config.BRIDGE_TLS_CERT, $config.BRIDGE_TLS_KEY, $config.BRIDGE_CLIENT_CA)) {
      if ([IO.Path]::GetFullPath((Split-Path -Parent $file)).TrimEnd('\') -ine [IO.Path]::GetFullPath($CertificateDirectory).TrimEnd('\')) {
        throw 'Certificate paths must be directly inside CertificateDirectory.'
      }
    }
    if ([IO.Path]::GetFullPath((Split-Path -Parent $config.MT5_TERMINAL_PATH)).TrimEnd('\') -ine [IO.Path]::GetFullPath($TerminalDirectory).TrimEnd('\')) {
      throw 'Configured terminal executable must be directly inside TerminalDirectory.'
    }
    & $PythonExecutable -c 'import MetaTrader5, win32cred, win32serviceutil; from cryptography.hazmat.primitives.ciphers.aead import AESGCM'
    if ($LASTEXITCODE -ne 0) { throw 'Required Windows bridge dependencies failed import preflight; terminal was not initialized.' }
  } else {
    throw 'BRIDGE_STARTUP_MODE must be execution or provisioning-only.'
  }
  if ($config.BRIDGE_SERVICE_ACCOUNT -cne $ServiceAccount) {
    throw 'Config BRIDGE_SERVICE_ACCOUNT must exactly match the requested SCM service account.'
  }
  $normalize = { param([string]$Path) [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) }
  $deploymentRoots = @($deploymentRoots | ForEach-Object { & $normalize $_ })
  for ($i = 0; $i -lt $deploymentRoots.Count; $i++) {
    for ($j = $i + 1; $j -lt $deploymentRoots.Count; $j++) {
      $left = $deploymentRoots[$i].TrimEnd('\') + '\'
      $right = $deploymentRoots[$j].TrimEnd('\') + '\'
      if ($deploymentRoots[$i] -ieq $deploymentRoots[$j] -or $left.StartsWith($right, [StringComparison]::OrdinalIgnoreCase) -or
          $right.StartsWith($left, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Bridge and virtual-environment roots must be separate dedicated deployment roots.'
      }
    }
  }
} catch {
  throw 'Bridge configuration is invalid or unsafe; no service was installed.'
}
$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($existing) { throw 'Service already exists; stop/remove it explicitly before reinstalling.' }
$parametersPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\VeltrixEyeMT5Bridge\Parameters'

try {
  Push-Location $BridgeDirectory
  try {
    & $PythonExecutable windows_service.py --startup auto install
    if ($LASTEXITCODE -ne 0) { throw 'pywin32 service installation failed.' }
  } finally { Pop-Location }

  $serviceConfigArguments = @('config', $serviceName, 'obj=', $ServiceAccount)
  # Virtual service identities have no password; sending an explicit empty
  # password makes SCM reject the valid NT SERVICE\<service> account (1057).
  if ($ServiceAccount -cne "NT SERVICE\$serviceName") {
    $serviceConfigArguments += @('password=', '')
  }
  $serviceConfigArguments += @('start=', 'delayed-auto')
  $serviceConfigOutput = @(& sc.exe @serviceConfigArguments 2>&1)
  $serviceConfigExitCode = $LASTEXITCODE
  $serviceConfigOutput | ForEach-Object { Write-Output $_ }
  if ($serviceConfigExitCode -ne 0) {
    if ($env:VELTRIXEYE_INSTALLER_DIAGNOSTICS -eq '1') {
      $safeOutput = ($serviceConfigOutput | ForEach-Object { [string]$_ }) -join '; '
      $safeOutput = $safeOutput.Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
      Write-Output ('::error title=SCM service account configuration diagnostic::sc.exe exit code ' + $serviceConfigExitCode + '; ' + $safeOutput)
    }
    throw 'SCM service account configuration failed.'
  }
  & sc.exe sidtype $serviceName unrestricted | Out-Host
  if ($LASTEXITCODE -ne 0) { throw 'Could not enable the service SID.' }
  & sc.exe failure $serviceName reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Host
  if ($LASTEXITCODE -ne 0) { throw 'SCM recovery actions could not be configured.' }
  & sc.exe failureflag $serviceName 1 | Out-Host
  if ($LASTEXITCODE -ne 0) { throw 'SCM failure flag could not be configured.' }

  New-Item -Path $parametersPath -Force | Out-Null
  New-ItemProperty -Path $parametersPath -Name ConfigFile -Value (Resolve-Path -LiteralPath $ConfigFile).Path `
    -PropertyType String -Force | Out-Null
  # SCM reads a per-service Environment REG_MULTI_SZ when creating the service
  # process. Keep this process-local and minimal: do not change machine PATH.
  # The DLL directory comes only from the selected interpreter's sys.base_prefix.
  $serviceRegistryPath = "HKLM:\SYSTEM\CurrentControlSet\Services\$serviceName"
  $servicePathEntry = 'PATH=' + $pythonBasePrefix
  New-ItemProperty -Path $serviceRegistryPath -Name Environment -Value @($servicePathEntry) `
    -PropertyType MultiString -Force | Out-Null
  $serviceSid = "NT SERVICE\$serviceName"
  $protectedDirectories = @($BridgeDirectory, $pythonEnvironmentDirectory)
  if ($startupMode -ceq 'execution') {
    $terminalLockDirectory = Join-Path $env:ProgramData 'VeltrixEye\locks'
    New-Item -ItemType Directory -Path $terminalLockDirectory -Force | Out-Null
    $protectedDirectories += @($JournalDirectory, $CertificateDirectory, $terminalLockDirectory)
  }
  $script:AclSnapshots.Clear()
  foreach ($pathToProtect in @($protectedDirectories + @($ConfigFile))) { Save-DeploymentAcl $pathToProtect }
  foreach ($directoryToReset in $protectedDirectories) { Invoke-Icacls $directoryToReset @('/reset', '/T') }
  Invoke-Icacls $ConfigFile @('/reset')
  Invoke-Icacls $BridgeDirectory @('/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "${serviceSid}:(OI)(CI)RX", '/T')
  Invoke-Icacls $pythonEnvironmentDirectory @('/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "${serviceSid}:(OI)(CI)RX", '/T')
  # OI/CI-only ACEs on files can be inherit-only. Add a non-inheriting RX ACE
  # recursively so the virtual service identity has effective rights on files
  # as well as directories. Execution-mode journal/lock files retain Modify;
  # runtime, bridge, and certificate files receive only ReadAndExecute.
  foreach ($directoryToProtect in $protectedDirectories) {
    $fileRights = 'RX'
    if ($startupMode -ceq 'execution' -and ($directoryToProtect -ceq $JournalDirectory -or $directoryToProtect -ceq $terminalLockDirectory)) {
      $fileRights = 'M'
    }
    Invoke-Icacls $directoryToProtect @('/grant', '*S-1-5-32-544:F', '*S-1-5-18:F', "${serviceSid}:$fileRights", '/T')
  }
  Invoke-Icacls $ConfigFile @('/inheritance:r', '/grant:r', '*S-1-5-32-544:F', '*S-1-5-18:F', "${serviceSid}:R")
  if ($startupMode -ceq 'execution') {
    Invoke-Icacls $terminalLockDirectory @('/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "${serviceSid}:(OI)(CI)M")
    Invoke-Icacls $JournalDirectory @('/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "${serviceSid}:(OI)(CI)M", '/T')
    Invoke-Icacls $CertificateDirectory @('/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', "${serviceSid}:(OI)(CI)RX", '/T')
  }
} catch {
  if ($env:VELTRIXEYE_INSTALLER_DIAGNOSTICS -eq '1') {
    $failedRecord = $_
    $failedLine = [string]$failedRecord.InvocationInfo.Line
    $failedLine = $failedLine.Trim().Replace('%', '%25').Replace("`r", '%0D').Replace("`n", '%0A')
    $diagnostic = 'Install rollback began after ' + $failedRecord.Exception.GetType().Name +
      ' at Install-BridgeService.ps1:' + $failedRecord.InvocationInfo.ScriptLineNumber +
      '; source line: ' + $failedLine
    Write-Output ('::error title=Bridge installer rollback diagnostic::' + $diagnostic)
  }
  $aclRollbackFailures = Restore-DeploymentAcls
  # This service name was confirmed absent before installation. If pywin32
  # partially registered it before failing, remove that partial registration.
  $rollbackFailed = $false
  $registered = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
  if ($registered) {
    Push-Location $BridgeDirectory
    try {
      & $PythonExecutable windows_service.py remove | Out-Null
      if ($LASTEXITCODE -ne 0) { $rollbackFailed = $true }
    } catch { $rollbackFailed = $true }
    finally { Pop-Location }
    $registered = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if ($registered) {
      & sc.exe delete $serviceName | Out-Null
      if ($LASTEXITCODE -ne 0) { $rollbackFailed = $true }
      $registered = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    }
  }
  if (-not $registered) {
    Remove-Item -Path $parametersPath -Recurse -Force -ErrorAction SilentlyContinue
  } else {
    $rollbackFailed = $true
  }
  if ($rollbackFailed -or $aclRollbackFailures.Count -gt 0) {
    throw ('Bridge service installation failed and rollback was incomplete; inspect SCM registration and restore ACL paths: ' + ($aclRollbackFailures -join ', '))
  }
  throw 'Bridge service installation failed; SCM, registry configuration and deployment ACL changes were rolled back.'
}
Write-Output 'Service installed with restricted ACLs and SCM recovery. It is not started and no firewall rule was created; validate the exact service identity, Credential Manager access, certificates and network policy first.'
