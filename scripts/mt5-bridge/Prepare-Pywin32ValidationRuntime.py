#!/usr/bin/env python3
"""Safely prepare and verify the pinned pywin32 runtime for the isolated harness.

pywin32_postinstall.py is intentionally not executed: its -install mode edits
registry state, registers COM objects, and writes files outside the wheel. The
harness stages only the two runtime files needed by its disposable service,
without overwriting an existing file, and reports exactly what it created so
the PowerShell harness can remove those files during cleanup.
"""
from __future__ import annotations

import hashlib
import importlib.metadata
import json
import sys
import sysconfig
import traceback
from pathlib import Path

EXPECTED_PYTHON = (3, 11, 9)
EXPECTED_PYWIN32 = "306"
SERVICE_EXE_NAME = "pythonservice.exe"
_CURRENT_STAGE = "bootstrap"
_STAGED_RUNTIME_FILES: list[dict[str, object]] = []


def resolve_distribution_file(dist: importlib.metadata.Distribution, relative: str) -> Path:
    """Resolve a required file from the selected interpreter's pywin32 wheel."""
    for entry in dist.files or ():
        if str(entry).replace("\\", "/").casefold() == relative.casefold():
            candidate = Path(dist.locate_file(entry)).resolve(strict=True)
            if candidate.is_file():
                return candidate
    raise FileNotFoundError(f"pywin32 {dist.version} distribution file not found: {relative}")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def stage_runtime_file(source: Path, destination: Path) -> dict[str, object]:
    """Create a missing exact runtime file, refusing replacement of existing files."""
    source = source.resolve(strict=True)
    destination = destination.parent.resolve(strict=True) / destination.name
    if destination.is_symlink():
        raise RuntimeError(f"Refusing to follow a pre-existing runtime-file symlink: {destination}")
    if not source.is_file():
        raise FileNotFoundError(f"pywin32 runtime source is not a file: {source}")
    source_hash = sha256_file(source)
    if destination.exists():
        if not destination.is_file() or sha256_file(destination) != source_hash:
            raise RuntimeError(
                f"Refusing to overwrite an existing runtime file with different content: {destination}"
            )
        return {"path": str(destination), "sha256": source_hash, "createdByHarness": False}

    destination.parent.mkdir(parents=True, exist_ok=True)
    # Exclusive creation protects a pre-existing/racing file from clobbering.
    created = False
    try:
        with source.open("rb") as input_stream:
            with destination.open("xb") as output_stream:
                created = True
                while chunk := input_stream.read(1024 * 1024):
                    output_stream.write(chunk)
                output_stream.flush()
    except FileExistsError:
        if created:
            destination.unlink(missing_ok=True)
            raise
        if destination.is_symlink() or not destination.is_file() or sha256_file(destination) != source_hash:
            raise RuntimeError(f"Runtime file appeared with unexpected content: {destination}")
        return {"path": str(destination.resolve(strict=True)), "sha256": source_hash, "createdByHarness": False}
    except Exception:
        if created:
            destination.unlink(missing_ok=True)
        raise
    if sha256_file(destination) != source_hash:
        destination.unlink(missing_ok=True)
        raise RuntimeError(f"Staged runtime file hash mismatch: {destination}")
    entry = {"path": str(destination.resolve(strict=True)), "sha256": source_hash, "createdByHarness": True}
    _STAGED_RUNTIME_FILES.append(entry)
    return entry


def validate_service_host(candidate: Path, expected_directory: Path) -> Path:
    """Require pywin32's resolver to return this interpreter's exact service host."""
    expected = (expected_directory / SERVICE_EXE_NAME).resolve(strict=True)
    actual = Path(candidate).resolve(strict=True)
    if not actual.is_file():
        raise FileNotFoundError(f"Resolved service host is not a file: {actual}")
    if actual != expected:
        raise RuntimeError(
            f"pywin32 service host escaped the selected interpreter: "
            f"actual={actual}; expected={expected}"
        )
    return actual


def prepare_runtime() -> dict[str, object]:
    global _CURRENT_STAGE
    _CURRENT_STAGE = "python-version-check"
    python_version = tuple(sys.version_info[:3])
    if python_version != EXPECTED_PYTHON:
        raise RuntimeError(
            f"Expected Python {'.'.join(map(str, EXPECTED_PYTHON))}, got {sys.version}"
        )

    _CURRENT_STAGE = "pywin32-distribution-discovery"
    dist = importlib.metadata.distribution("pywin32")
    if dist.version != EXPECTED_PYWIN32:
        raise RuntimeError(f"Expected pywin32 {EXPECTED_PYWIN32}, got {dist.version}")

    expected_directory = Path(sys.exec_prefix).resolve(strict=True)
    service_source = resolve_distribution_file(dist, "win32/pythonservice.exe")
    dll_name = f"pywintypes{sys.version_info.major}{sys.version_info.minor}.dll"
    dll_source = resolve_distribution_file(dist, f"pywin32_system32/{dll_name}")

    _CURRENT_STAGE = "safe-runtime-file-staging"
    staged_files = [
        stage_runtime_file(service_source, expected_directory / SERVICE_EXE_NAME),
        stage_runtime_file(dll_source, expected_directory / dll_name),
    ]

    # The wheel's .pth/bootstrap config adds its win32 directories and DLL
    # search path; imports are performed only after verifying that file exists.
    _CURRENT_STAGE = "pywin32-bootstrap-validation"
    pth = Path(dist.locate_file("pywin32.pth")).resolve(strict=True)
    if not pth.is_file():
        raise FileNotFoundError(f"pywin32 bootstrap path file missing: {pth}")
    import win32service  # type: ignore[import-not-found]
    import win32serviceutil  # type: ignore[import-not-found]

    _CURRENT_STAGE = "pywin32-service-host-resolution"
    # Supplying the already-staged exact path takes pywin32 306's explicit-path
    # branch and avoids its default branch, which copies/overwrites pythonservice.exe.
    resolved_host = validate_service_host(
        Path(win32serviceutil.LocatePythonServiceExe(str(expected_directory / SERVICE_EXE_NAME))),
        expected_directory,
    )
    bundled_host = Path(win32service.__file__).resolve().parent / SERVICE_EXE_NAME
    if not bundled_host.is_file() or sha256_file(bundled_host) != sha256_file(resolved_host):
        raise RuntimeError("Selected interpreter service host differs from the pinned wheel's bundled host")

    expected_dll = expected_directory / dll_name
    if not expected_dll.is_file() or sha256_file(expected_dll) != sha256_file(dll_source):
        raise RuntimeError(f"Selected interpreter pywintypes DLL failed exact-content verification: {expected_dll}")
    return {
        "ok": True,
        "pythonVersion": sys.version,
        "pythonVersionShort": ".".join(map(str, sys.version_info[:3])),
        "pythonExecutable": str(Path(sys.executable).resolve()),
        "pythonPrefix": str(Path(sys.prefix).resolve()),
        "pythonBasePrefix": str(Path(sys.base_prefix).resolve()),
        "pythonExecPrefix": str(expected_directory),
        "pythonScriptsDirectory": str(Path(sysconfig.get_path("scripts")).resolve()),
        "pythonSitePackages": str(Path(sysconfig.get_path("platlib")).resolve()),
        "pywin32Version": dist.version,
        "pywin32DistributionPath": str(Path(dist.locate_file("")).resolve()),
        "postinstallExecuted": False,
        "postinstallReason": "Unsafe broad registry/COM/system-file side effects avoided; only exact service runtime files staged.",
        "postinstallScript": None,
        "postinstallDestination": None,
        "postinstallArgv": [],
        "postinstallReturnCode": None,
        "postinstallStdout": "",
        "postinstallStderr": "",
        "stagedRuntimeFiles": staged_files,
        "bundledPythonServiceExe": str(bundled_host.resolve()),
        "pythonServiceExe": str(resolved_host),
        "pywintypesDll": str(expected_dll.resolve()),
        "pywintypesDllSource": str(dll_source),
        "pywin32BootstrapPathFile": str(pth),
    }


def main() -> int:
    try:
        result = prepare_runtime()
        print(json.dumps(result, separators=(",", ":")))
        return 0
    except Exception as exc:  # report machine-readable, actionable failure
        payload: dict[str, object] = {
            "ok": False,
            "stage": _CURRENT_STAGE,
            "errorType": type(exc).__name__,
            "error": str(exc),
            "traceback": traceback.format_exc()[-4000:],
            "pythonVersion": sys.version,
            "pythonVersionShort": ".".join(map(str, sys.version_info[:3])),
            "pythonExecutable": sys.executable,
            "stagedRuntimeFiles": _STAGED_RUNTIME_FILES,
        }
        try:
            payload["pywin32Version"] = importlib.metadata.version("pywin32")
        except importlib.metadata.PackageNotFoundError:
            payload["pywin32Version"] = None
        print(json.dumps(payload, separators=(",", ":")))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
