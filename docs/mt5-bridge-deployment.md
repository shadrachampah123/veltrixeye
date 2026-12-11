# Windows MT5 Bridge — implementation and deployment boundary

**Status:** prototype bridge + API-side mTLS client/capability integration, guarded by separate off-by-default configuration pins. The isolated Python bridge, API mTLS client, real disposable PostgreSQL Gate 9 ledger, operator authorization, atomic resolution, and bridge/API restart recovery are covered by local integration tests. The API does not connect to a broker in CI; no Exness demo terminal, Windows service, or VPS has been tested. Do not enable automation or configure a VPS based on this implementation alone.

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

No broker password is stored in VeltrixEye or the bridge SQLite database. On a
Windows deployment, the bridge process identity retrieves the broker password from
Windows Credential Manager using `MT5_CREDENTIAL_TARGET`; the terminal is
initialized from that secret at runtime. Do not put credentials in this repo,
`.env` files, command-line arguments, logs, or API/frontend requests. Service
configuration values are environment variables managed by the chosen process
supervisor; the HMAC permit key must be provisioned through a protected secret
store and rotated. The local cross-system receipt/reconciliation path is covered
by isolated tests, but this is not production approval: Windows service lifecycle,
independent security review, certificate/secret operations, and any external demo
validation remain outstanding. Do not connect a broker or enable automation based
on these tests.

Required service configuration:

- `BRIDGE_ACCOUNT_REF`, `BRIDGE_BROKER`, `BRIDGE_SERVER`
- `BRIDGE_DATABASE_PATH` (local durable NTFS path, restricted ACL, backed up
  only with encryption; not a shared network drive)
- `BRIDGE_TLS_CERT`, `BRIDGE_TLS_KEY`, `BRIDGE_CLIENT_CA`
- `MT5_TERMINAL_PATH`, `MT5_CREDENTIAL_TARGET`, `MT5_LOGIN`
- Optional `BRIDGE_PORT` (default 9443), `BRIDGE_HOST` (default 0.0.0.0),
  `BRIDGE_MUTATIONS_ENABLED` (default false), and
  `BRIDGE_PERMIT_CREDENTIAL_TARGET` (Windows Credential Manager target, required
  only if mutations are enabled; value must be a shared >=32-byte HMAC key)

Firewall rules must allow only the API's outbound client identity/network to
reach the listener. Do not publish the port to the public internet. Use a
restricted Windows service account, ACL the terminal, DB, certificate and
credential target, enable Windows updates and disk encryption, and document
recovery/backup of the local journal before a real demo test. The repository
contains no certificates or real broker credentials.

## Local mock tests

From this directory on Python 3.11+:

```powershell
python -m unittest -v test_bridge.py
```

`requirements.txt` pins the Windows x64 dependencies for CPython 3.11. Linux CI
runs the bridge mock suite without installing MetaTrader5 or pywin32. A separate
Windows CI job installs the pinned wheels and runs import/Credential Manager
adapter checks plus the mock suite; it never calls `MetaTrader5.initialize`,
reads a real Windows credential, or connects to a terminal/broker. TLS listener
setup is separately checked to fail when mutual-TLS files are absent.

The checked-in bridge is currently a foreground process with a `finally` cleanup
path, not a registered Windows Service Control Manager service. A reviewed
service wrapper, stop/restart recovery procedure, certificate renewal/rotation,
and durable DB backup/restore runbook remain prerequisites. The process identity
must be granted access to the exact Credential Manager target; this cannot be
proven by CI's mocked `CredRead` call.

## Blockers before actual Exness demo connection

1. Independently review the API-side HTTP client/capability integration and test that no route or alternate composition can issue a permit outside the consumed B1 + Gate 9 B2 path. The signer has process-local duplicate-authorization tracking; durable uniqueness remains the Gate 9 ledger and bridge SQLite journal, and restart/concurrency behavior needs end-to-end verification.
2. Add full protocol conformance for durable Gate 9 audit, ticket mapping, synchronization, partial-fill reconciliation, timeout/mismatch handling, and operator resolution. Existing provider mutation persistence is connected to definitive bridge submit results, but full cross-system reconciliation and resolution have not been verified.
3. Validate Windows service lifecycle, TLS certificate issuance/rotation,
   Credential Manager permissions, terminal version and supported Python/package
   matrix. Add integration tests using signed test certificates and a Windows
   mock adapter.
4. Independently test only with an Exness MT5 **demo** terminal. Verify server
   identity, market data, order rejection/acceptance, SL/TP, positions, close,
   uncertain-call recovery, terminal restart and duplicate identity behavior.
   Keep automation OFF and paper execution separate. Never test with a live
   account.
5. Complete a security review and explicitly approve any later API wiring.
   Nothing here authorizes automatic trading, changes safety gates, or gives
   permission to provision a VPS.
