"""Windows Service Control Manager host for the MT5 bridge.

Install/remove through scripts/mt5-bridge/Install-BridgeService.ps1 and
Remove-BridgeService.ps1. The service remains a separate process from the API.
"""
from __future__ import annotations

import logging
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bridge import configure_logging, run_bridge

SERVICE_NAME = "VeltrixEyeMT5Bridge"


if os.name == "nt":
    import servicemanager
    import win32event
    import win32service
    import win32serviceutil

    def _startup_marker(stage: str, detail: str = "") -> None:
        # Fixed labels and numeric OS error codes only; never serialize paths,
        # configuration values, exception messages, or environment contents.
        try:
            suffix = f"; {detail}" if detail else ""
            servicemanager.LogInfoMsg(f"VeltrixEye startup boundary: {stage}{suffix}")
        except Exception:
            return

    _startup_marker("service-module-imports-complete")

    def _probe_read_file(path: str) -> int | None:
        descriptor = None
        try:
            descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_BINARY", 0))
            os.read(descriptor, 1)
            return None
        except OSError as exc:
            return int(getattr(exc, "winerror", None) or exc.errno or 0)
        finally:
            if descriptor is not None:
                try:
                    os.close(descriptor)
                except OSError:
                    pass

    def _probe_read_directory(path: str) -> int | None:
        try:
            with os.scandir(path) as entries:
                next(entries, None)
            return None
        except OSError as exc:
            return int(getattr(exc, "winerror", None) or exc.errno or 0)

    def _probe_service_token_access_inner() -> None:
        """Perform harmless read probes using this actual SCM process token."""
        import ctypes
        import errno
        import stat
        import winreg

        failures: list[str] = []

        def check_file(category: str, path: str) -> None:
            code = _probe_read_file(path)
            _startup_marker(f"token-read-{category}", "result=pass" if code is None else f"result=fail; osError={code}")
            if code is not None:
                failures.append(category)

        executable = sys.executable
        check_file("service-image", executable)

        # Query the loaded interpreter DLL by module handle so this tests the
        # exact runtime selected by the service host, not a guessed PATH entry.
        try:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
            kernel32.GetModuleHandleW.restype = ctypes.c_void_p
            kernel32.GetModuleFileNameW.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_wchar), ctypes.c_uint]
            kernel32.GetModuleFileNameW.restype = ctypes.c_uint
            dll_name = f"python{sys.version_info.major}{sys.version_info.minor}.dll"
            module = kernel32.GetModuleHandleW(dll_name)
            buffer = ctypes.create_unicode_buffer(32768)
            length = kernel32.GetModuleFileNameW(module, buffer, len(buffer)) if module else 0
            if not length or length >= len(buffer):
                raise OSError(ctypes.get_last_error(), "loaded Python DLL path unavailable")
            loaded_dll = os.path.abspath(buffer.value)
            selected_base = os.path.normcase(os.path.abspath(sys.base_prefix))
            loaded_directory = os.path.normcase(os.path.dirname(loaded_dll))
            matches_selected_base = loaded_directory == selected_base
            _startup_marker("loaded-python-dll-selection",
                            "matches-selected-base-prefix=" + str(matches_selected_base).lower())
            if not matches_selected_base:
                raise RuntimeError("loaded Python DLL is outside selected sys.base_prefix")
            check_file("loaded-python-dll", loaded_dll)
        except Exception as exc:
            error_code = int(getattr(exc, "winerror", None) or getattr(exc, "errno", None) or 0)
            _startup_marker("token-read-loaded-python-dll", f"result=unavailable; osError={error_code}")
            failures.append("loaded-python-dll")

        venv_config = os.path.join(sys.prefix, "pyvenv.cfg")
        check_file("virtualenv-config", venv_config)

        module_paths: list[tuple[str, str]] = []
        for module_name in ("servicemanager", "win32service", "win32event", "win32serviceutil", "pywintypes"):
            module_object = sys.modules.get(module_name)
            module_path = getattr(module_object, "__file__", None) if module_object else None
            if module_path:
                module_paths.append((module_name, module_path))
        for module_name, module_path in module_paths:
            check_file("pywin32-" + module_name, module_path)

        bridge_root = Path(__file__).resolve().parent
        for filename in ("windows_service.py", "bridge.py", "service_runtime.py", "credential_provisioning.py"):
            check_file("bridge-source-" + filename.removesuffix(".py"), str(bridge_root / filename))

        readable_paths = 0
        inaccessible_paths = 0
        path_error_codes: set[int] = set()
        for search_path in sys.path:
            if not search_path:
                continue
            try:
                path_stat = os.stat(search_path)
                if stat.S_ISDIR(path_stat.st_mode):
                    error_code = _probe_read_directory(search_path)
                else:
                    error_code = _probe_read_file(search_path)
                if error_code is None:
                    readable_paths += 1
                else:
                    inaccessible_paths += 1
                    path_error_codes.add(error_code)
            except OSError as exc:
                if exc.errno not in (errno.ENOENT, errno.ENOTDIR):
                    inaccessible_paths += 1
                    path_error_codes.add(int(getattr(exc, "winerror", None) or exc.errno or 0))
        _startup_marker("token-read-python-search-paths",
                        f"readable={readable_paths}; inaccessible={inaccessible_paths}; osErrors={','.join(map(str, sorted(path_error_codes)))}")
        if inaccessible_paths:
            failures.append("python-search-paths")

        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                                r"SYSTEM\CurrentControlSet\Services\VeltrixEyeMT5Bridge\Parameters") as key:
                config_path, _value_type = winreg.QueryValueEx(key, "ConfigFile")
            check_file("registered-service-config", str(config_path))
        except OSError as exc:
            error_code = int(getattr(exc, "winerror", None) or exc.errno or 0)
            _startup_marker("token-read-service-config", f"result=fail; osError={error_code}")
            failures.append("registered-service-config")

        _startup_marker("actual-service-token-access-probe-complete",
                        "failedCategories=" + (",".join(failures) if failures else "none"))

    def _probe_service_token_access() -> None:
        # Diagnostics must never prevent the genuine service path from running.
        try:
            _probe_service_token_access_inner()
        except Exception as exc:
            error_code = int(getattr(exc, "winerror", None) or getattr(exc, "errno", None) or 0)
            _startup_marker("actual-service-token-access-probe",
                            f"result=unavailable; exceptionType={type(exc).__name__}; osError={error_code}")

    class _ServiceEventLogHandler(logging.Handler):
        def emit(self, record):
            try:
                message = self.format(record)
                if record.levelno >= logging.ERROR:
                    servicemanager.LogErrorMsg(message)
                else:
                    servicemanager.LogInfoMsg(message)
            except Exception:
                # Logging failures must not serialize exception text or secrets.
                return

    class _StopSignal:
        def __init__(self, event):
            self.event = event

        def wait(self, timeout: float | None = None) -> bool:
            milliseconds = win32event.INFINITE if timeout is None else max(0, int(timeout * 1000))
            return win32event.WaitForSingleObject(self.event, milliseconds) == win32event.WAIT_OBJECT_0

    class VeltrixEyeMT5BridgeService(win32serviceutil.ServiceFramework):
        _svc_name_ = SERVICE_NAME
        _svc_display_name_ = "VeltrixEye MT5 Bridge"
        _svc_description_ = "mTLS-only, demo-account MT5 bridge with durable at-most-once mutation journal."

        def __init__(self, args):
            _startup_marker("service-class-constructor-enter")
            super().__init__(args)
            self._stop_event = win32event.CreateEvent(None, 1, 0, None)
            _startup_marker("service-class-constructor-complete")

        def SvcStop(self):
            # Runtime shutdown has bounded 30s request drain + 30s heartbeat
            # join and a small listener deadline; report a larger SCM grace
            # window so the host can preserve its durable at-most-once boundary.
            self.ReportServiceStatus(win32service.SERVICE_STOP_PENDING, 120000, 1)
            win32event.SetEvent(self._stop_event)

        def SvcDoRun(self):
            _startup_marker("SvcDoRun-enter")
            _probe_service_token_access()
            configure_logging()
            _startup_marker("logging-configured")
            event_handler = _ServiceEventLogHandler()
            event_handler.setFormatter(logging.getLogger().handlers[0].formatter)
            logging.getLogger().addHandler(event_handler)
            servicemanager.LogInfoMsg("VeltrixEye MT5 bridge service started")
            try:
                _startup_marker("run_bridge-enter")
                run_bridge(_StopSignal(self._stop_event))
            except Exception as exc:
                exception_types: list[str] = []
                os_errors: list[str] = []
                current: BaseException | None = exc
                while current is not None:
                    exception_types.append(type(current).__name__)
                    error_code = getattr(current, "winerror", None) or getattr(current, "errno", None)
                    if error_code is not None:
                        os_errors.append(str(int(error_code)))
                    current = current.__cause__ or current.__context__
                _startup_marker("run_bridge-exception",
                                f"exceptionTypes={','.join(exception_types)}; osErrors={','.join(os_errors)}")
                logging.getLogger("veltrixeye.mt5bridge").critical("bridge_service_failed")
                servicemanager.LogErrorMsg("VeltrixEye MT5 bridge stopped after a protected runtime failure")
                # run_bridge() has completed its finally cleanup. Exit the
                # service host non-zero so configured SCM recovery actions run.
                os._exit(1)
            finally:
                servicemanager.LogInfoMsg("VeltrixEye MT5 bridge service stopped")

    def main() -> None:
        win32serviceutil.HandleCommandLine(VeltrixEyeMT5BridgeService)
else:
    class VeltrixEyeMT5BridgeService:  # pragma: no cover - Windows-only SCM adapter
        """Import-safe placeholder for Linux unit tests and packaging checks."""
        pass

    def main() -> None:  # pragma: no cover - requires Windows SCM
        raise RuntimeError("Windows Service Control Manager support requires Windows and pywin32")


if __name__ == "__main__":
    main()
