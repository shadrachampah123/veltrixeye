# Windows MT5 Bridge — implementation and deployment boundary

**Status:** code now includes a Windows SCM host, restricted-bind validation, service/firewall scripts, and encrypted journal backup/restore. These are code-level implementations with isolated mocks; no Windows VPS/SCM installation, service-account Credential Manager access, effective firewall policy, certificate rotation, or Exness terminal has been validated. CI passing is not production approval. Broker mutations and API bridge configuration remain disabled by default; do not enable automation, deploy a VPS, or connect Exness on the strength of code tests alone.

## Architecture and contracts inspected

The existing execution path is intentionally split:

1. M10 transport contracts in `packages/contracts/src/execution-transport.ts`
   and the offline Gate 9 MT5 wire contracts in
   `packages/contracts/src/mt5-bridge-protocol.ts`.
2. Existing safety path: `execution/intake.ts` → `evaluateExecutionGates()` in
   `execution/gates.ts` (all 18 ordered gates, fail-closed) → existing execution
   authorization in `execution/authorization.ts` / B1.
3. Existing provider boundary: `execution/submit-boundary.ts` (B2) commits a
   Gate 9 `ProviderMutationLedger` reservation, consumes its one-use barrier,
   then calls the provider. Unknown results remain `uncertain`; no retry is
   permitted. Paper execution remains on the separate paper-engine path.
4. The API production composition remains disconnected by default. With explicit server-only configuration, it can instantiate the HTTPS/mTLS adapter and server-side signer; bridge health, account, symbol, order, and position calls still pass through the existing MT5 provider and B1/B2/Gate 9 boundaries. Read access and submit permission have independent pins. No frontend route receives bridge credentials or signing material.

The separate Windows process is `services/mt5-bridge/bridge.py`. It accepts
strict JSON requests over **mutual TLS only**, validates the Gate 9 protocol
identity/version/account binding, talks to a terminal adapter, and has its own
SQLite at-most-once mutation journal. Its `MetaTrader5Terminal` imports the
Windows MetaTrader5 Python package only on Windows. CI uses `MockTerminal` and
never installs/imports the broker package.

### Communication surface

Base URL is `https://<bridge-host>:9443/v1`; the server requires a trusted API
client certificate and a client certificate signed by `BRIDGE_CLIENT_CA`.
There is no plaintext listener or optional insecure mode. TLS minimum is 1.2.

| Verb/path | Purpose |
|---|---|
| `POST /handshake` | Gate 9 `veltrixeye.mt5-bridge` identity/version, demo binding, requested capability negotiation |
| `GET /health` | Terminal authentication/connectivity health and configured account reference |
| `GET /account` | Balance/equity/currency and account/server identity (no credential values) |
| `GET /symbols/{symbol}` | Broker quote and instrument sizing metadata |
| `GET /orders`, `GET /positions` | Read-only broker state |
| `GET /reconciliation/snapshot` | Read-only orders/positions snapshot; no repair or automatic retry |
| `GET /mutations/{clientOrderId}` | Read-only, mTLS-protected durable journal lookup; returns the recorded result/ticket without requiring a live terminal |
| `POST /orders` | Market order with mandatory SL/TP; signed mutation capability required |
| `PATCH /positions/{ticket}/protection` | Modify SL/TP; signed mutation capability required |
| `DELETE /positions/{ticket}` | Close position; signed mutation capability required |
| `DELETE /orders/{ticket}` | Cancel order; signed mutation capability required |

Every mutation body is strict (unknown fields rejected), carries the Gate 9
protocol/account binding and idempotency identity, and carries no credentials.
A short-lived `X-VeltrixEye-Execution-Permit` capability is checked against the
canonical SHA-256 of the exact wire request, operation, account reference,
durable Gate 9 intent ID, Gate 9 canonical request hash, client order ID, and
idempotency key. The bridge SQLite journal stores the wire-body hash and Gate 9
request hash separately, and lookup returns both; a replay cannot rebind a
stored idempotency key to another Gate 9 intent or request. Capabilities expire
within 30 seconds (the API signer defaults to 15 seconds). The server-only API
signer is called only after the MT5 provider supplies consumed B1 authorization
and Gate 9 intent/request-hash claims. Its per-process duplicate-authorization
guard is supplementary; the durable Gate 9 PostgreSQL ledger and bridge SQLite
journal are the authorities. Both `MT5_BRIDGE_ENABLED` and
`MT5_BRIDGE_SUBMIT_ENABLED` default false; submit cannot be enabled unless
bridge configuration is valid. This does not imply automation is enabled.

Gate 9's Zod package remains the protocol source of truth. The service supports
protocol 1.0 patch variants, rejects other major/minor versions, rejects `live`,
and binds each request to the one configured demo account. The API adapter is connected to the existing submit boundary, so definitive provider results flow back through Gate 9 persistence and an uncertain response remains unresolved rather than being retried. Receipt lookup HMAC-binds the exact canonical receipt body as well as account, broker/server, Gate 9 intent/request hash, authorization, capability JTI, client-order ID and idempotency key. An operator-only endpoint at `POST /api/execution/reconciliation/provider-intents/{intentId}/resolve` retrieves only through this trusted mTLS client; it accepts no evidence or outcome from the caller and requires a live `execution.reconciliation.resolve` permission. The API rechecks that permission and the complete reservation/capability binding in the same PostgreSQL transaction that stores receipt evidence, transitions Gate 9, and appends its audit record. Accepted, rejected and partial outcomes are persisted; uncertain results remain unresolved and are never resubmitted. Local integration tests cover disposable PostgreSQL, rollback injection, replay/idempotency, and bridge/API-ledger restarts. The adapter does not implement cancel/modify/close mutations, and no real terminal has been tested.

## Implemented operations and failure semantics

- Windows MetaTrader5 initialize/account health, account snapshot, symbol quote
  and sizing metadata, current orders and positions.
- The standalone bridge implements mockable market-submit, protection-update,
  cancel, close, and read-only snapshot handlers. The API transport currently
  wires only the Gate 9-protected submit path; API-side cancel/modify/close
  remain explicitly unavailable and are not exposed as executable workflows.
- Every initial account observation and each heartbeat confirms login,
  broker, server, and `tradeMode == demo`. A mismatch shuts down the terminal
  session. `live` is prohibited by request validation and terminal-account
  validation.
- A background heartbeat checks/reconnects the terminal. A failed connection
  returns sanitized `terminal_unavailable`; no order is replayed as part of
  reconnect.
- SQLite mutation reservation is committed before a broker call. Same-key
  replays return the stored result; a changed payload or reused client-order ID
  is refused. A crash with a still-reserved row, timeout, ambiguous MT5 return,
  or lost response stays unresolved/uncertain and is never automatically
  resubmitted. `GET /v1/mutations/{clientOrderId}` recovers a sanitized
  accepted/rejected/uncertain receipt and provider ticket from SQLite after a
  bridge restart, even if the terminal is unavailable. The API transport
  consults that durable receipt before the terminal's current orders/positions,
  so closed positions and completed orders are not silently mistaken for
  absence. This read path does not itself repair the PostgreSQL Gate 9 ledger.
  The operator-only API route applies only trusted accepted/rejected receipts in
  one database transaction; an uncertain result remains unresolved and blocked,
  with no manual guess or automatic retry.
- Only structured JSON logs are emitted; messages are fixed event codes and
  allowlisted method/path/status/configuration fields. Broker response text,
  exceptions, credentials, account password, and raw request bodies are never
  logged.

`MetaTrader5.order_send` is synchronous. A `None` or unrecognized return is
classified as uncertain. Explicitly documented rejection retcodes are
rejections; everything else is uncertain. The exact treatment of partial fills,
server-specific symbol suffixes, filling policies, market-closed codes, and
Exness execution behavior must be verified in demo before production use.

## Security and deployment configuration

The API reads server-only `MT5_BRIDGE_*` settings (`URL`, trusted CA PEM, client certificate/key PEM, HMAC key, expected demo account/broker/server, explicit canonical-to-broker symbol JSON map, and timeout). `MT5_BRIDGE_ENABLED` and `MT5_BRIDGE_SUBMIT_ENABLED` both default false; submit cannot be enabled unless the bridge pin is enabled. Boot validation rejects non-HTTPS origins, incomplete TLS/account configuration, weak HMAC values, and malformed/empty symbol maps. The TLS client validates the certificate/key pair at construction, requires TLS 1.2+ and peer verification, bounds response size and total request time, and maps submit timeout/network loss to an uncertain result without retry. HMAC and client-key material are included in API log redaction. Never put these values in frontend configuration.

No broker password is stored in VeltrixEye or the bridge SQLite database. The
service retrieves the terminal password and, only if a future separately
approved mutation configuration is enabled, the HMAC permit key from Windows
Credential Manager. The bridge deployment itself defaults to read-only; the
installer refuses a config that turns mutations on.

### Windows VPS prerequisites and service identity

The scripts target a dedicated Windows host with Windows PowerShell 5.1+, SCM,
Windows Defender Firewall, Python 3.11 x64, the pinned requirements, and the
MT5 terminal installed locally. Windows Server/desktop builds, terminal upgrade
behavior, and the MT5 Python adapter under a non-interactive service session
remain unvalidated. Use a dedicated restricted identity, preferably a managed
service account approved by the Windows administrator. Do not use a shared
administrator or the API identity. The install script defaults to the
service-specific virtual account `NT SERVICE\VeltrixEyeMT5Bridge`, assigns
that service SID least-privilege filesystem ACLs, sets delayed automatic start,
and configures bounded SCM restart backoff (5s, 15s, 60s). It does not start
the service or enable broker mutations.

#### Python service-host DLL resolution

The disposable Windows startup trace found that pywin32 306's `pythonservice.exe`
imports both `python311.dll` and `pywintypes311.dll` before its service entry point.
The isolated venv's interpreter DLL is under its base Python prefix, while the
pywin32 DLL is under `site-packages\pywin32_system32`; neither directory was in
the SCM process's loader search path. Process Monitor recorded `NAME NOT FOUND`
for those DLL names in the service process immediately before its
`STATUS_DLL_NOT_FOUND` exit. The misses were `NAME NOT FOUND`, not
`ACCESS DENIED`; both files were present at their source locations. This was a
loader search-path/layout failure before Python initialization, not evidence that
a missing registry `PythonHome` value caused startup.

The installer now derives both version-matched source paths from the selected
interpreter and stages hash-verified copies beside `pythonservice.exe` inside
the dedicated virtual-environment root. That directory remains protected by the
existing ACL policy (the service SID receives read/execute only); no machine
PATH, system directory, service identity, registry Python-home setting, or
provisioning/execution behavior is changed. A conflicting or reparse-point
source/destination fails closed, and rollback removes only copies created by
that installation attempt.

The service holds exclusive OS-level locks for both the canonical SQLite
journal path and the canonical terminal executable (under a shared
`ProgramData\VeltrixEye\locks` directory) before opening the journal or
initializing MT5. A second process using either the same journal or terminal
installation fails closed. SCM stop stops accepting new requests, then allows
up to 30 seconds for active requests, followed by a separate 30-second
heartbeat deadline, before closing the terminal. If native terminal work does not drain, the process fails without
racing `shutdown()` against it; the SCM host exits nonzero so recovery can
terminate the process. Any broker call whose result was not durably recorded
remains reserved and is reported as uncertain after restart. No startup/recovery
code replays an order.

Deploy the Python package and dependencies in a protected directory, then
prepare a JSON configuration file readable by the service account and writable
only by administrators. All values must be JSON strings; do not place secret
values in this file. The example broker/server entries are intentionally invalid
placeholders: the runtime and installer use an empty exact-pair allowlist and
reject every identity until an operator verifies the precise demo company/server
pair and updates the protected code allowlist through separate review. Do not
copy guessed Exness names into configuration. Example (replace all other values;
the identity placeholders remain blocked):

```json
{
  "BRIDGE_ACCOUNT_REF": "12345678",
  "BRIDGE_BROKER": "REPLACE_ONLY_AFTER_OPERATOR_VERIFICATION",
  "BRIDGE_SERVER": "REPLACE_ONLY_AFTER_OPERATOR_VERIFICATION",
  "BRIDGE_DATABASE_PATH": "D:\\VeltrixEye\\journal\\bridge.sqlite3",
  "BRIDGE_TLS_CERT": "D:\\VeltrixEye\\certs\\bridge-server.pem",
  "BRIDGE_TLS_KEY": "D:\\VeltrixEye\\certs\\bridge-server-key.pem",
  "BRIDGE_CLIENT_CA": "D:\\VeltrixEye\\certs\\api-client-ca.pem",
  "MT5_TERMINAL_PATH": "C:\\Program Files\\MetaTrader 5\\terminal64.exe",
  "MT5_CREDENTIAL_TARGET": "VeltrixEye/MT5/DemoPassword",
  "BRIDGE_BACKUP_CREDENTIAL_TARGET": "VeltrixEye/Backup/AES256",
  "MT5_LOGIN": "12345678",
  "BRIDGE_HOST": "127.0.0.1",
  "BRIDGE_PORT": "9443",
  "BRIDGE_ALLOW_PRIVATE_BIND": "false",
  "BRIDGE_MUTATIONS_ENABLED": "false",
  "BRIDGE_SERVICE_ACCOUNT": "NT SERVICE\\VeltrixEyeMT5Bridge"
}
```

From an elevated PowerShell prompt, after installing packages and placing the
files in the protected deployment directory:

```powershell
.\scripts\mt5-bridge\Install-BridgeService.ps1 `
  -BridgeDirectory 'D:\VeltrixEye\bridge' `
  -ConfigFile 'D:\VeltrixEye\config\bridge.json' `
  -JournalDirectory 'D:\VeltrixEye\journal' `
  -CertificateDirectory 'D:\VeltrixEye\certs' `
  -TerminalDirectory 'C:\Program Files\MetaTrader 5' `
  -PythonExecutable 'D:\VeltrixEye\venv\Scripts\python.exe'
```

The installer fails if the service already exists. Review the generated ACLs
and run `Get-Service VeltrixEyeMT5Bridge`; start only after the checks below.
For removal, stop and drain the service first, then use
`scripts/mt5-bridge/Remove-BridgeService.ps1` with the deployed Python and
bridge directory. Removal preserves the journal and encrypted backups.

### Isolated provisioning-only verification profile

`BRIDGE_STARTUP_MODE` defaults to `execution`. For a disposable Windows
verification host only, an administrator may explicitly set it to
`provisioning-only` in the protected registered configuration file. That profile
accepts only `BRIDGE_SERVICE_ACCOUNT`,
`BRIDGE_PROVISIONING_ONLY_TARGET` (which must begin
`VeltrixEye/Verification/`), and optional `BRIDGE_MUTATIONS_ENABLED=false`.
It requires no broker/server, terminal, TLS, journal, or listener settings and
cannot initialize order submission. Its pipe can store/delete only that one
synthetic verification target; execution-mode pipe servers do not enable delete.

Example disposable-only config:

```json
{
  "BRIDGE_STARTUP_MODE": "provisioning-only",
  "BRIDGE_SERVICE_ACCOUNT": "NT SERVICE\\VeltrixEyeMT5Bridge",
  "BRIDGE_PROVISIONING_ONLY_TARGET": "VeltrixEye/Verification/ci-synthetic-unique-id",
  "BRIDGE_MUTATIONS_ENABLED": "false"
}
```

Install it with `Install-BridgeService.ps1` on a disposable runner using only
`-BridgeDirectory`, `-ConfigFile`, `-PythonExecutable`, and
`-ServiceAccount`. The selector is not an environment or pipe-request override;
the service verifies that the installed SCM registry points to the protected
configuration that explicitly selected provisioning-only. The workflow
`Test-InstalledProvisioningService.ps1` uses a unique target, deletes it through
the pipe, removes the service, and checks journal/backup sentinels are retained.
This profile is not a way to authorize execution or bypass the empty demo
allowlist.

### Bind address, firewall and network

The listener default is now `127.0.0.1:9443`. Wildcards, public IPs, hostnames,
and IPv6 bind addresses are rejected. A non-loopback bind must be a literal
RFC1918 IPv4 interface address and requires `BRIDGE_ALLOW_PRIVATE_BIND=true`.
For remote API connectivity, choose an interface address, set that explicit
flag, and restrict routing/security groups as well as the host firewall. Never
expose TCP 9443 to the public internet. For a local API, keep loopback and do
not add an inbound firewall exception.

When a private remote listener is required, run the firewall script elevated
with explicit private API source ranges. The script requires the installed
service to be stopped and reads the exact configuration path registered in its
protected SCM parameters; it derives the local address and port from that file,
not from operator-supplied listener values:

```powershell
.\scripts\mt5-bridge\Set-BridgeFirewallRule.ps1 `
  -ConfigFile 'D:\VeltrixEye\config\bridge.json' -RemoteAddress @('10.30.4.0/24')
```

The script rejects `Any`, public source ranges, and firewall profiles that do
not default inbound traffic to Block; it creates a Domain/Private-profile
allowlist only. Verify the effective policy after Group Policy/cloud firewall
rules are applied. This script cannot prove the cloud network ACL or that the
API source address is stable. Keep mTLS mandatory even behind a private network.

### Certificates, credential provisioning and rotation

Use a dedicated private CA/trust bundle for the API client certificate and a
server certificate whose SAN matches the API's configured hostname. TLS 1.2 is
the minimum; the bridge requires a client certificate signed by
`BRIDGE_CLIENT_CA`. The service code and dedicated Python environment are
read/execute-only for the service identity; the config and certificates are
read-only; only the journal and its dedicated lock path are writable. The
installer does not rewrite ACLs on the vendor-managed MT5 installation, which
must remain administrator-controlled and readable/executable by the service.
Do not put private keys, passwords, HMAC keys or the AES backup key in JSON,
environment values, command lines, source control or logs.

Credential Manager entries are per-user. The `provision_credential.py` client
sends hidden console input over the local, remote-client-rejecting named pipe;
the running bridge service validates the elevated administrator token, checks
the configured target allowlist and performs `CredWrite` and read-back
verification in its own service identity. The pipe starts before terminal
initialization, so a missing password does not prevent provisioning from being
available. This is an implemented code path, not verified Windows behavior:
service-account profiles, pipe DACLs, SCM identity matching, and Credential
Manager persistence still require native Windows validation. Never fall back
to writing credentials from the administrator's own context, files, command
arguments, environment variables, or LocalSystem.

The `--kind aes256` option requires a 64-character hexadecimal value and is
allowed only for a configured permit-key or backup-key target. Keep the 32-byte
backup key in an approved offline vault too, since encrypted backups need it on
a replacement host. Only target names (not secrets) are configured in JSON.
Provision each configured secret separately under an elevated administrator
session; verify native service-context `CredRead` before operational use.
For replacement hosts, recover credential values from the approved vault and
provision them again for the replacement service identity.

Issue client certificates from a dedicated trust CA, not a broad shared root.
For rotation, provision the replacement API certificate/CA trust bundle, update
the config paths/files with restrictive ACLs, perform a controlled service
restart, verify mTLS health with the new certificate, then remove the old CA
from the trust bundle and restart again. The process loads certificates only at
startup; file replacement does not silently hot-reload or weaken active TLS.
For emergency revocation, stop the service or remove the issuing CA from the
trusted bundle and restart; if that CA was shared, rotate the trust domain. No
CRL/OCSP service is implemented, so CA operations and short-lived leaf
certificates are operational controls and must be tested by the certificate
owner.

### Encrypted journal backups and recovery

`journal_backup.py` uses SQLite's online backup API for a consistent snapshot,
then AES-256-GCM encrypts it. The 32-byte key is read only from Credential
Manager. Keep an encrypted escrow copy of that key in an approved separate
vault so it can be re-provisioned on a replacement host; the backup file alone
is not sufficient for disaster recovery. Never store the key beside the backup.

Run backups as the service identity (or another explicitly authorized identity
that can read the same Credential Manager target) at least every 15 minutes and
before/after maintenance. Replicate encrypted artifacts off-host; retain at least
30 daily copies or the organization's stricter policy. Monitor backup success,
free disk space and periodic restore rehearsals. Example:

```powershell
python D:\VeltrixEye\bridge\journal_backup.py backup `
  D:\VeltrixEye\journal\bridge.sqlite3 `
  E:\EncryptedBackups\bridge-2026-01-01.aesgcm `
  --credential-target VeltrixEye/Backup/AES256
```

Restore only with the service stopped and as the intended identity, using the
same key target (reprovisioned from the separate vault on a replacement host):

```powershell
Stop-Service VeltrixEyeMT5Bridge
python D:\VeltrixEye\bridge\journal_backup.py restore `
  D:\VeltrixEye\journal\bridge.sqlite3 `
  E:\EncryptedBackups\bridge-2026-01-01.aesgcm `
  --credential-target VeltrixEye/Backup/AES256
```

Restore verifies AES-GCM authentication, a checksum, SQLite integrity and the
expected schema; it refuses a running bridge lock or unresolved SQLite WAL/SHM
sidecars rather than discarding them. It writes a durable
`.restore-reconciliation-required` marker **before** replacing the DB. The
bridge then forces mutation mode off even if configuration asks for it. Keep
that marker until all restored and post-backup Gate 9 intents have been
reconciled against trusted API records and broker evidence; a stale snapshot is
never proof that an order was absent. Do not clear it merely to restart the
service. Only after documented operator review and approval may an administrator
stop the service, remove the marker, and separately review any later mutation
configuration. Accepted, rejected, reserved and uncertain rows are preserved by
the backup; reserved rows become durable uncertain receipts on lookup and are
never resubmitted.

### Monitoring and troubleshooting

Monitor SCM state and the Windows Application/System event logs. The service
records start/stop and protected runtime-failure events without exception text;
bridge JSON logs use fixed event codes and allowlisted route templates. Alert on
SCM restart loops, `bridge_service_failed`,
`mutation_enablement_blocked_restore_reconciliation_required`, unhealthy
heartbeat, failed encrypted backups, disk/DB errors, and unresolved outcomes.
Useful checks include `Get-Service VeltrixEyeMT5Bridge`,
`Get-WinEvent -LogName System -MaxEvents 200`, and
`Get-WinEvent -LogName Application -MaxEvents 200`. Never enable debug logging
that could capture request bodies or secrets. `terminal_unavailable` requires
checking terminal process/account/server and service identity permissions;
`execution_permit_required` usually indicates mutations remain disabled or a
missing/expired capability; TLS handshake failures require checking cert chain,
SAN, validity and trust bundle. Do not resolve an uncertain order by retrying.

### Controlled Exness demo test and readiness checklist

No demo connection is authorized by this implementation task. Before a later,
separately approved controlled demo test:

1. Verify Gate 9/B1 checks, database provisioning and the application's bridge
   configuration are independently reviewed; keep the global/user kill switch
   and automation OFF and mutation pins false until the exact test is approved.
2. Verify the demo account login, `tradeMode == demo`, broker and server against
   configuration; test TLS using the intended API client certificate.
3. Verify service identity, Credential Manager reads, ACLs, backup/restore,
   firewall allowlisting, SCM crash recovery, and uncertain-reservation handling
   on the actual Windows host. Record that tests were performed on Windows—not
   inferred from Linux mocks.
4. Obtain explicit operational approval for a narrowly scoped, manual demo
   validation plan. Start with read-only health/account/quote checks. Any later
   single test order requires a separate code/config review and short-lived
   authorization; inspect broker and Gate 9 records, then turn mutation access
   back off. Never use a live account or enable automated trading.

Production-readiness is **not** established by CI or this checklist. Separate
sign-offs are required for code-level verification, Windows/SCM environment
verification, actual Exness demo behavior, production infrastructure/schema
approval, and any future production authorization. None is granted here.

## Test commands and verification limits

From repository root, using Python 3.11+ with the requirements available:

```powershell
python -m pip install -r services/mt5-bridge/requirements.txt
python -m unittest discover -s services/mt5-bridge -p 'test_*.py' -v
```

The Windows CI job installs the pinned Windows x64 packages and runs these
mock/component tests plus PowerShell parser checks. Tests include journal
recovery, encryption/tamper handling, listener bind policy, TLS context
requirements, service lifecycle primitives, Windows service host metadata and
Credential Manager adapter behavior. Windows SCM installation/removal, actual
service-account credential access, effective firewall rules, certificate
rotation on a deployed host, MetaTrader initialization and VPS behavior are
**not** exercised by CI. No test calls a real terminal or broker.

The service install/remove PowerShell scripts require an elevated Windows host;
the configuration helper deliberately does not start the service. The SCM
restart policy is configured for service failures, but actual recovery behavior
must be verified on an isolated Windows system. A restore marker is a hard
mutation-off condition; at-most-once recovery still depends on reconciling
restored bridge evidence with the authoritative API/Gate 9 ledger before anyone
removes that marker.

## Remaining blockers

1. Run the service installation/removal, stop/start, process-crash recovery,
   duplicate-instance and credential-access procedures on the intended Windows
   image under the exact service identity. Confirm the MetaTrader terminal
   actually operates safely under that identity/session.
2. Verify the effective private network/firewall policy and signed certificate
   lifecycle (issue, rotate, revoke) with real test certificates; CI checks only
   code behavior and PowerShell syntax.
3. Rehearse encrypted backup/restore and Gate 9 reconciliation using a
   production-equivalent database and isolated bridge data. Do not apply any
   migrations or modify production Neon as part of this work.
4. Validate a controlled Exness **demo** plan separately and only after explicit
   approval. No connection, order, automation, or live account is authorized by
   this implementation.
5. Obtain independent production security, database/DBA, and operations
   approvals. Passing CI is not production readiness and does not authorize a
   VPS, real broker access, automated trading, or mutation enablement.
