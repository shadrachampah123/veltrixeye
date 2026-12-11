"""Windows-only Credential Provisioning integration checks.

The named-pipe test uses real Windows named-pipe and client-token APIs, but
substitutes the service identity gate and Credential Manager writer. It does
not prove a real installed service can use its own Credential Manager profile.
"""
import os
import sys
import threading
import time
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch

import credential_provisioning as provisioning


@unittest.skipUnless(os.name == "nt", "requires native Windows and pywin32")
class CredentialProvisioningWindowsApiTests(unittest.TestCase):
    def test_real_process_token_mismatch_is_rejected_even_when_scm_configuration_matches(self):
        modules = provisioning._win32_modules()
        _pywintypes, win32api, win32con, _win32file, _win32pipe, win32security, _win32cred = modules
        system_sid, _domain, _kind = win32security.LookupAccountName(None, "NT AUTHORITY\\SYSTEM")
        process_token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
        try:
            current_sid = win32security.GetTokenInformation(process_token, win32security.TokenUser)[0]
        finally:
            process_token.Close()
        if current_sid == system_sid:
            self.skipTest("test process is SYSTEM; no known nonmatching built-in identity is available")

        manager, service = object(), object()
        fake_scm = SimpleNamespace(
            SC_MANAGER_CONNECT=1,
            SERVICE_QUERY_CONFIG=2,
            OpenSCManager=lambda *_args: manager,
            OpenService=lambda *_args: service,
            QueryServiceConfig=lambda _service: (0, 0, 0, "", "", 0, (), "NT AUTHORITY\\SYSTEM", "Fixture"),
            CloseServiceHandle=lambda _handle: None,
        )
        with patch.dict(sys.modules, {"win32service": fake_scm}):
            with self.assertRaisesRegex(RuntimeError, "not running as the configured bridge service account"):
                provisioning._verify_service_identity(
                    "NT AUTHORITY\\SYSTEM", "VeltrixEyeMT5Bridge", win32api, win32con, win32security,
                )

    def test_real_named_pipe_client_server_auth_and_idle_shutdown_are_bounded(self):
        real_modules = provisioning._win32_modules()
        pywintypes, win32api, win32con, win32file, win32pipe, win32security, _real_win32cred = real_modules
        process_token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
        try:
            current_sid = win32security.GetTokenInformation(process_token, win32security.TokenUser)[0]
        finally:
            process_token.Close()

        class MemoryCredentialStore:
            CRED_TYPE_GENERIC = 1
            CRED_PERSIST_LOCAL_MACHINE = 2

            def __init__(self):
                self.rows = {}
                self.lock = threading.Lock()

            def CredWrite(self, row, _flags):
                with self.lock:
                    self.rows[row["TargetName"]] = dict(row)

            def CredRead(self, target, kind):
                with self.lock:
                    row = self.rows.get(target)
                    if row is None or row["Type"] != kind:
                        raise RuntimeError("test credential row missing")
                    return dict(row)

        memory_store = MemoryCredentialStore()
        modules_with_mocked_credwrite = (*real_modules[:-1], memory_store)
        fake_service_sid = lambda _security, _account: current_sid
        test_pipe_name = provisioning.PIPE_NAME + ".test." + uuid.uuid4().hex
        server = provisioning.CredentialProvisioningServer(
            {"Fixture/WindowsPipe": "text"}, r"NT SERVICE\\VeltrixEyeMT5Bridge", "VeltrixEyePipeProbe",
        )
        original_pipe_name = provisioning.PIPE_NAME
        with patch.object(provisioning, "PIPE_NAME", test_pipe_name), \
             patch.object(provisioning, "_win32_modules", return_value=modules_with_mocked_credwrite), \
             patch.object(provisioning, "_sid_for_account", side_effect=fake_service_sid):
            # Start the real Win32 named-pipe loop directly to isolate transport
            # and client-token checks from the installed-service identity gate.
            server._thread = threading.Thread(target=server._serve, name="test-real-windows-pipe", daemon=True)
            server._thread.start()
            if not server._ready.wait(5.0):
                failure = server._serve_failure
                server.stop(timeout_seconds=1.5)
                self.fail(f"real Windows pipe server did not become ready (safe diagnostic={failure})")
            self.assertTrue(server._thread.is_alive())

            token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
            try:
                admin_sid = win32security.CreateWellKnownSid(win32security.WinBuiltinAdministratorsSid)
                # None asks Windows to check the effective token (the current
                # process token here), avoiding passing a primary token handle.
                member = bool(win32security.CheckTokenMembership(None, admin_sid))
                elevation_class = getattr(win32security, "TokenElevation", 20)
                elevation = win32security.GetTokenInformation(token, elevation_class)
                if isinstance(elevation, dict):
                    elevated = elevation.get("TokenIsElevated") == 1
                elif isinstance(elevation, (tuple, list)):
                    elevated = len(elevation) == 1 and elevation[0] == 1
                else:
                    elevated = elevation == 1
            finally:
                token.Close()

            started = time.monotonic()
            try:
                provisioning.provision_from_operator("Fixture/WindowsPipe", "text", "windows-fixture-secret")
            except Exception as exc:
                if member and elevated:
                    diagnostics = (server._client_failure, server._serve_failure, server._serve_stage)
                    server.stop(timeout_seconds=1.5)
                    self.fail(f"elevated admin pipe request failed ({type(exc).__name__}, safe diagnostics={diagnostics})")
                self.assertIsInstance(exc, RuntimeError)
                self.assertIn("provisioning was refused", str(exc))
                self.assertEqual(memory_store.rows, {}, "an unelevated/non-administrator token must not write credentials")
            else:
                self.assertTrue(member and elevated, "server accepted a non-elevated/non-administrator token")
                self.assertLess(time.monotonic() - started, 5.0, "authorized pipe request exceeded its client deadline")
                self.assertEqual(memory_store.rows["Fixture/WindowsPipe"]["CredentialBlob"], b"windows-fixture-secret")

            server_thread = server._thread
            stop_started = time.monotonic()
            server.stop(timeout_seconds=1.5)
            self.assertLess(time.monotonic() - stop_started, 1.5, "pipe server shutdown exceeded its deadline")
            self.assertFalse(server_thread.is_alive(), "pipe server thread survived bounded shutdown")
        # Keep this explicit: the test substitutes both service-SID resolution
        # and the credential store, and therefore does not establish service-profile access.
        self.assertNotEqual(original_pipe_name, test_pipe_name)


if __name__ == "__main__":
    unittest.main()
