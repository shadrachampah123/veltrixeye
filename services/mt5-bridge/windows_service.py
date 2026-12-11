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
            super().__init__(args)
            self._stop_event = win32event.CreateEvent(None, 1, 0, None)

        def SvcStop(self):
            # Runtime shutdown has bounded 30s request drain + 30s heartbeat
            # join and a small listener deadline; report a larger SCM grace
            # window so the host can preserve its durable at-most-once boundary.
            self.ReportServiceStatus(win32service.SERVICE_STOP_PENDING, 120000, 1)
            win32event.SetEvent(self._stop_event)

        def SvcDoRun(self):
            configure_logging()
            event_handler = _ServiceEventLogHandler()
            event_handler.setFormatter(logging.getLogger().handlers[0].formatter)
            logging.getLogger().addHandler(event_handler)
            servicemanager.LogInfoMsg("VeltrixEye MT5 bridge service started")
            try:
                run_bridge(_StopSignal(self._stop_event))
            except Exception:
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
