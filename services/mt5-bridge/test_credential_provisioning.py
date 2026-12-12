import json
import struct
import threading
import unittest
from unittest.mock import patch

from credential_provisioning import (
    MAX_FRAME_BYTES,
    PROTOCOL,
    RESPONSE_ACK,
    CredentialProvisioningServer,
    _authenticate_administrator,
    _verify_service_identity,
    credential_blob,
    decode_request,
    decode_response,
    encode_delete_request,
    encode_request,
    encode_response,
)


class CredentialProvisioningProtocolTests(unittest.TestCase):
    def test_text_and_aes256_inputs_are_bounded_and_normalized(self):
        self.assertEqual(credential_blob("text", "fixture-only-secret"), b"fixture-only-secret")
        self.assertEqual(credential_blob("aes256", "ab" * 32), bytes.fromhex("ab" * 32))
        for kind, secret in (("text", ""), ("aes256", "ab" * 31), ("aes256", "gg" * 32), ("unrestricted", "x")):
            with self.subTest(kind=kind):
                with self.assertRaises(ValueError):
                    credential_blob(kind, secret)

    def test_round_trip_uses_exact_configured_target_and_kind(self):
        frame = encode_request("Fixture/Password", "text", "fixture-only-secret")
        self.assertLessEqual(struct.unpack("<I", frame[:4])[0], MAX_FRAME_BYTES)
        self.assertEqual(decode_request(frame, {"Fixture/Password": "text"}),
                         ("store", "Fixture/Password", b"fixture-only-secret"))
        with self.assertRaisesRegex(ValueError, "not configured"):
            decode_request(frame, {"Fixture/Other": "text"})
        with self.assertRaisesRegex(ValueError, "kind"):
            decode_request(encode_request("Fixture/Password", "text", "fixture-only-secret"),
                           {"Fixture/Password": "aes256"})

    def test_delete_operation_is_allowlisted_and_cannot_select_execution_mode(self):
        frame = encode_delete_request("VeltrixEye/Verification/test-target")
        self.assertEqual(decode_request(frame, {"VeltrixEye/Verification/test-target": "text"},
                                        frozenset({"VeltrixEye/Verification/test-target"})),
                         ("delete", "VeltrixEye/Verification/test-target", None))
        with self.assertRaisesRegex(ValueError, "deletion"):
            decode_request(frame, {"VeltrixEye/Verification/test-target": "text"})
        body = json.dumps({"protocol": PROTOCOL, "operation": "execution",
                           "target": "VeltrixEye/Verification/test-target"}).encode()
        with self.assertRaisesRegex(ValueError, "unsupported"):
            decode_request(struct.pack("<I", len(body)) + body,
                           {"VeltrixEye/Verification/test-target": "text"})

    def test_rejects_duplicate_keys_unknown_fields_bad_framing_and_protocol(self):
        bad_bodies = [
            b'{"protocol":"' + PROTOCOL.encode() + b'","protocol":"' + PROTOCOL.encode() + b'","target":"t","kind":"text","secret":"x"}',
            json.dumps({"protocol": PROTOCOL, "target": "t", "kind": "text", "secret": "x", "extra": "no"}).encode(),
            json.dumps({"protocol": "unknown", "target": "t", "kind": "text", "secret": "x"}).encode(),
        ]
        for body in bad_bodies:
            frame = struct.pack("<I", len(body)) + body
            with self.subTest(body=body):
                with self.assertRaises(ValueError):
                    decode_request(frame, {"t": "text"})
        with self.assertRaises(ValueError):
            decode_request(struct.pack("<I", 100) + b"{}", {"t": "text"})
        with self.assertRaises(ValueError):
            decode_request(b"\x00\x00\x00\x00", {"t": "text"})

    def test_service_side_writer_stores_only_allowlisted_blob_and_returns_fixed_response(self):
        request = encode_request("Fixture/Password", "text", "fixture-only-secret") + RESPONSE_ACK

        class FakePipeIo:
            def __init__(self):
                self.remaining = request
                self.response = None
            def ReadFile(self, _pipe, count):
                chunk, self.remaining = self.remaining[:count], self.remaining[count:]
                return 0, chunk
            def WriteFile(self, _pipe, response):
                self.response = response

        class FakeCred:
            CRED_TYPE_GENERIC = 1
            CRED_PERSIST_LOCAL_MACHINE = 2
            def __init__(self): self.row = None
            def CredWrite(self, row, _flags): self.row = dict(row)
            def CredRead(self, target, kind):
                if self.row is None or self.row["TargetName"] != target or self.row["Type"] != kind:
                    raise RuntimeError("missing")
                return self.row

        io, cred = FakePipeIo(), FakeCred()
        security = type("FakeSecurity", (), {"RevertToSelf": staticmethod(lambda: None)})()
        server = CredentialProvisioningServer({"Fixture/Password": "text"}, r"NT SERVICE\VeltrixEyeMT5Bridge")
        with patch("credential_provisioning._authenticate_administrator"):
            server._handle_client(object(), object(), object(), io, object(), security, cred)
        self.assertEqual(cred.row["CredentialBlob"], b"fixture-only-secret")
        self.assertEqual(cred.row["TargetName"], "Fixture/Password")
        decode_response(io.response)

    def test_provisioning_only_delete_removes_only_its_configured_target(self):
        target = "VeltrixEye/Verification/test-target"
        request = encode_delete_request(target) + RESPONSE_ACK

        class FakePipeIo:
            def __init__(self):
                self.remaining = request
                self.response = None
            def ReadFile(self, _pipe, count):
                chunk, self.remaining = self.remaining[:count], self.remaining[count:]
                return 0, chunk
            def WriteFile(self, _pipe, response): self.response = response

        class FakeCred:
            CRED_TYPE_GENERIC = 1
            def __init__(self): self.targets = {target: b"synthetic"}; self.deleted = []
            def CredDelete(self, name, _kind, _flags):
                self.deleted.append(name)
                self.targets.pop(name, None)
            def CredRead(self, name, _kind):
                if name in self.targets:
                    return {"TargetName": name, "CredentialBlob": self.targets[name], "Type": 1}
                error = RuntimeError("not found")
                error.winerror = 1168
                raise error

        io, cred = FakePipeIo(), FakeCred()
        security = type("FakeSecurity", (), {"RevertToSelf": staticmethod(lambda: None)})()
        server = CredentialProvisioningServer({target: "text"}, r"NT SERVICE\VeltrixEyeMT5Bridge",
                                              deletable_targets=frozenset({target}))
        with patch("credential_provisioning._authenticate_administrator"):
            server._handle_client(object(), object(), object(), io, object(), security, cred)
        self.assertEqual(cred.deleted, [target])
        self.assertEqual(cred.targets, {})
        decode_response(io.response)

    def test_unelevated_pipe_client_gets_fixed_refusal_without_credential_write(self):
        request = encode_request("Fixture/Password", "text", "fixture-only-secret") + RESPONSE_ACK

        class FakePipeIo:
            def __init__(self):
                self.remaining = request
                self.response = None
            def ReadFile(self, _pipe, count):
                chunk, self.remaining = self.remaining[:count], self.remaining[count:]
                return 0, chunk
            def WriteFile(self, _pipe, response):
                self.response = response

        class FakeCred:
            CRED_TYPE_GENERIC = 1
            CRED_PERSIST_LOCAL_MACHINE = 2
            def __init__(self): self.row = None
            def CredWrite(self, row, _flags): self.row = dict(row)
            def CredRead(self, _target, _kind): return self.row

        io, cred = FakePipeIo(), FakeCred()
        security = type("FakeSecurity", (), {"RevertToSelf": staticmethod(lambda: None)})()
        server = CredentialProvisioningServer({"Fixture/Password": "text"}, r"NT SERVICE\VeltrixEyeMT5Bridge")
        with patch("credential_provisioning._authenticate_administrator", side_effect=PermissionError("not elevated")):
            server._handle_client(object(), object(), object(), io, object(), security, cred)
        self.assertIsNone(cred.row)
        with self.assertRaisesRegex(RuntimeError, "refused"):
            decode_response(io.response)

    def test_service_identity_requires_matching_scm_account_token_sid_and_service_sid(self):
        import sys
        from types import SimpleNamespace
        account = r"EXAMPLE\bridge$"
        token = SimpleNamespace(Close=lambda: None)
        membership_token = SimpleNamespace(Close=lambda: None)
        service_handle = object()
        manager_handle = object()
        fake_service = SimpleNamespace(
            SC_MANAGER_CONNECT=1, SERVICE_QUERY_CONFIG=2,
            OpenSCManager=lambda *_args: manager_handle,
            OpenService=lambda *_args: service_handle,
            QueryServiceConfig=lambda _service: (0, 0, 0, "", "", 0, (), account, "Bridge"),
            CloseServiceHandle=lambda _handle: None,
        )
        fake_security = SimpleNamespace(
            TokenUser=1, SecurityImpersonation=2,
            OpenProcessToken=lambda *_args: token,
            DuplicateToken=lambda *_args: membership_token,
            GetTokenInformation=lambda *_args: ("account-sid", 0),
            LookupAccountName=lambda _system, name: ("account-sid" if name == account else "service-sid", "", 1),
            CheckTokenMembership=lambda *_args: True,
        )
        fake_api = SimpleNamespace(GetCurrentProcess=lambda: 10)
        fake_con = SimpleNamespace(TOKEN_QUERY=8, TOKEN_DUPLICATE=2)
        with patch.dict(sys.modules, {"win32service": fake_service}):
            _verify_service_identity(account, "VeltrixEyeMT5Bridge", fake_api, fake_con, fake_security)
            fake_service.QueryServiceConfig = lambda _service: (0, 0, 0, "", "", 0, (), "EXAMPLE\other$", "Bridge")
            with self.assertRaisesRegex(RuntimeError, "SCM service account"):
                _verify_service_identity(account, "VeltrixEyeMT5Bridge", fake_api, fake_con, fake_security)

    def test_pipe_auth_requires_elevated_admin_and_always_reverts_impersonation(self):
        token = type("Token", (), {"Close": lambda self: None})()
        calls = []
        api = type("Api", (), {"GetCurrentThread": staticmethod(lambda: 7)})()
        con = type("Con", (), {"TOKEN_QUERY": 8})()
        pipe = type("Pipe", (), {"ImpersonateNamedPipeClient": staticmethod(lambda _pipe: calls.append("impersonate"))})()

        def security(elevation):
            return type("Security", (), {
                "WinBuiltinAdministratorsSid": 26,
                "TokenElevation": 20,
                "ImpersonateNamedPipeClient": staticmethod(lambda _pipe: calls.append("impersonate")),
                "OpenThreadToken": staticmethod(lambda *_args: token),
                "CreateWellKnownSid": staticmethod(lambda _sid: "admins"),
                "CheckTokenMembership": staticmethod(lambda _token, _sid: True),
                "GetTokenInformation": staticmethod(lambda *_args: elevation),
                "RevertToSelf": staticmethod(lambda: calls.append("revert")),
            })()

        _authenticate_administrator(object(), api, con, pipe, security(1))
        self.assertEqual(calls, ["impersonate", "revert"])
        calls.clear()
        with self.assertRaisesRegex(PermissionError, "elevated administrator"):
            _authenticate_administrator(object(), api, con, pipe, security((0,)))
        self.assertEqual(calls, ["impersonate", "revert"])
        calls.clear()
        non_admin = security(1)
        non_admin.CheckTokenMembership = lambda _token, sid: sid != "admins"
        with self.assertRaisesRegex(PermissionError, "administrator client"):
            _authenticate_administrator(object(), api, con, pipe, non_admin)
        self.assertEqual(calls, ["impersonate", "revert"])

    def test_client_accepts_only_fixed_success_response(self):
        decode_response(encode_response(True, "stored"))
        with self.assertRaisesRegex(RuntimeError, "refused"):
            decode_response(encode_response(False, "provisioning_refused"))
        with self.assertRaises(RuntimeError):
            decode_response(b"\x01\x00\x00\x00x")


if __name__ == "__main__":
    unittest.main()
