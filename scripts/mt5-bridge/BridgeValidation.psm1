Set-StrictMode -Version Latest

# Deliberately empty until operators verify the exact account-company/server
# pair from an authorized demo terminal. Do not populate from substring checks
# or unverified fixture values.
$script:ApprovedExnessDemoBindings = @()

function ConvertTo-StrictIPv4Address([string]$Value) {
  if ($Value -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { return $null }
  $parts = $Value.Split('.')
  $octets = New-Object byte[] 4
  for ($index = 0; $index -lt 4; $index++) {
    $number = 0
    if (-not [int]::TryParse($parts[$index], [ref]$number) -or $number -lt 0 -or $number -gt 255) { return $null }
    $octets[$index] = [byte]$number
  }
  return ,([System.Net.IPAddress]::new($octets))
}

function Test-BridgeServiceAccount([string]$Account) {
  if ($Account -ceq 'NT SERVICE\VeltrixEyeMT5Bridge') { return $true }
  # The regex engine uses two source backslashes for one literal domain separator.
  return $Account -cmatch '^[A-Za-z0-9][A-Za-z0-9._-]*\\[A-Za-z0-9][A-Za-z0-9._-]*\$$'
}

function Test-BridgeApprovedDemoBinding([string]$Broker, [string]$Server) {
  if ([string]::IsNullOrWhiteSpace($Broker) -or [string]::IsNullOrWhiteSpace($Server)) { return $false }
  foreach ($binding in $script:ApprovedExnessDemoBindings) {
    if ($Broker -ceq $binding.Broker -and $Server -ceq $binding.Server) { return $true }
  }
  return $false
}

function Test-BridgePrivateIPv4([System.Net.IPAddress]$Address) {
  if ($null -eq $Address -or $Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { return $false }
  $bytes = $Address.GetAddressBytes()
  return (($bytes[0] -eq 10) -or
    ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or
    ($bytes[0] -eq 192 -and $bytes[1] -eq 168))
}

function Test-BridgeBindAddress([string]$HostAddress, [bool]$AllowPrivateBind = $false) {
  $address = ConvertTo-StrictIPv4Address $HostAddress
  if ($null -eq $address) { return $false }
  $bytes = $address.GetAddressBytes()
  if ($bytes[0] -eq 127) { return $true }
  return $AllowPrivateBind -and (Test-BridgePrivateIPv4 $address)
}

function Test-BridgeRemoteAddress([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value -in @('Any', '*')) { return $false }
  $parts = $Value.Split('/')
  if ($parts.Count -gt 2) { return $false }
  $address = ConvertTo-StrictIPv4Address $parts[0]
  if ($null -eq $address -or -not (Test-BridgePrivateIPv4 $address)) { return $false }
  $prefix = 32
  if ($parts.Count -eq 2 -and (-not [int]::TryParse($parts[1], [ref]$prefix))) { return $false }
  if ($prefix -lt 0 -or $prefix -gt 32) { return $false }
  $bytes = $address.GetAddressBytes()
  $minimumPrefix = if ($bytes[0] -eq 10) { 8 } elseif ($bytes[0] -eq 172) { 12 } else { 16 }
  return $prefix -ge $minimumPrefix
}

function Assert-BridgeConfig($Config) {
  if ($null -eq $Config) { throw 'Bridge configuration is required.' }
  $startupMode = $Config.PSObject.Properties['BRIDGE_STARTUP_MODE']
  if ($null -ne $startupMode -and ($startupMode.Value -isnot [string] -or $startupMode.Value -cne 'execution')) {
    throw 'Execution installer configuration must select execution mode or omit BRIDGE_STARTUP_MODE.'
  }
  foreach ($name in @('BRIDGE_ACCOUNT_REF', 'BRIDGE_BROKER', 'BRIDGE_SERVER', 'BRIDGE_DATABASE_PATH',
      'BRIDGE_TLS_CERT', 'BRIDGE_TLS_KEY', 'BRIDGE_CLIENT_CA', 'MT5_TERMINAL_PATH',
      'MT5_CREDENTIAL_TARGET', 'MT5_LOGIN', 'BRIDGE_HOST', 'BRIDGE_PORT', 'BRIDGE_SERVICE_ACCOUNT')) {
    $value = $Config.PSObject.Properties[$name]
    if ($null -eq $value -or $value.Value -isnot [string] -or [string]::IsNullOrWhiteSpace($value.Value)) {
      throw "Required bridge configuration value is missing or not a string: $name"
    }
  }
  if (-not (Test-BridgeServiceAccount $Config.BRIDGE_SERVICE_ACCOUNT)) {
    throw 'BRIDGE_SERVICE_ACCOUNT must be the bridge virtual service identity or a dedicated domain gMSA.'
  }
  $credentialTargets = @($Config.MT5_CREDENTIAL_TARGET)
  foreach ($optionalTargetName in @('BRIDGE_PERMIT_CREDENTIAL_TARGET', 'BRIDGE_BACKUP_CREDENTIAL_TARGET')) {
    $optionalTarget = $Config.PSObject.Properties[$optionalTargetName]
    if ($null -ne $optionalTarget) {
      if ($optionalTarget.Value -isnot [string] -or $optionalTarget.Value -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$') {
        throw "$optionalTargetName is not a valid Credential Manager target name."
      }
      $credentialTargets += $optionalTarget.Value
    }
  }
  foreach ($target in $credentialTargets) {
    if ($target -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$') { throw 'MT5_CREDENTIAL_TARGET is invalid.' }
  }
  if (@($credentialTargets | ForEach-Object { $_.ToLowerInvariant() } | Select-Object -Unique).Count -ne $credentialTargets.Count) {
    throw 'Credential Manager target names must be distinct.'
  }
  $login = $Config.MT5_LOGIN
  [long]$loginNumber = 0
  if ($login -notmatch '^[1-9][0-9]{0,18}$' -or -not [long]::TryParse($login, [ref]$loginNumber) -or
      $Config.BRIDGE_ACCOUNT_REF -cne $login) {
    throw 'MT5_LOGIN must be a positive signed 64-bit login matching BRIDGE_ACCOUNT_REF.'
  }
  if (-not (Test-BridgeApprovedDemoBinding $Config.BRIDGE_BROKER $Config.BRIDGE_SERVER)) {
    throw 'The exact Exness demo broker/server pair is blocked pending operator verification.'
  }
  $mutationSetting = $Config.PSObject.Properties['BRIDGE_MUTATIONS_ENABLED']
  if ($null -ne $mutationSetting -and ($mutationSetting.Value -isnot [string] -or $mutationSetting.Value -cne 'false')) {
    throw 'Install configuration must keep BRIDGE_MUTATIONS_ENABLED=false.'
  }
  $port = 0
  if ($Config.BRIDGE_PORT -notmatch '^[0-9]{1,5}$' -or
      -not [int]::TryParse($Config.BRIDGE_PORT, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
    throw 'BRIDGE_PORT must be a string containing a TCP port in 1..65535.'
  }
  $privateSetting = $Config.PSObject.Properties['BRIDGE_ALLOW_PRIVATE_BIND']
  if ($null -ne $privateSetting -and ($privateSetting.Value -isnot [string] -or
      $privateSetting.Value -cnotin @('true', 'false'))) {
    throw 'BRIDGE_ALLOW_PRIVATE_BIND must be the string true or false.'
  }
  $allowPrivate = $null -ne $privateSetting -and $privateSetting.Value -ceq 'true'
  if (-not (Test-BridgeBindAddress $Config.BRIDGE_HOST $allowPrivate)) {
    throw 'BRIDGE_HOST must be loopback or an explicitly approved RFC1918 IPv4 address.'
  }
}

function Assert-BridgeProvisioningOnlyConfig($Config) {
  if ($null -eq $Config) { throw 'Provisioning-only configuration is required.' }
  $allowedNames = @('BRIDGE_STARTUP_MODE', 'BRIDGE_SERVICE_ACCOUNT', 'BRIDGE_PROVISIONING_ONLY_TARGET', 'BRIDGE_MUTATIONS_ENABLED')
  foreach ($property in $Config.PSObject.Properties) {
    if ($property.Name -cnotin $allowedNames) { throw 'Provisioning-only configuration contains execution settings.' }
    if ($property.Value -isnot [string]) { throw 'Provisioning-only configuration values must be strings.' }
  }
  if ($Config.BRIDGE_STARTUP_MODE -cne 'provisioning-only') {
    throw 'Provisioning-only installer requires BRIDGE_STARTUP_MODE=provisioning-only.'
  }
  if (-not (Test-BridgeServiceAccount $Config.BRIDGE_SERVICE_ACCOUNT)) {
    throw 'BRIDGE_SERVICE_ACCOUNT must be the bridge virtual service identity or a dedicated domain gMSA.'
  }
  if ($Config.BRIDGE_PROVISIONING_ONLY_TARGET -cnotmatch '^VeltrixEye/Verification/[A-Za-z0-9._/-]{1,220}$') {
    throw 'BRIDGE_PROVISIONING_ONLY_TARGET must use the dedicated verification namespace.'
  }
  $mutations = $Config.PSObject.Properties['BRIDGE_MUTATIONS_ENABLED']
  if ($null -ne $mutations -and $mutations.Value -cne 'false') {
    throw 'Provisioning-only configuration must keep BRIDGE_MUTATIONS_ENABLED=false.'
  }
}

function Assert-BridgeFirewallInputs([string[]]$RemoteAddress, [string]$LocalAddress, [int]$Port) {
  if ($Port -lt 1 -or $Port -gt 65535) { throw 'Firewall port is invalid.' }
  if ($null -eq $RemoteAddress -or $RemoteAddress.Count -eq 0) { throw 'A non-empty private remote allowlist is mandatory.' }
  foreach ($address in $RemoteAddress) {
    if (-not (Test-BridgeRemoteAddress $address)) { throw 'Every remote allowlist entry must be a valid RFC1918 IPv4 address or subnet.' }
  }
  if (-not (Test-BridgeBindAddress $LocalAddress $true)) {
    throw 'LocalAddress must be a valid loopback or RFC1918 IPv4 address.'
  }
}

function Assert-BridgeFirewallListenerMatch($Config, [string]$LocalAddress, [int]$Port) {
  Assert-BridgeConfig $Config
  if ($Config.BRIDGE_HOST -cne $LocalAddress -or [int]$Config.BRIDGE_PORT -ne $Port) {
    throw 'Firewall local address and port must exactly match the validated service listener configuration.'
  }
}

Export-ModuleMember -Function ConvertTo-StrictIPv4Address, Test-BridgeServiceAccount, Test-BridgeApprovedDemoBinding,
  Test-BridgePrivateIPv4, Test-BridgeBindAddress, Test-BridgeRemoteAddress, Assert-BridgeConfig, Assert-BridgeProvisioningOnlyConfig, Assert-BridgeFirewallInputs,
  Assert-BridgeFirewallListenerMatch
