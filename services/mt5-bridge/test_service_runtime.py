"""Isolated lifecycle and listener-policy regression tests (no Windows SCM required)."""
import multiprocessing
import os
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from bridge import (_service_environment, create_tls_server, env_config, mutation_enablement_allowed,
                    provisioning_only_settings, run_bridge, service_startup_mode, validate_bind_host)
from service_runtime import BridgeInstanceLock, serve_until_stopped


def _hold_lock(path, acquired, release):
    lock = BridgeInstanceLock(path)
    lock.acquire()
    acquired.set()
    release.wait(10)
    lock.release()


class _FakeService:
    def __init__(self, events): self.events = events
    def start_heartbeat(self): self.events.append("heartbeat-start")
    def stop_heartbeat(self, timeout_seconds=30): self.events.append("heartbeat-stop")


class _FakeTerminal:
    def __init__(self, events): self.events = events
    def shutdown(self): self.events.append("terminal-shutdown")


class _FakeServer:
    def __init__(self, events):
        self.events = events
        self.stop = threading.Event()
    def serve_forever(self, poll_interval):
        self.events.append("listener-start")
        self.stop.wait(2)
    def shutdown(self):
        self.events.append("listener-stop")
        self.stop.set()
    def server_close(self): self.events.append("listener-close")


class WindowsServiceRuntimeTests(unittest.TestCase):
    def test_instance_lock_prevents_a_second_process_owner(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "bridge.sqlite3")
            first = BridgeInstanceLock(path)
            second = BridgeInstanceLock(path)
            first.acquire()
            try:
                with self.assertRaisesRegex(RuntimeError, "another bridge instance"):
                    second.acquire()
            finally:
                first.release()
            second.acquire()
            second.release()

    def test_terminal_identity_lock_prevents_different_journals_for_same_terminal(self):
        with tempfile.TemporaryDirectory() as directory:
            first = BridgeInstanceLock(os.path.join(directory, "a.sqlite3"), "C:/MT5/terminal64.exe", directory)
            second = BridgeInstanceLock(os.path.join(directory, "b.sqlite3"), "c:/mt5/terminal64.exe", directory)
            first.acquire()
            try:
                with self.assertRaisesRegex(RuntimeError, "another bridge instance"):
                    second.acquire()
            finally:
                first.release()
            second.acquire()
            second.release()

    def test_instance_lock_excludes_a_separate_process(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "bridge.sqlite3")
            context = multiprocessing.get_context("spawn")
            acquired = context.Event()
            release = context.Event()
            process = context.Process(target=_hold_lock, args=(path, acquired, release))
            process.start()
            try:
                self.assertTrue(acquired.wait(8), "lock holder child failed to acquire the journal lock")
                with self.assertRaisesRegex(RuntimeError, "another bridge instance"):
                    BridgeInstanceLock(path).acquire()
            finally:
                release.set()
                process.join(10)
                if process.is_alive():
                    process.terminate()
                    process.join()
            self.assertEqual(process.exitcode, 0)

    def test_credential_provisioner_starts_before_listener_and_stops_during_shutdown(self):
        class Provisioner:
            def start(self): events.append("provisioner-start")
            def stop(self, timeout_seconds): events.append(("provisioner-stop", timeout_seconds))

        events = []
        server = _FakeServer(events)
        service = _FakeService(events)
        terminal = _FakeTerminal(events)
        stop = threading.Event()
        worker = threading.Thread(target=serve_until_stopped,
                                  kwargs={"server": server, "service": service, "terminal": terminal,
                                          "stop_event": stop, "credential_provisioner": Provisioner()})
        worker.start()
        deadline = time.time() + 2
        while "listener-start" not in events and time.time() < deadline:
            time.sleep(0.005)
        stop.set()
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(events[0], "provisioner-start")
        self.assertLess(events.index(("provisioner-stop", 5.0)), events.index("listener-stop"))
        self.assertEqual(events[-1], "terminal-shutdown")

    def test_controlled_stop_closes_listener_heartbeat_and_terminal(self):
        events = []
        server = _FakeServer(events)
        service = _FakeService(events)
        terminal = _FakeTerminal(events)
        stop = threading.Event()
        worker = threading.Thread(target=serve_until_stopped, args=(server, service, terminal, stop))
        worker.start()
        deadline = time.time() + 2
        while "listener-start" not in events and time.time() < deadline:
            time.sleep(0.005)
        stop.set()
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(events, ["heartbeat-start", "listener-start", "listener-stop", "listener-close",
                                  "heartbeat-stop", "terminal-shutdown"])

    def test_shutdown_deadline_does_not_race_terminal_shutdown_with_inflight_requests(self):
        class BusyServer(_FakeServer):
            def wait_for_requests(self, timeout_seconds):
                self.events.append(("bounded-drain", timeout_seconds))
                return False

        events = []
        server = BusyServer(events)
        service = _FakeService(events)
        terminal = _FakeTerminal(events)
        stop = threading.Event()
        worker = threading.Thread(target=lambda: self._run_expected_shutdown_failure(
            server, service, terminal, stop, events))
        worker.start()
        deadline = time.time() + 2
        while "listener-start" not in events and time.time() < deadline:
            time.sleep(0.005)
        stop.set()
        worker.join(3)
        self.assertFalse(worker.is_alive(), "shutdown must be bounded")
        self.assertIn(("bounded-drain", 0.05), events)
        self.assertNotIn("terminal-shutdown", events)

    @staticmethod
    def _run_expected_shutdown_failure(server, service, terminal, stop, events):
        try:
            serve_until_stopped(server, service, terminal, stop, drain_timeout_seconds=0.05)
        except RuntimeError:
            events.append("shutdown-failed-closed")

    def test_tls_listener_requires_client_certificates_and_tls12_or_higher(self):
        with tempfile.TemporaryDirectory() as directory:
            now = datetime.now(timezone.utc)
            ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "isolated test CA")])
            ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name).public_key(ca_key.public_key())
                  .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
                  .not_valid_after(now + timedelta(days=1)).add_extension(x509.BasicConstraints(ca=True, path_length=None), True)
                  .sign(ca_key, hashes.SHA256()))
            server_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            server_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
            server_cert = (x509.CertificateBuilder().subject_name(server_name).issuer_name(ca_name)
                           .public_key(server_key.public_key()).serial_number(x509.random_serial_number())
                           .not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(days=1))
                           .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), False)
                           .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
                           .sign(ca_key, hashes.SHA256()))
            ca_path = os.path.join(directory, "ca.pem")
            cert_path = os.path.join(directory, "server.pem")
            key_path = os.path.join(directory, "server-key.pem")
            with open(ca_path, "wb") as output: output.write(ca.public_bytes(serialization.Encoding.PEM))
            with open(cert_path, "wb") as output: output.write(server_cert.public_bytes(serialization.Encoding.PEM))
            with open(key_path, "wb") as output:
                output.write(server_key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                                      serialization.NoEncryption()))
            server = create_tls_server(object(), "127.0.0.1", 0, cert_path, key_path, ca_path)
            try:
                context = server.socket.context
                self.assertEqual(context.verify_mode, __import__("ssl").CERT_REQUIRED)
                self.assertEqual(context.minimum_version, __import__("ssl").TLSVersion.TLSv1_2)
            finally:
                server.server_close()

    def test_restore_marker_forces_mutations_off_until_operator_reconciliation(self):
        with tempfile.TemporaryDirectory() as directory:
            database = os.path.join(directory, "bridge.sqlite3")
            self.assertTrue(mutation_enablement_allowed(database, True))
            with open(database + ".restore-reconciliation-required", "w", encoding="ascii") as marker:
                marker.write("reconciliation_required=true\\n")
            self.assertFalse(mutation_enablement_allowed(database, True))
            self.assertFalse(mutation_enablement_allowed(database, False))

    def test_provisioning_only_settings_are_closed_synthetic_and_mutation_off(self):
        values = {
            "BRIDGE_STARTUP_MODE": "provisioning-only",
            "BRIDGE_SERVICE_ACCOUNT": r"NT SERVICE\VeltrixEyeMT5Bridge",
            "BRIDGE_PROVISIONING_ONLY_TARGET": "VeltrixEye/Verification/test-run",
        }
        self.assertEqual(service_startup_mode(values), "provisioning-only")
        self.assertEqual(provisioning_only_settings(values),
                         (r"NT SERVICE\VeltrixEyeMT5Bridge", "VeltrixEye/Verification/test-run"))
        with_runtime_paths = {**values, "SystemRoot": r"C:\Windows", "ProgramData": r"C:\ProgramData"}
        self.assertEqual(provisioning_only_settings(with_runtime_paths),
                         (r"NT SERVICE\VeltrixEyeMT5Bridge", "VeltrixEye/Verification/test-run"))
        for invalid in (
                {**values, "BRIDGE_BROKER": "Fixture"},
                {**values, "BRIDGE_MUTATIONS_ENABLED": "true"},
                {**values, "BRIDGE_PROVISIONING_ONLY_TARGET": "VeltrixEye/MT5/Password"},
                {**values, "BRIDGE_STARTUP_MODE": "unknown"}):
            with self.subTest(invalid=invalid), self.assertRaises(RuntimeError):
                provisioning_only_settings(invalid)

    def test_provisioning_only_run_never_constructs_execution_or_terminal_components(self):
        from unittest.mock import patch
        events = []
        environment = {
            "BRIDGE_STARTUP_MODE": "provisioning-only",
            "BRIDGE_SERVICE_ACCOUNT": r"NT SERVICE\VeltrixEyeMT5Bridge",
            "BRIDGE_PROVISIONING_ONLY_TARGET": "VeltrixEye/Verification/test-run",
        }
        stop = threading.Event()
        stop.set()

        class Provisioner:
            def __init__(self, targets, account, service_name="VeltrixEyeMT5Bridge", deletable_targets=frozenset()):
                events.append(("constructed", targets, account, service_name, deletable_targets))
            def start(self): events.append("pipe-start")
            def stop(self, timeout_seconds): events.append(("pipe-stop", timeout_seconds))

        with patch("bridge._service_environment", return_value=environment), \
             patch("bridge._registered_config_selects_provisioning_only", return_value=True), \
             patch("credential_provisioning.CredentialProvisioningServer", Provisioner), \
             patch("bridge.env_config", side_effect=AssertionError("execution config was evaluated")), \
             patch("bridge.MetaTrader5Terminal", side_effect=AssertionError("MT5 was initialized")), \
             patch("bridge.BridgeService", side_effect=AssertionError("order service was initialized")), \
             patch("bridge.create_tls_server", side_effect=AssertionError("execution listener was initialized")):
            run_bridge(stop)
        self.assertEqual(events[0], ("constructed", {"VeltrixEye/Verification/test-run": "text"},
                                     r"NT SERVICE\VeltrixEyeMT5Bridge", "VeltrixEyeMT5Bridge",
                                     frozenset({"VeltrixEye/Verification/test-run"})))
        self.assertEqual(events[1:], ["pipe-start", ("pipe-stop", 5.0)])

    def test_provisioning_only_cannot_be_selected_without_protected_service_config(self):
        from unittest.mock import patch
        environment = {
            "BRIDGE_STARTUP_MODE": "provisioning-only",
            "BRIDGE_SERVICE_ACCOUNT": r"NT SERVICE\VeltrixEyeMT5Bridge",
            "BRIDGE_PROVISIONING_ONLY_TARGET": "VeltrixEye/Verification/test-run",
        }
        with patch("bridge._service_environment", return_value=environment), \
             patch("bridge._registered_config_selects_provisioning_only", return_value=False):
            with self.assertRaisesRegex(RuntimeError, "protected installed-service configuration"):
                run_bridge(threading.Event())

    def test_env_config_is_demo_only_mutations_off_and_binds_login_to_account_ref(self):
        from unittest.mock import patch
        settings = {
            "BRIDGE_ACCOUNT_REF": "12345678", "BRIDGE_BROKER": "Fixture Broker",
            "BRIDGE_SERVER": "Fixture Server", "BRIDGE_DATABASE_PATH": "/tmp/bridge.sqlite3",
            "BRIDGE_TLS_CERT": "/tmp/server.pem", "BRIDGE_TLS_KEY": "/tmp/server-key.pem",
            "BRIDGE_CLIENT_CA": "/tmp/client-ca.pem", "MT5_TERMINAL_PATH": "/opt/terminal64.exe",
            "MT5_CREDENTIAL_TARGET": "test-only-target", "MT5_LOGIN": "12345678",
            "BRIDGE_SERVICE_ACCOUNT": r"NT SERVICE\VeltrixEyeMT5Bridge",
        }
        with patch.dict(os.environ, settings, clear=True), patch("bridge.APPROVED_EXNESS_DEMO_BINDINGS", frozenset({("Fixture Broker", "Fixture Server")})):
            config, *_ = env_config()
        self.assertFalse(config.mutation_enabled)
        self.assertEqual(config.account_ref, "12345678")
        settings["MT5_LOGIN"] = "0012345678"
        with patch.dict(os.environ, settings, clear=True), patch("bridge.APPROVED_EXNESS_DEMO_BINDINGS", frozenset({("Fixture Broker", "Fixture Server")})):
            with self.assertRaisesRegex(RuntimeError, "matching BRIDGE_ACCOUNT_REF"):
                env_config()

    def test_exact_broker_server_binding_fails_closed_until_code_allowlist_is_verified(self):
        from unittest.mock import patch
        settings = {
            "BRIDGE_ACCOUNT_REF": "12345678", "BRIDGE_BROKER": "Fixture Broker",
            "BRIDGE_SERVER": "Fixture Server", "BRIDGE_DATABASE_PATH": "/tmp/bridge.sqlite3",
            "BRIDGE_TLS_CERT": "/tmp/server.pem", "BRIDGE_TLS_KEY": "/tmp/server-key.pem",
            "BRIDGE_CLIENT_CA": "/tmp/client-ca.pem", "MT5_TERMINAL_PATH": "/opt/terminal64.exe",
            "MT5_CREDENTIAL_TARGET": "test-only-target", "MT5_LOGIN": "12345678",
            "BRIDGE_SERVICE_ACCOUNT": r"NT SERVICE\VeltrixEyeMT5Bridge",
        }
        with patch.dict(os.environ, settings, clear=True):
            with self.assertRaisesRegex(RuntimeError, "blocked pending operator verification"):
                env_config()
        for broker, server in (("Fixture Broker extra", "Fixture Server"), ("Fixture Broker", "fixture server")):
            with self.subTest(broker=broker, server=server), patch.dict(os.environ, {**settings, "BRIDGE_BROKER": broker, "BRIDGE_SERVER": server}, clear=True), patch(
                    "bridge.APPROVED_EXNESS_DEMO_BINDINGS", frozenset({("Fixture Broker", "Fixture Server")})):
                with self.assertRaisesRegex(RuntimeError, "blocked pending operator verification"):
                    env_config()

    def test_gmsa_account_shape_and_credential_targets_are_strict(self):
        from unittest.mock import patch
        settings = {
            "BRIDGE_ACCOUNT_REF": "12345678", "BRIDGE_BROKER": "Fixture Broker",
            "BRIDGE_SERVER": "Fixture Server", "BRIDGE_DATABASE_PATH": "/tmp/bridge.sqlite3",
            "BRIDGE_TLS_CERT": "/tmp/server.pem", "BRIDGE_TLS_KEY": "/tmp/server-key.pem",
            "BRIDGE_CLIENT_CA": "/tmp/client-ca.pem", "MT5_TERMINAL_PATH": "/opt/terminal64.exe",
            "MT5_CREDENTIAL_TARGET": "password-target", "MT5_LOGIN": "12345678",
            "BRIDGE_SERVICE_ACCOUNT": r"EXAMPLE\mt5bridge$",
        }
        for account in (r"EXAMPLE\\mt5bridge$", r"EXAMPLE\regular-user", r"LocalSystem"):
            with self.subTest(account=account), patch.dict(os.environ, {**settings, "BRIDGE_SERVICE_ACCOUNT": account}, clear=True), patch(
                    "bridge.APPROVED_EXNESS_DEMO_BINDINGS", frozenset({("Fixture Broker", "Fixture Server")})):
                with self.assertRaisesRegex(RuntimeError, "BRIDGE_SERVICE_ACCOUNT"):
                    env_config()
        with patch.dict(os.environ, {**settings, "BRIDGE_BACKUP_CREDENTIAL_TARGET": "backup-key-target"}, clear=True), patch(
                "bridge.APPROVED_EXNESS_DEMO_BINDINGS", frozenset({("Fixture Broker", "Fixture Server")})):
            config_values = env_config()
            self.assertFalse(config_values[0].mutation_enabled)
            self.assertEqual(config_values[-2], "")
            self.assertEqual(config_values[-1], "backup-key-target")
        for extras in (
                {"BRIDGE_PERMIT_CREDENTIAL_TARGET": "password-target"},
                {"BRIDGE_BACKUP_CREDENTIAL_TARGET": "backup-key-target", "BRIDGE_PERMIT_CREDENTIAL_TARGET": "backup-key-target"}):
            with patch.dict(os.environ, {**settings, **extras}, clear=True), patch(
                    "bridge.APPROVED_EXNESS_DEMO_BINDINGS", frozenset({("Fixture Broker", "Fixture Server")})):
                with self.assertRaisesRegex(RuntimeError, "distinct"):
                    env_config()

    def test_service_environment_discards_unrelated_inherited_secrets(self):
        from unittest.mock import patch
        with patch.dict(os.environ, {"BRIDGE_MUTATIONS_ENABLED": "false", "UNRELATED_SECRET": "must-not-leak"}, clear=True):
            values = _service_environment()
        self.assertEqual(values, {"BRIDGE_MUTATIONS_ENABLED": "false"})

    def test_private_listener_requires_explicit_approval_and_rejects_wildcards(self):
        self.assertEqual(validate_bind_host("127.0.0.1"), "127.0.0.1")
        self.assertEqual(validate_bind_host("10.20.30.40", True), "10.20.30.40")
        for host in ("0.0.0.0", "8.8.8.8", "192.168.1.10"):
            with self.subTest(host=host):
                with self.assertRaises(RuntimeError):
                    validate_bind_host(host, False)
        with self.assertRaises(RuntimeError):
            validate_bind_host("::1", True)
        with self.assertRaises(RuntimeError):
            validate_bind_host("10.20.30.40", False)


if __name__ == "__main__":
    unittest.main()
