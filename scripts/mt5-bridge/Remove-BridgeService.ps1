[CmdletBinding()]
param([string]$PythonExecutable, [string]$BridgeDirectory)
$ErrorActionPreference = 'Stop'
$name = 'VeltrixEyeMT5Bridge'
$firewallRuleId = 'VeltrixEyeMT5Bridge-mTLS-allowlist'
$parametersPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\VeltrixEyeMT5Bridge\Parameters'
$failures = [Collections.Generic.List[string]]::new()

$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run elevated.' }

$service = Get-Service -Name $name -ErrorAction SilentlyContinue
if ($service) {
  if ($service.Status -ne 'Stopped') {
    try {
      Stop-Service -Name $name -Force -ErrorAction Stop
      (Get-Service -Name $name -ErrorAction Stop).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(90))
    } catch { $failures.Add('service_stop') }
  }
  $service = Get-Service -Name $name -ErrorAction SilentlyContinue
  if ($service -and $service.Status -eq 'Stopped') {
    $removedByPython = $false
    if ($PythonExecutable -and $BridgeDirectory -and (Test-Path -LiteralPath $PythonExecutable -PathType Leaf)
        -and (Test-Path -LiteralPath (Join-Path $BridgeDirectory 'windows_service.py') -PathType Leaf)) {
      try {
        Push-Location $BridgeDirectory
        try {
          & $PythonExecutable windows_service.py remove | Out-Host
          if ($LASTEXITCODE -eq 0) { $removedByPython = $true }
        } finally { Pop-Location }
      } catch { $removedByPython = $false }
    }
    if (-not $removedByPython -and (Get-Service -Name $name -ErrorAction SilentlyContinue)) {
      & sc.exe delete $name | Out-Host
      if ($LASTEXITCODE -ne 0 -and (Get-Service -Name $name -ErrorAction SilentlyContinue)) {
        $failures.Add('service_delete')
      }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while ((Get-Service -Name $name -ErrorAction SilentlyContinue) -and [DateTime]::UtcNow -lt $deadline) {
      Start-Sleep -Milliseconds 250
    }
    if (Get-Service -Name $name -ErrorAction SilentlyContinue) { $failures.Add('service_registration_verify_absent') }
  } elseif ($service) {
    $failures.Add('service_not_stopped')
  }
}

try {
  $rules = @(Get-NetFirewallRule -Name $firewallRuleId -ErrorAction SilentlyContinue)
  if ($rules.Count -gt 0) { Remove-NetFirewallRule -Name $firewallRuleId -ErrorAction Stop }
  if (Get-NetFirewallRule -Name $firewallRuleId -ErrorAction SilentlyContinue) {
    $failures.Add('firewall_rule_verify_absent')
  }
} catch { $failures.Add('firewall_rule_cleanup') }

try {
  if (Get-Service -Name $name -ErrorAction SilentlyContinue) {
    $failures.Add('service_parameters_deferred_service_present')
  } else {
    if (Test-Path -LiteralPath $parametersPath) {
      Remove-Item -LiteralPath $parametersPath -Recurse -Force -ErrorAction Stop
    }
    if (Test-Path -LiteralPath $parametersPath) { $failures.Add('service_parameters_verify_absent') }
  }
} catch { $failures.Add('service_parameters_cleanup') }

if ($failures.Count -gt 0) {
  throw ('Bridge removal was incomplete; verify: ' + (($failures | Select-Object -Unique) -join ', '))
}
Write-Output 'Service registration, owned firewall rule, and service parameters are absent. Repeated removal is safe; journal and encrypted backups were intentionally preserved.'
