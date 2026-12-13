"""Regression tests for selected-interpreter Windows service runtime discovery."""
from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("Resolve-PythonRuntime.py")
_spec = importlib.util.spec_from_file_location("bridge_python_runtime", MODULE_PATH)
assert _spec is not None and _spec.loader is not None
runtime = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(runtime)


class PythonRuntimeResolutionTests(unittest.TestCase):
    def test_runtime_dll_is_derived_from_the_selected_base_prefix(self):
        with tempfile.TemporaryDirectory() as temporary:
            selected_base = Path(temporary) / "selected-python"
            selected_base.mkdir()
            dll = selected_base / "python311.dll"
            dll.touch()

            resolved_base, resolved_dll = runtime.resolve_runtime_dll(str(selected_base), 3, 11)

            self.assertEqual(resolved_base, selected_base.resolve())
            self.assertEqual(resolved_dll, dll.resolve())

    def test_missing_selected_dll_is_diagnostic_and_never_falls_back(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            selected_base = root / "selected-python"
            alternate_base = root / "another-python"
            selected_base.mkdir()
            alternate_base.mkdir()
            (alternate_base / "python311.dll").touch()

            with self.assertRaisesRegex(FileNotFoundError, "no alternate Python installation was searched") as raised:
                runtime.resolve_runtime_dll(str(selected_base), 3, 11)

            self.assertIn(str(selected_base.resolve() / "python311.dll"), str(raised.exception))
            self.assertNotIn(str(alternate_base), str(raised.exception))

    def test_actual_interpreter_uses_sys_base_prefix_without_fallback(self):
        if os.name != "nt":
            self.skipTest("Windows Python runtime DLL layout")
        layout = runtime.current_runtime_layout()
        expected = Path(sys.base_prefix).resolve()
        self.assertEqual(Path(layout["base_prefix"]), expected)
        self.assertEqual(Path(layout["python_dll"]).parent, expected)
        self.assertTrue(Path(layout["python_dll"]).is_file())

    def test_service_install_scopes_runtime_path_and_preserves_security_configuration(self):
        installer = (MODULE_PATH.parent / "Install-BridgeService.ps1").read_text(encoding="utf-8")
        integration = (MODULE_PATH.parent / "Test-InstalledProvisioningService.ps1").read_text(encoding="utf-8")
        self.assertIn("Resolve-PythonRuntime.py", installer)
        self.assertIn("sys.base_prefix", MODULE_PATH.read_text(encoding="utf-8"))
        self.assertIn("$servicePathEntry = 'PATH=' + $pythonBasePrefix", installer)
        self.assertIn("-PropertyType MultiString", installer)
        self.assertIn("$machinePathBefore", integration)
        self.assertIn("machine-wide PATH", integration)
        self.assertIn("Assert-InstalledAcls", integration)
        self.assertIn("sidtype $serviceName unrestricted", installer)
        self.assertNotIn("Environment]::SetEnvironmentVariable('Path',", installer)


if __name__ == "__main__":
    unittest.main()
