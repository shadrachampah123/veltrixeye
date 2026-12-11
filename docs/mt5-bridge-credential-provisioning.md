# MT5 bridge Credential Manager provisioning protocol

This document specifies the security boundary for provisioning a Generic Credential Manager entry to the exact Windows identity used by `VeltrixEyeMT5Bridge`. It is a design contract, not evidence that this Windows-only flow has been executed or verified.

## Identity and lifecycle

- The bridge service remains demo-only and `BRIDGE_MUTATIONS_ENABLED=false` unless a separately approved control changes it. Credential provisioning does not enable mutations.
- The credential writer must run inside the already-installed bridge service process, under the service's own SCM logon token. It calls `CredWrite` without impersonating the administrator client. The bridge later calls `CredRead` under that same service token.
- The provisioning listener is started before the first MT5 terminal initialization attempt, so a missing credential cannot prevent an operator from provisioning it. It is local-only and is shut down with the service.
- `provision_credential.py` is an operator client. It collects a secret using hidden console input and sends it only over the local named pipe. It never calls `CredWrite` in the administrator's process and never places secret bytes in argv, an environment variable, a file, or a log.
- Credential Manager entries are user-context entries. `CRED_PERSIST_LOCAL_MACHINE` means persistence across logon sessions on that machine; it does not grant another user or service identity access. The service must have its own usable profile/credential store. If that cannot be established for a supported service identity, provisioning must fail closed rather than falling back to an administrator's store.

## Named-pipe protocol

- Pipe name: `\\.\pipe\VeltrixEyeMT5Bridge.CredentialProvision.v1`.
- The server is created by the running bridge service with `PIPE_REJECT_REMOTE_CLIENTS`, byte mode with explicit length framing, one request per connection, and a protected DACL. The pipe name is versioned; unknown protocol versions and message fields are rejected.
- A request is a four-byte unsigned little-endian length followed by exactly one UTF-8 JSON object. The only allowed keys are `protocol`, `target`, `kind`, and `secret`. The request and individual credential are size-bounded (the credential blob must remain within the Windows Credential Manager limit); duplicate JSON keys, invalid UTF-8, non-finite values, trailing bytes, and unknown fields are rejected.
- The only supported targets are exact target strings read from the protected service configuration: `MT5_CREDENTIAL_TARGET` for a text password; `BRIDGE_PERMIT_CREDENTIAL_TARGET` for a 32-byte permit key when explicitly configured; and `BRIDGE_BACKUP_CREDENTIAL_TARGET` for a separate 32-byte AES backup key when explicitly configured. Optional targets must be distinct from each other and the password target. A caller cannot select an arbitrary target or a credential type. This protocol never changes `BRIDGE_MUTATIONS_ENABLED`.
- The server validates the target and kind against that allowlist, validates the payload, writes a `CRED_TYPE_GENERIC` entry using `CredWrite` under the service process token, and returns only a fixed success/error code. The client acknowledges receipt with a fixed one-byte value, and the server bounds its wait for that acknowledgement before disconnecting the pipe. It never returns the secret or credential blob. Mutable framing buffers are zeroed on a best-effort basis and references are dropped after use; Python cannot promise reliable zeroization of immutable strings or bytes.

## Administrator authentication and DACL

- The pipe DACL is protected (no inherited broad grants) and grants access only to Local System, the built-in Administrators group, and the bridge service SID as needed for service control. No ordinary-user or network principal is granted access.
- Remote pipe clients are explicitly rejected. After the client sends a bounded frame, the server impersonates the pipe client and verifies enabled Administrators membership and an elevated token. It does not trust a client-supplied username, SID, executable name, or PID. A non-admin or non-elevated caller receives only a fixed refusal response and no credential write occurs.
- The server reverts to its own token in a `finally` block before calling `CredWrite`. The writer checks the protected expected service-account identity against the SCM service configuration, compares the process token SID, and verifies the bridge service SID before accepting requests or writing credentials.
- The installer requires the protected configuration's service-account identity to exactly match the requested SCM identity. Any mismatch, inability to resolve the account SID, missing profile, failed write, or read-back mismatch is a hard failure.

## Threat model and limitations

This protocol is intended to prevent ordinary local users, remote clients, and unrelated service identities from provisioning or reading bridge credentials. It does not defend against a local administrator, SYSTEM, kernel compromise, or a malicious executable already running as the bridge service identity. An administrator deliberately entering a secret into the local provisioning client is an authorized transfer of that secret to the service identity; administrator credentials themselves are never sent to, stored by, or made available to the bridge service.

## Verification coverage and outstanding service-profile requirement

The repository distinguishes mock checks from native Windows API checks:

| Verification | What it exercises | What it does not establish |
| --- | --- | --- |
| `test_credential_provisioning.py` | Pure protocol framing and validation; mocked SCM configuration, token-membership/elevation responses, impersonation cleanup, and credential writes/read-back. Runs on Linux and Windows. | No Windows API, real pipe, real token, Credential Manager, or service profile. |
| `test_credential_provisioning_windows.py::test_real_named_pipe_client_server_auth_and_idle_shutdown_are_bounded` | On native Windows, real `CreateNamedPipe`/`ConnectNamedPipe`/`CreateFile`/`ReadFile`/`WriteFile`, real client impersonation and token membership/elevation checks, and bounded idle-server shutdown. The result follows the actual CI process token: an elevated admin must succeed; a non-admin or unelevated token must be refused. | The service identity gate/SID mapping and `CredWrite`/`CredRead` are test doubles. The server loop is started directly, not as an installed service. It proves neither service-profile access nor actual Credential Manager storage. |
| `test_credential_provisioning_windows.py::test_real_process_token_mismatch_is_rejected_even_when_scm_configuration_matches` | On native Windows, uses the real process token/SID lookup and fails closed when it differs from the configured account; SCM query results are a test double. | Does not run under the configured bridge service identity or verify a service profile. |

The Windows workflow runs these tests on its disposable GitHub-hosted Windows runner. Its ordinary unit-test process is not the installed `VeltrixEyeMT5Bridge` service and must not be described as a service-profile test. No test writes a production credential.

**Outstanding verification requirement:** To prove actual service-profile Credential Manager access, provision a disposable Windows runner/VM, install the bridge as the exact configured service identity, start that service, provision a unique test-only target through the real operator client, and verify `CredRead` from the service process under that same SCM token. Confirm cleanup of the test target and removal of the disposable service/VM. This installed-service check has not been performed. Until it is, actual service-profile access remains unverified and must not be claimed. Do not weaken the identity checks or substitute an administrator's profile.

Windows Credential Manager behavior for the selected service identity, profile loading, named-pipe ACLs, client-token checks, and actual service lifecycle require native Windows verification. Linux mocks or an administrator-context `CredRead` test do not establish those properties.
