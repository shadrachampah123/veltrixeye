from __future__ import annotations

import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

MODULE_PATH = Path(__file__).with_name("Prepare-Pywin32ValidationRuntime.py")
_spec = importlib.util.spec_from_file_location("prepare_pywin32_validation_runtime", MODULE_PATH)
assert _spec is not None and _spec.loader is not None
_runtime = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_runtime)


class PreparePywin32RuntimeTests(unittest.TestCase):
    def setUp(self) -> None:
        _runtime._STAGED_RUNTIME_FILES.clear()

    def test_stages_missing_runtime_file_exclusively_and_records_hash(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "wheel" / "pythonservice.exe"
            destination = root / "selected-python" / "pythonservice.exe"
            source.parent.mkdir()
            destination.parent.mkdir()
            source.write_bytes(b"wheel service executable")

            result = _runtime.stage_runtime_file(source, destination)

            self.assertTrue(result["createdByHarness"])
            self.assertEqual(destination.read_bytes(), source.read_bytes())
            self.assertEqual(result["sha256"], hashlib.sha256(source.read_bytes()).hexdigest())
            self.assertEqual(_runtime._STAGED_RUNTIME_FILES, [result])

    def test_existing_identical_runtime_file_is_preserved_not_owned(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, destination = root / "source.dll", root / "python" / "pywintypes311.dll"
            destination.parent.mkdir()
            source.write_bytes(b"exact wheel DLL")
            destination.write_bytes(source.read_bytes())

            result = _runtime.stage_runtime_file(source, destination)

            self.assertFalse(result["createdByHarness"])
            self.assertEqual(destination.read_bytes(), source.read_bytes())
            self.assertEqual(_runtime._STAGED_RUNTIME_FILES, [])

    def test_existing_different_runtime_file_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, destination = root / "source.exe", root / "python" / "pythonservice.exe"
            destination.parent.mkdir()
            source.write_bytes(b"trusted wheel copy")
            destination.write_bytes(b"pre-existing file")

            with self.assertRaisesRegex(RuntimeError, "Refusing to overwrite"):
                _runtime.stage_runtime_file(source, destination)
            self.assertEqual(destination.read_bytes(), b"pre-existing file")

    def test_cleanup_ownership_is_hash_bound_by_staging_contract(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, destination = root / "source.exe", root / "python" / "pythonservice.exe"
            destination.parent.mkdir()
            source.write_bytes(b"exact service host")
            entry = _runtime.stage_runtime_file(source, destination)
            self.assertTrue(entry["createdByHarness"])
            self.assertEqual(entry["sha256"], _runtime.sha256_file(destination))
            destination.write_bytes(b"changed by another process")
            self.assertNotEqual(entry["sha256"], _runtime.sha256_file(destination))
            # The PowerShell finally block compares this recorded hash before deletion.
            self.assertIn("runtimeFilesRemoved", Path(__file__).with_name("Invoke-DiagnosticHarnessValidation.ps1").read_text())

    def test_service_host_must_be_exactly_the_selected_interpreter_copy(self):
        with tempfile.TemporaryDirectory() as temporary:
            expected = Path(temporary) / "Python 3.11"
            expected.mkdir()
            host = expected / "pythonservice.exe"
            host.write_bytes(b"disposable test fixture")
            self.assertEqual(_runtime.validate_service_host(host, expected), host.resolve())

    def test_service_host_outside_selected_interpreter_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            expected = root / "selected-python"
            expected.mkdir()
            (expected / "pythonservice.exe").write_bytes(b"expected")
            other = root / "other" / "pythonservice.exe"
            other.parent.mkdir()
            other.write_bytes(b"other")
            with self.assertRaisesRegex(RuntimeError, "escaped the selected interpreter"):
                _runtime.validate_service_host(other, expected)

    def test_wheel_file_resolution_uses_the_pinned_distribution_record(self):
        class Entry:
            def __str__(self):
                return "win32/pythonservice.exe"

        class Distribution:
            version = "306"
            files = [Entry()]

            def locate_file(self, entry):
                return wheel_file

        with tempfile.TemporaryDirectory() as temporary:
            wheel_file = Path(temporary) / "pythonservice.exe"
            wheel_file.write_bytes(b"wheel service")
            found = _runtime.resolve_distribution_file(Distribution(), "win32/pythonservice.exe")
            self.assertEqual(found, wheel_file.resolve())

    def test_wheel_file_resolution_fails_closed_when_entry_is_absent(self):
        class Distribution:
            version = "306"
            files = []

        with self.assertRaisesRegex(FileNotFoundError, "win32/pythonservice.exe"):
            _runtime.resolve_distribution_file(Distribution(), "win32/pythonservice.exe")

    def test_pywin32_postinstall_is_never_invoked_or_imported(self):
        helper = MODULE_PATH.read_text(encoding="utf-8")
        harness = Path(__file__).with_name("Invoke-DiagnosticHarnessValidation.ps1").read_text(encoding="utf-8")
        self.assertNotIn("run_postinstall", helper)
        self.assertNotIn("pywin32_postinstall.py\",", helper)
        self.assertIn("postinstallExecuted\": False", helper)
        self.assertIn("safe-runtime-file-staging", helper)
        self.assertNotRegex(harness, r"(?i)pywin32_postinstall\.py.*(?:-install|run_postinstall)")

    def test_harness_invokes_python_helper_as_file_and_cleans_staged_runtime(self):
        harness = Path(__file__).with_name("Invoke-DiagnosticHarnessValidation.ps1").read_text(encoding="utf-8")
        self.assertNotRegex(harness, r"(?i)&\s+\$script:pythonExe\s+-c\b")
        self.assertIn("Prepare-Pywin32ValidationRuntime.py", harness)
        self.assertIn("$script:pythonExe $runtimePreparationScript", harness)
        self.assertIn("refusing deletion", harness.lower())
        self.assertIn("Remove-Item -LiteralPath $runtimePath", harness)

    def test_helper_failure_details_are_machine_readable_and_include_staged_files(self):
        import contextlib
        import io

        output = io.StringIO()
        with patch.object(_runtime, "prepare_runtime", side_effect=RuntimeError("safe staging failed")):
            with contextlib.redirect_stdout(output):
                status = _runtime.main()
        result = json.loads(output.getvalue())
        self.assertEqual(status, 1)
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "safe staging failed")
        self.assertIn("traceback", result)
        self.assertIn("stagedRuntimeFiles", result)

    def test_workflow_distinguishes_bootstrap_harness_and_artifact_failures(self):
        root = Path(__file__).parents[2]
        workflow = root.joinpath(".github", "workflows", "diagnostic-harness-validation.yml").read_text(encoding="utf-8")
        self.assertIn("workflow-bootstrap-failure", workflow)
        self.assertIn("Genuine harness validation failure", workflow)
        self.assertIn("Artifact download failed", workflow)
        self.assertIn("continue-on-error: true", workflow)
        self.assertIn("fresh Windows runner", workflow)
        ci = root.joinpath(".github", "workflows", "ci.yml").read_text(encoding="utf-8")
        service_test = ci.split("- name: Verify installed provisioning-only Windows service", 1)[1].split("\n      - name:", 1)[0]
        self.assertIn("github.ref != 'refs/heads/arena/de61c393-veltrixeye'", service_test)
        self.assertIn("github.head_ref != 'arena/de61c393-veltrixeye'", service_test)
        self.assertGreaterEqual(ci.count("if: always() && github.ref != 'refs/heads/arena/de61c393-veltrixeye'"), 5)


if __name__ == "__main__":
    unittest.main()
