# Provisioning-only Windows service mode

## Startup dependency audit

Before this change, the installed-service path was:

1. Windows SCM invoked `VeltrixEyeMT5BridgeService.SvcDoRun()` in `windows_service.py`.
2. The service called `bridge.run_bridge()`.
3. `run_bridge()` immediately called `env_config()`.
4. `env_config()` loaded the protected service configuration, required account, broker, server, journal, TLS, terminal, credential-target, login, and service-account settings, then called `is_approved_demo_binding(BRIDGE_BROKER, BRIDGE_SERVER)`. `APPROVED_EXNESS_DEMO_BINDINGS` is deliberately empty, so all bindings fail closed.
5. Only after `env_config()` succeeded did `run_bridge()` acquire journal/terminal locks and construct `MetaTrader5Terminal`. Its constructor initialized the MetaTrader5 adapter and retrieved the configured password from Credential Manager.
6. Only after terminal construction and HTTP/TLS listener setup did `run_bridge()` construct `CredentialProvisioningServer` and pass it to `serve_until_stopped()`.
7. `serve_until_stopped()` started the provisioning thread before the HTTP listener, but only after the earlier demo-binding and terminal dependencies. Therefore the pipe was unavailable whenever execution configuration was rejected or terminal initialization failed.

The pipe implementation already had its own protections: service-config/SCM identity comparison, process-token SID and service-SID checks, a protected DACL, remote-client rejection, administrator impersonation/elevation checks, exact target allowlisting, and Credential Manager write/read-back under the service process token. Its startup was simply too late in the shared execution startup sequence.

Execution mutations live behind `BridgeService` HTTP routes and require mutation enablement, a permit capability, identity binding, and durable journal reservation. With the default-off setting they are rejected. The provisioning pipe has no execution or mode-selection operation.

## Implemented separation

`BRIDGE_STARTUP_MODE` now has two exact values:

- `execution` is the default when the setting is absent. It uses the existing full `env_config()` path and keeps the exact broker/server demo-binding check mandatory and unchanged.
- `provisioning-only` must be explicitly present in the protected config file registered by the installed service. On Windows, a mode selected only through an inherited environment value is refused. The selector is loaded once at service startup and cannot be set by a pipe request.

Provisioning-only validates a closed configuration containing only the service identity, a `BRIDGE_PROVISIONING_ONLY_TARGET` under `VeltrixEye/Verification/`, the mode selector, and optionally `BRIDGE_MUTATIONS_ENABLED=false`. It instantiates only `CredentialProvisioningServer`, configured for that one synthetic target. It does not call execution `env_config()`, acquire journal/terminal locks, create `BridgeService`, create an HTTP/TLS listener, import/initialize MetaTrader5, or expose order-submission routes. A pipe request can only store the configured text credential or request deletion of that one verification target. Delete is disabled in execution-mode pipe servers. The operation schema has no mode-transition operation.

Provisioning-only shutdown signals and joins the actual provisioning thread with a five-second bound. Service failure exits through the existing SCM host failure path so configured recovery policy applies. Each restart re-reads the protected configuration; pipe state is not retained.

The actual Windows installer now accepts this minimal provisioning-only profile, runs only pywin32 dependency preflight, and applies protected ACLs to the service package, Python environment, and config. It does not require or create terminal, journal, certificate, or firewall resources in this mode. Execution-mode installer validation retains all existing requirements and refuses unapproved broker/server bindings.

The service identity spelling is the Windows account form with one domain separator (for example, `NT SERVICE\VeltrixEyeMT5Bridge`). The installer, Python SID checks, and config validation must agree on that exact SCM account string.

## Test and installed-service verification boundaries

- Linux unit tests exercise only mocked service/Windows interfaces. They verify mode-schema closure, default execution-mode selection, unchanged fail-closed demo-binding checks, no terminal/order/listener construction in provisioning-only mode, pipe operation allowlisting, and bounded lifecycle logic.
- `test_credential_provisioning_windows.py` runs native Windows named-pipe/client-token tests but substitutes service identity mapping and Credential Manager. These are not installed-service or service-profile tests.
- `scripts/mt5-bridge/Test-InstalledProvisioningService.ps1` is the Windows CI integration test. It invokes the actual `Install-BridgeService.ps1`, starts the installed service as `NT SERVICE\VeltrixEyeMT5Bridge`, relies on the installed service's real SCM/token identity gate, exercises real `CredWrite`/`CredRead` and `CredDelete` through the named pipe, inspects the named-pipe DACL, checks an unprivileged local client, measures stop time, verifies restart and SCM recovery after controlled process termination, checks no firewall rule is added, and checks cleanup preserves separate journal/backup sentinel files. It uses a unique synthetic value sent to the operator client through stdin, never a command-line argument, environment variable, or plaintext file. The verification runner is ephemeral GitHub-hosted Windows Server 2022 and does not receive repository secrets or connect to a broker/terminal.

The Windows CI result is required before claiming installed-service verification. A passing Linux suite or the Windows component/mock test alone does not establish Credential Manager access for the installed identity. If the Windows installer/service test fails, keep the PR open and report the failure; do not weaken the identity, DACL, client-authentication, or demo checks.

The Exness demo allowlist remains empty, execution mode still rejects all unverified demo pairs, and mutations remain disabled by default. No broker, MT5 terminal, production database, or trade is used by the provisioning-only verification.
