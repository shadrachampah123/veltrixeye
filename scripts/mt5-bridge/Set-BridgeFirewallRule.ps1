[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string[]]$RemoteAddress,
  [Parameter(Mandatory = $true)][string]$ConfigFile
)
$ErrorActionPreference = 'Stop'
$ruleName = 'VeltrixEye MT5 Bridge mTLS allowlist'
$stableRuleId = 'VeltrixEyeMT5Bridge-mTLS-allowlist'
Import-Module (Join-Path $PSScriptRoot 'BridgeValidation.psm1') -Force

$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run elevated.' }
$service = Get-Service -Name 'VeltrixEyeMT5Bridge' -ErrorAction SilentlyContinue
if (-not $service) { throw 'Install the bridge service before configuring its firewall listener.' }
if ($service.Status -ne 'Stopped') { throw 'Stop the bridge service before deriving the listener firewall rule from its installed configuration.' }
$parametersPath = 'HKLM:\SYSTEM\CurrentControlSet\Services\VeltrixEyeMT5Bridge\Parameters'
$registeredConfig = (Get-ItemProperty -LiteralPath $parametersPath -Name ConfigFile -ErrorAction Stop).ConfigFile
$normalize = { param([string]$Path) [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) }
if ((& $normalize $registeredConfig) -ine (& $normalize $ConfigFile)) {
  throw 'ConfigFile must be the exact protected configuration registered for the bridge service.'
}
if (-not (Test-Path -LiteralPath $registeredConfig -PathType Leaf)) { throw 'Registered bridge service configuration is missing.' }
$config = Get-Content -LiteralPath $registeredConfig -Raw | ConvertFrom-Json -ErrorAction Stop
Assert-BridgeConfig $config
$LocalAddress = $config.BRIDGE_HOST
$Port = [int]$config.BRIDGE_PORT
Assert-BridgeFirewallInputs $RemoteAddress $LocalAddress $Port
Assert-BridgeFirewallListenerMatch $config $LocalAddress $Port
$profiles = Get-NetFirewallProfile -Profile Domain,Private
if ($profiles | Where-Object { $_.DefaultInboundAction -ne 'Block' }) {
  throw 'Domain and Private firewall profiles must default inbound traffic to Block.'
}

# Do not delete same-display-name rules because they may belong to an operator.
# Fail closed until an administrator reviews and removes any collision.
$collisions = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -ne $stableRuleId }
if ($collisions) { throw 'A same-display-name firewall rule exists with a different identity; review it manually before proceeding.' }

$existing = Get-NetFirewallRule -Name $stableRuleId -ErrorAction SilentlyContinue
if ($existing) {
  Set-NetFirewallRule -Name $stableRuleId -DisplayName $ruleName -Direction Inbound -Action Allow `
    -Protocol TCP -LocalPort $Port -LocalAddress $LocalAddress -RemoteAddress $RemoteAddress `
    -Profile Domain,Private -Enabled True -Description 'VeltrixEye bridge; private API allowlist only; mTLS remains mandatory.' | Out-Null
} else {
  New-NetFirewallRule -Name $stableRuleId -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP `
    -LocalPort $Port -LocalAddress $LocalAddress -RemoteAddress $RemoteAddress -Profile Domain,Private `
    -Enabled True -Description 'VeltrixEye bridge; private API allowlist only; mTLS remains mandatory.' | Out-Null
}

Write-Output "Installed private-only inbound allowlist on TCP $Port. Verify effective Windows Firewall and cloud security-group rules independently."
