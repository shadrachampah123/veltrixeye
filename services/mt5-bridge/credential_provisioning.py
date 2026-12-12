"""Service-identity Credential Manager provisioning over a local named pipe.

The pipe server runs inside the bridge service process. Only that process calls
CredWrite, so a secret entered by an elevated operator is stored in the service
account's Credential Manager context rather than the administrator's context.
"""
from __future__ import annotations

import hmac
import json
import os
import struct
import threading
import time
from typing import Any

PIPE_NAME = r"\\.\pipe\VeltrixEyeMT5Bridge.CredentialProvision.v1"
PROTOCOL = "veltrixeye.mt5-bridge.credential-provision.v1"
MAX_FRAME_BYTES = 8_192
MAX_CREDENTIAL_BYTES = 5_120
RESPONSE_ACK = b"\x06"
SERVICE_NAME = "VeltrixEyeMT5Bridge"
# FILE_FLAG_FIRST_PIPE_INSTANCE from the Windows SDK; pywin32 does not expose
# this flag in win32con on every supported release.
FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    value: dict[str, Any] = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate JSON key")
        value[key] = item
    return value


def credential_blob(kind: str, secret: str) -> bytes:
    if not isinstance(secret, str) or not secret:
        raise ValueError("credential value is empty")
    if kind == "text":
        blob = secret.encode("utf-8")
    elif kind == "aes256":
        if len(secret) != 64:
            raise ValueError("AES-256 credential must be 64 hexadecimal characters")
        try:
            blob = bytes.fromhex(secret)
        except ValueError:
            raise ValueError("AES-256 credential must be 64 hexadecimal characters") from None
        if len(blob) != 32:
            raise ValueError("AES-256 credential must be 64 hexadecimal characters")
    else:
        raise ValueError("unsupported credential kind")
    if not blob or len(blob) > MAX_CREDENTIAL_BYTES:
        raise ValueError("credential value is outside the supported size")
    return blob


def encode_request(target: str, kind: str, secret: str) -> bytes:
    if not isinstance(target, str) or not target or len(target) > 256:
        raise ValueError("credential target is invalid")
    credential_blob(kind, secret)
    body = json.dumps(
        {"protocol": PROTOCOL, "target": target, "kind": kind, "secret": secret},
        separators=(",", ":"), ensure_ascii=True, allow_nan=False,
    ).encode("utf-8")
    if len(body) > MAX_FRAME_BYTES:
        raise ValueError("credential request is too large")
    return struct.pack("<I", len(body)) + body


def encode_delete_request(target: str) -> bytes:
    if not isinstance(target, str) or not target or len(target) > 256:
        raise ValueError("credential target is invalid")
    body = json.dumps(
        {"protocol": PROTOCOL, "operation": "delete", "target": target},
        separators=(",", ":"), ensure_ascii=True, allow_nan=False,
    ).encode("utf-8")
    if len(body) > MAX_FRAME_BYTES:
        raise ValueError("credential request is too large")
    return struct.pack("<I", len(body)) + body


def decode_request(frame: bytes, allowed_targets: dict[str, str],
                   deletable_targets: frozenset[str] = frozenset()) -> tuple[str, str, bytes | None]:
    if not isinstance(frame, bytes) or len(frame) < 4 or len(frame) > MAX_FRAME_BYTES + 4:
        raise ValueError("credential request frame is invalid")
    length = struct.unpack("<I", frame[:4])[0]
    if length < 2 or length > MAX_FRAME_BYTES or len(frame) != length + 4:
        raise ValueError("credential request length is invalid")
    try:
        request = json.loads(
            frame[4:].decode("utf-8"), object_pairs_hook=_unique_object,
            parse_constant=lambda _value: (_ for _ in ()).throw(ValueError("non-finite JSON value")),
        )
    except (UnicodeError, json.JSONDecodeError, TypeError):
        raise ValueError("credential request JSON is invalid") from None
    if not isinstance(request, dict) or request.get("protocol") != PROTOCOL:
        raise ValueError("credential request fields are invalid")
    if set(request) == {"protocol", "target", "kind", "secret"}:
        target, kind, secret = request["target"], request["kind"], request["secret"]
        if not isinstance(target, str) or target not in allowed_targets:
            raise ValueError("credential target is not configured for this service")
        if not isinstance(kind, str) or kind != allowed_targets[target]:
            raise ValueError("credential kind does not match the configured target")
        if not isinstance(secret, str):
            raise ValueError("credential value is invalid")
        return "store", target, credential_blob(kind, secret)
    if set(request) == {"protocol", "operation", "target"} and request["operation"] == "delete":
        target = request["target"]
        if not isinstance(target, str) or target not in deletable_targets:
            raise ValueError("credential target is not configured for deletion")
        return "delete", target, None
    raise ValueError("credential request operation is unsupported")


def encode_response(ok: bool, code: str) -> bytes:
    body = json.dumps({"protocol": PROTOCOL, "ok": bool(ok), "code": code},
                      separators=(",", ":"), ensure_ascii=True).encode("ascii")
    return struct.pack("<I", len(body)) + body


def decode_response(frame: bytes) -> None:
    if not isinstance(frame, bytes) or len(frame) < 4:
        raise RuntimeError("credential provisioner response is invalid")
    length = struct.unpack("<I", frame[:4])[0]
    if length < 2 or length > 256 or len(frame) != length + 4:
        raise RuntimeError("credential provisioner response is invalid")
    try:
        response = json.loads(frame[4:].decode("ascii"), object_pairs_hook=_unique_object)
    except (UnicodeError, json.JSONDecodeError, ValueError):
        raise RuntimeError("credential provisioner response is invalid") from None
    if not isinstance(response, dict) or set(response) != {"protocol", "ok", "code"} or response["protocol"] != PROTOCOL:
        raise RuntimeError("credential provisioner response is invalid")
    if response["ok"] is not True:
        raise RuntimeError("service credential provisioning was refused")


def _win32_modules():
    if os.name != "nt":
        raise RuntimeError("service-identity credential provisioning requires Windows")
    try:
        import pywintypes
        import win32api
        import win32con
        import win32file
        import win32pipe
        import win32security
        import win32cred
    except ImportError:
        raise RuntimeError("Windows credential provisioning dependencies are unavailable") from None
    return pywintypes, win32api, win32con, win32file, win32pipe, win32security, win32cred


def _sid_for_account(win32security, account: str):
    sid, _domain, _kind = win32security.LookupAccountName(None, account)
    return sid


def _verify_service_identity(expected_account: str, service_name: str, win32api, win32con, win32security) -> None:
    import win32service

    manager = win32service.OpenSCManager(None, None, win32service.SC_MANAGER_CONNECT)
    service = None
    try:
        service = win32service.OpenService(manager, service_name, win32service.SERVICE_QUERY_CONFIG)
        service_config = win32service.QueryServiceConfig(service)
        configured_account = service_config[7]
        if not isinstance(configured_account, str) or configured_account.casefold() != expected_account.casefold():
            raise RuntimeError("SCM service account differs from protected bridge configuration")
    finally:
        if service is not None:
            win32service.CloseServiceHandle(service)
        win32service.CloseServiceHandle(manager)

    token = win32security.OpenProcessToken(
        win32api.GetCurrentProcess(), win32con.TOKEN_QUERY | win32con.TOKEN_DUPLICATE,
    )
    membership_token = None
    try:
        actual_sid = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
        expected_sid = _sid_for_account(win32security, expected_account)
        if actual_sid != expected_sid:
            raise RuntimeError("credential provisioner is not running as the configured bridge service account")
        service_sid = _sid_for_account(win32security, "NT SERVICE\\" + service_name)
        membership_token = win32security.DuplicateToken(token, win32security.SecurityImpersonation)
        if not win32security.CheckTokenMembership(membership_token, service_sid):
            raise RuntimeError("bridge service SID is absent from the credential provisioner token")
    finally:
        if membership_token is not None:
            membership_token.Close()
        token.Close()


def _authenticate_administrator(pipe, win32api, win32con, win32pipe, win32security) -> None:
    impersonated = False
    token = None
    try:
        win32security.ImpersonateNamedPipeClient(pipe)
        impersonated = True
        token = win32security.OpenThreadToken(
            win32api.GetCurrentThread(), win32con.TOKEN_QUERY, True,
        )
        admin_sid = win32security.CreateWellKnownSid(win32security.WinBuiltinAdministratorsSid)
        if not win32security.CheckTokenMembership(token, admin_sid):
            raise PermissionError("credential provisioning requires an administrator client")
        # TOKEN_INFORMATION_CLASS.TokenElevation is 20 in the Windows SDK;
        # some pywin32 builds omit the symbolic attribute.
        elevation_class = getattr(win32security, "TokenElevation", 20)
        elevation = win32security.GetTokenInformation(token, elevation_class)
        if isinstance(elevation, dict):
            elevated = elevation.get("TokenIsElevated") == 1
        elif isinstance(elevation, (tuple, list)):
            elevated = len(elevation) == 1 and elevation[0] == 1
        elif isinstance(elevation, (bool, int)):
            elevated = elevation == 1
        else:
            elevated = False
        if not elevated:
            raise PermissionError("credential provisioning requires an elevated administrator client")
    finally:
        if token is not None:
            token.Close()
        if impersonated:
            win32security.RevertToSelf()


def _read_exact(pipe, length: int, stop_event: threading.Event, win32file, win32pipe,
                timeout_seconds: float = 15.0) -> bytes:
    result = bytearray()
    deadline = time.monotonic() + timeout_seconds
    while len(result) < length and not stop_event.is_set():
        if time.monotonic() >= deadline:
            raise TimeoutError("credential pipe operation timed out")
        try:
            _error, part = win32file.ReadFile(pipe, length - len(result))
            if not part:
                time.sleep(0.025)
                continue
            result.extend(part)
        except Exception as exc:
            code = getattr(exc, "winerror", None)
            if code in (232, 996):  # ERROR_NO_DATA / ERROR_IO_INCOMPLETE in nonblocking mode.
                time.sleep(0.025)
                continue
            if code in (109, 233):  # Client disconnected before completing the frame.
                raise ConnectionError("credential client disconnected") from None
            raise
    if len(result) != length:
        raise ConnectionError("credential provisioning stopped")
    output = bytes(result)
    result[:] = b"\0" * len(result)
    return output


class CredentialProvisioningServer:
    """One-request, admin-authenticated local pipe hosted by the bridge service."""

    def __init__(self, allowed_targets: dict[str, str], expected_service_account: str,
                 service_name: str = SERVICE_NAME, deletable_targets: frozenset[str] = frozenset()):
        self.allowed_targets = dict(allowed_targets)
        self.deletable_targets = frozenset(deletable_targets)
        if not self.deletable_targets.issubset(self.allowed_targets):
            raise ValueError("deletable credential targets must also be configured")
        self.expected_service_account = expected_service_account
        self.service_name = service_name
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._thread: threading.Thread | None = None
        self._pipe_lock = threading.Lock()
        self._pipe = None
        self._serve_failure: tuple[str, int | None, str, str | None] | None = None
        self._serve_stage = "not-started"
        self._client_failure: tuple[str, int | None, str, str | None] | None = None

    def start(self) -> None:
        if self._thread is not None:
            raise RuntimeError("credential provisioning server already started")
        if not self.allowed_targets:
            return
        pywintypes, win32api, win32con, _win32file, _win32pipe, win32security, _win32cred = _win32_modules()
        _verify_service_identity(self.expected_service_account, self.service_name, win32api, win32con, win32security)
        self._thread = threading.Thread(target=self._serve, name="mt5-credential-provisioner", daemon=True)
        self._thread.start()
        if not self._ready.wait(5.0):
            self._stop.set()
            self._thread.join(2.0)
            if self._thread.is_alive():
                raise RuntimeError("credential provisioning endpoint failed to initialize and did not stop")
            self._thread = None
            raise RuntimeError("credential provisioning endpoint failed to initialize")

    def stop(self, timeout_seconds: float = 2.0) -> None:
        self._stop.set()
        with self._pipe_lock:
            pipe = self._pipe
        if pipe is not None:
            try:
                # Pipe operations use nonblocking mode; disconnect wakes the poll loop.
                _pywintypes, _win32api, _win32con, _win32file, win32pipe, _win32security, _win32cred = _win32_modules()
                win32pipe.DisconnectNamedPipe(pipe)
            except Exception:
                pass
        if self._thread is not None:
            self._thread.join(timeout_seconds)
            if self._thread.is_alive():
                raise RuntimeError("credential provisioner thread did not stop within the deadline")
            self._thread = None

    def _serve(self) -> None:
        self._serve_stage = "load-win32-modules"
        pywintypes, win32api, win32con, win32file, win32pipe, win32security, win32cred = _win32_modules()
        try:
            self._serve_stage = "resolve-service-sid"
            service_sid = _sid_for_account(win32security, "NT SERVICE\\" + self.service_name)
            service_sid_text = win32security.ConvertSidToStringSid(service_sid)
            self._serve_stage = "create-security-descriptor"
            sddl = f"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{service_sid_text})"
            descriptor = win32security.ConvertStringSecurityDescriptorToSecurityDescriptor(
                sddl, win32security.SDDL_REVISION_1,
            )
            self._serve_stage = "create-security-attributes"
            security_attributes = pywintypes.SECURITY_ATTRIBUTES()
            security_attributes.SECURITY_DESCRIPTOR = descriptor
            self._serve_stage = "configure-pipe-mode"
            pipe_mode = (win32pipe.PIPE_TYPE_BYTE | win32pipe.PIPE_READMODE_BYTE
                         | win32pipe.PIPE_NOWAIT | win32pipe.PIPE_REJECT_REMOTE_CLIENTS)
            while not self._stop.is_set():
                self._serve_stage = "configure-pipe-access"
                pipe_access = win32pipe.PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE
                self._serve_stage = "create-named-pipe"
                pipe = win32pipe.CreateNamedPipe(
                    PIPE_NAME, pipe_access, pipe_mode, 1,
                    MAX_FRAME_BYTES + 4, MAX_FRAME_BYTES + 4, 0, security_attributes,
                )
                with self._pipe_lock:
                    self._pipe = pipe
                self._ready.set()
                try:
                    self._serve_stage = "connect-named-pipe"
                    connected = False
                    while not connected and not self._stop.is_set():
                        try:
                            win32pipe.ConnectNamedPipe(pipe, None)
                            connected = True
                        except pywintypes.error as exc:
                            if exc.winerror == 535:  # ERROR_PIPE_CONNECTED
                                connected = True
                            elif exc.winerror == 536:  # ERROR_PIPE_LISTENING
                                self._stop.wait(0.025)
                            else:
                                raise
                    if connected and not self._stop.is_set():
                        self._serve_stage = "handle-client"
                        self._handle_client(pipe, win32api, win32con, win32file, win32pipe, win32security, win32cred)
                finally:
                    with self._pipe_lock:
                        self._pipe = None
                    try:
                        win32pipe.DisconnectNamedPipe(pipe)
                    except Exception:
                        pass
                    pipe.Close()
        except Exception as exc:
            # Keep the endpoint fail-closed; retain only non-sensitive type/code
            # diagnostics so native Windows startup failures can be distinguished.
            code = getattr(exc, "winerror", None)
            attribute = getattr(exc, "name", None)
            self._serve_failure = (type(exc).__name__, code if isinstance(code, int) else None,
                                   self._serve_stage, attribute if isinstance(attribute, str) else None)
            return
        finally:
            try:
                win32security.LocalFree(descriptor)
            except Exception:
                pass

    def _handle_client(self, pipe, win32api, win32con, win32file, win32pipe, win32security, win32cred) -> None:
        stage = "read-header"
        try:
            # The client must write first so Windows associates its token with this
            # pipe instance; authentication happens before parsing or storing the secret.
            header = _read_exact(pipe, 4, self._stop, win32file, win32pipe)
            length = struct.unpack("<I", header)[0]
            if length < 2 or length > MAX_FRAME_BYTES:
                raise ValueError("request length is outside the supported limit")
            stage = "read-body"
            body = _read_exact(pipe, length, self._stop, win32file, win32pipe)
            stage = "authenticate-client"
            _authenticate_administrator(pipe, win32api, win32con, win32pipe, win32security)
            stage = "decode-request"
            operation, target, blob = decode_request(header + body, self.allowed_targets, self.deletable_targets)
            if operation == "store":
                stage = "write-credential"
                win32cred.CredWrite({
                    "Type": win32cred.CRED_TYPE_GENERIC,
                    "TargetName": target,
                    "CredentialBlob": blob,
                    "Persist": win32cred.CRED_PERSIST_LOCAL_MACHINE,
                    "UserName": "VeltrixEye MT5 bridge service",
                }, 0)
                stage = "read-back-credential"
                verified = win32cred.CredRead(target, win32cred.CRED_TYPE_GENERIC)
                stored_blob = verified.get("CredentialBlob") if isinstance(verified, dict) else None
                if (not isinstance(stored_blob, bytes) or verified.get("Type") != win32cred.CRED_TYPE_GENERIC
                        or verified.get("TargetName") != target or not hmac.compare_digest(stored_blob, blob)):
                    raise RuntimeError("Credential Manager write verification failed")
                response = encode_response(True, "stored")
            elif operation == "delete":
                stage = "delete-credential"
                win32cred.CredDelete(target, win32cred.CRED_TYPE_GENERIC, 0)
                stage = "verify-deleted-credential"
                try:
                    win32cred.CredRead(target, win32cred.CRED_TYPE_GENERIC)
                except Exception as exc:
                    if getattr(exc, "winerror", None) != 1168:  # ERROR_NOT_FOUND
                        raise
                else:
                    raise RuntimeError("Credential Manager deletion verification failed")
                response = encode_response(True, "deleted")
            else:  # decoder is deliberately closed over the supported operations.
                raise ValueError("credential request operation is unsupported")
        except PermissionError as exc:
            attribute = getattr(exc, "name", None)
            self._client_failure = (type(exc).__name__, getattr(exc, "winerror", None), stage,
                                    attribute if isinstance(attribute, str) else None)
            response = encode_response(False, "administrator_required")
        except Exception as exc:
            attribute = getattr(exc, "name", None)
            self._client_failure = (type(exc).__name__, getattr(exc, "winerror", None), stage,
                                    attribute if isinstance(attribute, str) else None)
            response = encode_response(False, "provisioning_refused")
        finally:
            # Drop mutable-frame references and never leave a client token active.
            header = b""
            body = b""
            blob = b""
            try:
                win32security.RevertToSelf()
            except Exception:
                pass
        # Send the same fixed refusal response after an authentication failure;
        # callers learn only that provisioning was denied, never why or any secret.
        # This also lets the operator client fail promptly instead of waiting for
        # its bounded read timeout on a valid but unelevated local connection.
        if "response" in locals() and not self._stop.is_set():
            try:
                stage = "write-response"
                win32file.WriteFile(pipe, response)
                stage = "wait-response-ack"
                ack = _read_exact(pipe, len(RESPONSE_ACK), self._stop, win32file, win32pipe, timeout_seconds=2.0)
                if ack != RESPONSE_ACK:
                    raise ValueError("credential client response acknowledgement is invalid")
            except Exception as exc:
                attribute = getattr(exc, "name", None)
                self._client_failure = (type(exc).__name__, getattr(exc, "winerror", None), stage,
                                        attribute if isinstance(attribute, str) else None)


def _send_operator_request(request: bytes) -> None:
    if os.name != "nt":
        raise RuntimeError("credential provisioning requires Windows")
    pywintypes, _win32api, win32con, win32file, win32pipe, _win32security, _win32cred = _win32_modules()
    try:
        win32pipe.WaitNamedPipe(PIPE_NAME, 5_000)
        pipe = win32file.CreateFile(
            PIPE_NAME, win32con.GENERIC_READ | win32con.GENERIC_WRITE, 0, None,
            win32con.OPEN_EXISTING, 0, None,
        )
        try:
            win32pipe.SetNamedPipeHandleState(pipe, win32pipe.PIPE_READMODE_BYTE, None, None)
            win32file.WriteFile(pipe, request)
            header = _read_exact(pipe, 4, threading.Event(), win32file, win32pipe)
            length = struct.unpack("<I", header)[0]
            if length < 2 or length > 256:
                raise RuntimeError("credential provisioner response is invalid")
            response = header + _read_exact(pipe, length, threading.Event(), win32file, win32pipe)
            win32file.WriteFile(pipe, RESPONSE_ACK)
            decode_response(response)
        finally:
            pipe.Close()
    except pywintypes.error:
        raise RuntimeError("service credential provisioning endpoint is unavailable") from None


def provision_from_operator(target: str, kind: str, secret: str) -> None:
    request = encode_request(target, kind, secret)
    try:
        _send_operator_request(request)
    finally:
        request = b""


def delete_from_operator(target: str) -> None:
    request = encode_delete_request(target)
    try:
        _send_operator_request(request)
    finally:
        request = b""
