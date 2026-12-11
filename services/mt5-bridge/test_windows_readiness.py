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

        self.assertTrue(callable(MetaTrader5.initialize))
        self.assertTrue(callable(MetaTrader5.shutdown))
        self.assertTrue(callable(MetaTrader5.account_info))
        self.assertTrue(callable(MetaTrader5.order_send))
        self.assertTrue(callable(win32cred.CredRead))
        self.assertTrue(hasattr(win32cred, "CRED_TYPE_GENERIC"))

    def test_credential_lookup_uses_named_generic_target_and_returns_bytes(self):
        import win32cred

        with patch.object(win32cred, "CredRead", return_value={"CredentialBlob": b"test-only-not-a-broker-secret"}) as read:
            self.assertEqual(read_windows_credential("VeltrixEye-Test-Credential"), b"test-only-not-a-broker-secret")
        read.assert_called_once_with("VeltrixEye-Test-Credential", win32cred.CRED_TYPE_GENERIC)

    def test_credential_lookup_fails_closed_for_missing_or_invalid_payload(self):
        import win32cred

        with patch.object(win32cred, "CredRead", return_value={}):
            with self.assertRaisesRegex(RuntimeError, "credential unavailable"):
                read_windows_credential("VeltrixEye-Missing-Credential")
        with patch.object(win32cred, "CredRead", return_value={"CredentialBlob": "not-bytes"}):
            with self.assertRaisesRegex(RuntimeError, "credential unavailable"):
                read_windows_credential("VeltrixEye-Invalid-Credential")


if __name__ == "__main__":
    unittest.main()
