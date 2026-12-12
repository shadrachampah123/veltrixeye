$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'BridgeValidation.psm1') -Force

function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "Assertion failed: $Message" }
}
function Assert-Throws([scriptblock]$Action, [string]$Message) {
  $threw = $false
  try { & $Action } catch { $threw = $true }
  Assert-True $threw $Message
}

Assert-True (Test-BridgeServiceAccount 'NT SERVICE\VeltrixEyeMT5Bridge') 'virtual service identity is accepted'
Assert-True (Test-BridgeServiceAccount 'EXAMPLE\mt5bridge$') 'standard single-backslash domain gMSA identity is accepted'
foreach ($account in @('LocalSystem', 'NT AUTHORITY\SYSTEM', 'EXAMPLE\ordinary-user', 'EXAMPLE\user password', 'EXAMPLE\\mt5bridge$', '\\EXAMPLE\mt5bridge$', 'EXAMPLE\mt5bridge$$')) {
  Assert-True (-not (Test-BridgeServiceAccount $account)) "unsafe service account rejected: $account"
}

$validationModule = Get-Module BridgeValidation
& $validationModule {
  $script:ApprovedExnessDemoBindings = @([pscustomobject]@{ Broker = 'Fixture Broker'; Server = 'Fixture Demo Server' })
}
Assert-True (Test-BridgeApprovedDemoBinding 'Fixture Broker' 'Fixture Demo Server') 'exact test-only identity pair accepted'
Assert-True (-not (Test-BridgeApprovedDemoBinding 'Fixture Broker extra' 'Fixture Demo Server')) 'broker substring mismatch rejected'
Assert-True (-not (Test-BridgeApprovedDemoBinding 'Fixture Broker' 'Fixture Demo Server extra')) 'server substring mismatch rejected'
& $validationModule { $script:ApprovedExnessDemoBindings = @() }
Assert-True (-not (Test-BridgeApprovedDemoBinding 'Exness Demo' 'Unverified Demo Server')) 'unverified Exness-looking identity remains blocked'

Assert-True (Test-BridgeBindAddress '127.0.0.1' $false) 'loopback bind allowed by default'
Assert-True (Test-BridgeBindAddress '10.20.0.15' $true) 'explicit private bind allowed'
Assert-True (-not (Test-BridgeBindAddress '10.20.0.15' $false)) 'private bind requires explicit approval'
Assert-True (-not (Test-BridgeBindAddress '0.0.0.0' $true)) 'wildcard bind rejected'
Assert-True (Test-BridgeRemoteAddress '10.20.0.0/24') 'private network allowlist accepted'
Assert-True (-not (Test-BridgeRemoteAddress 'Any')) 'Any rejected'
Assert-True (-not (Test-BridgeRemoteAddress '8.8.8.8')) 'public address rejected'
Assert-True (-not (Test-BridgeRemoteAddress '10.20.0.0/7')) 'allowlist wider than RFC1918 rejected'

$config = [pscustomobject]@{
  BRIDGE_ACCOUNT_REF = '12345678'; BRIDGE_BROKER = 'Fixture Broker'; BRIDGE_SERVER = 'Fixture Demo Server'
  BRIDGE_DATABASE_PATH = 'D:\VeltrixEye\journal\bridge.sqlite3'
  BRIDGE_TLS_CERT = 'D:\VeltrixEye\certs\server.pem'
  BRIDGE_TLS_KEY = 'D:\VeltrixEye\certs\server-key.pem'
  BRIDGE_CLIENT_CA = 'D:\VeltrixEye\certs\client-ca.pem'
  MT5_TERMINAL_PATH = 'C:\Program Files\MetaTrader 5\terminal64.exe'
  MT5_CREDENTIAL_TARGET = 'VeltrixEye/MT5/DemoPassword'; MT5_LOGIN = '12345678'
  BRIDGE_BACKUP_CREDENTIAL_TARGET = 'VeltrixEye/Backup/AES256'
  BRIDGE_SERVICE_ACCOUNT = 'NT SERVICE\VeltrixEyeMT5Bridge'
  BRIDGE_HOST = '127.0.0.1'; BRIDGE_PORT = '9443'; BRIDGE_MUTATIONS_ENABLED = 'false'
}
& $validationModule {
  $script:ApprovedExnessDemoBindings = @([pscustomobject]@{ Broker = 'Fixture Broker'; Server = 'Fixture Demo Server' })
}
Assert-BridgeConfig $config
$config | Add-Member -NotePropertyName BRIDGE_PERMIT_CREDENTIAL_TARGET -NotePropertyValue 'VeltrixEye/Backup/AES256' -Force
Assert-Throws { Assert-BridgeConfig $config } 'duplicate Credential Manager targets rejected'
$config.BRIDGE_PERMIT_CREDENTIAL_TARGET = 'VeltrixEye/Permit/AES256'
Assert-BridgeConfig $config
$config.BRIDGE_MUTATIONS_ENABLED = 'true'
Assert-Throws { Assert-BridgeConfig $config } 'mutation-enabled install configuration rejected'
$config.BRIDGE_MUTATIONS_ENABLED = 'false'
$config.BRIDGE_HOST = '0.0.0.0'
Assert-Throws { Assert-BridgeConfig $config } 'wildcard configuration rejected'
$config.BRIDGE_HOST = '127.0.0.1'
$config.BRIDGE_PORT = '9444'
Assert-BridgeConfig $config
Assert-BridgeFirewallInputs -RemoteAddress @('10.20.0.0/24') -LocalAddress $config.BRIDGE_HOST -Port ([int]$config.BRIDGE_PORT)
Assert-BridgeFirewallListenerMatch $config $config.BRIDGE_HOST ([int]$config.BRIDGE_PORT)
Assert-Throws { Assert-BridgeFirewallListenerMatch $config $config.BRIDGE_HOST 9443 } 'listener port mismatch rejected'
Assert-Throws { Assert-BridgeFirewallListenerMatch $config '127.0.0.2' ([int]$config.BRIDGE_PORT) } 'listener address mismatch rejected'
& $validationModule { $script:ApprovedExnessDemoBindings = @() }
Assert-Throws { Assert-BridgeConfig $config } 'unverified broker/server configuration remains blocked'
$provisioningConfig = [pscustomobject]@{
  BRIDGE_STARTUP_MODE = 'provisioning-only'
  BRIDGE_SERVICE_ACCOUNT = 'NT SERVICE\VeltrixEyeMT5Bridge'
  BRIDGE_PROVISIONING_ONLY_TARGET = 'VeltrixEye/Verification/ci-synthetic'
  BRIDGE_MUTATIONS_ENABLED = 'false'
}
Assert-BridgeProvisioningOnlyConfig $provisioningConfig
$provisioningConfig | Add-Member -NotePropertyName BRIDGE_BROKER -NotePropertyValue 'Fixture Broker'
Assert-Throws { Assert-BridgeProvisioningOnlyConfig $provisioningConfig } 'provisioning-only mode rejects execution settings'
$provisioningConfig = [pscustomobject]@{
  BRIDGE_STARTUP_MODE = 'provisioning-only'
  BRIDGE_SERVICE_ACCOUNT = 'NT SERVICE\VeltrixEyeMT5Bridge'
  BRIDGE_PROVISIONING_ONLY_TARGET = 'VeltrixEye/MT5/RealPassword'
  BRIDGE_MUTATIONS_ENABLED = 'false'
}
Assert-Throws { Assert-BridgeProvisioningOnlyConfig $provisioningConfig } 'provisioning-only target outside verification namespace rejected'
Write-Output 'Bridge PowerShell validation checks passed.'
