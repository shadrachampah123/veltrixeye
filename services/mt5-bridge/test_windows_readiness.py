"""Windows-only dependency and Credential Manager adapter checks; no terminal or broker calls."""
import os
import unittest
from unittest.mock import patch

from bridge import read_windows_credential


@unittest.skipUnless(os.name == "nt", "Windows bridge dependency check")
class WindowsDependencyReadinessTests(unittest.TestCase):
    def test_pinned_windows_packages_import_without_initializing_a_terminal(self):
        import MetaTrader5
        import win32cred
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        self.assertTrue(callable(AESGCM))
        self.assertTrue(callable(MetaTrader5.initialize))
        self.assertTrue(callable(MetaTrader5.shutdown))
        self.assertTrue(callable(MetaTrader5.account_info))
        self.assertTrue(callable(MetaTrader5.order_send))
        self.assertTrue(callable(win32cred.CredRead))
        self.assertTrue(hasattr(win32cred, "CRED_TYPE_GENERIC"))

    def test_credential_lookup_uses_named_generic_target_and_returns_bytes(self):
        import win32cred

        with patch.object(win32cred, "CredRead", return_value={
                "Type": win32cred.CRED_TYPE_GENERIC,
                "TargetName": "VeltrixEye-Test-Credential",
                "CredentialBlob": b"test-only-not-a-broker-secret",
        }) as read:
            self.assertEqual(read_windows_credential("VeltrixEye-Test-Credential"), b"test-only-not-a-broker-secret")
        read.assert_called_once_with("VeltrixEye-Test-Credential", win32cred.CRED_TYPE_GENERIC)

    def test_credential_provisioning_writes_only_a_generic_credential(self):
        import win32cred
        from unittest.mock import patch
        from provision_credential import store_credential

        from unittest.mock import patch
        with patch.object(win32cred, "CredWrite") as direct_write, patch(
                "provision_credential.provision_from_operator") as send_to_service:
            result = store_credential("VeltrixEye-Test-Key", "text", "test-only-secret-value")
        direct_write.assert_not_called()
        send_to_service.assert_called_once_with("VeltrixEye-Test-Key", "text", "test-only-secret-value")
        self.assertIsNone(result)

    def test_credential_lookup_fails_closed_for_missing_or_invalid_payload(self):
        import win32cred

        with patch.object(win32cred, "CredRead", return_value={}):
            with self.assertRaisesRegex(RuntimeError, "credential unavailable"):
                read_windows_credential("VeltrixEye-Missing-Credential")
        with patch.object(win32cred, "CredRead", return_value={"CredentialBlob": "not-bytes"}):
            with self.assertRaisesRegex(RuntimeError, "credential unavailable"):
                read_windows_credential("VeltrixEye-Invalid-Credential")


@unittest.skipUnless(os.name == "nt", "SCM host requires Windows")
class WindowsServiceHostTests(unittest.TestCase):
    def test_service_host_exposes_start_stop_and_scm_identity(self):
        import windows_service
        service = windows_service.VeltrixEyeMT5BridgeService
        self.assertEqual(service._svc_name_, "VeltrixEyeMT5Bridge")
        self.assertEqual(service._svc_display_name_, "VeltrixEye MT5 Bridge")
        self.assertTrue(callable(service.SvcDoRun))
        self.assertTrue(callable(service.SvcStop))

    def test_install_remove_and_firewall_runbooks_are_checked_in(self):
        from pathlib import Path
        root = Path(__file__).resolve().parents[2]
        self.assertTrue((root / "scripts/mt5-bridge/Install-BridgeService.ps1").is_file())
        self.assertTrue((root / "scripts/mt5-bridge/Remove-BridgeService.ps1").is_file())
        self.assertTrue((root / "scripts/mt5-bridge/Set-BridgeFirewallRule.ps1").is_file())


if __name__ == "__main__":
    unittest.main()
