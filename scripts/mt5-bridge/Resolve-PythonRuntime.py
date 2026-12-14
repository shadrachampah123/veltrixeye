"""Resolve the runtime DLL beside the selected interpreter's sys.base_prefix.

This deliberately has no PATH-based or alternate-installation fallback.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path


def resolve_runtime_dll(base_prefix: str, major: int, minor: int) -> tuple[Path, Path]:
    base = Path(base_prefix).resolve(strict=True)
    if not base.is_dir():
        raise RuntimeError(f"Selected Python base_prefix is not a directory: {base}")
    dll = base / f"python{major}{minor}.dll"
    if not dll.is_file():
        raise FileNotFoundError(
            f"Selected Python runtime DLL is missing: {dll}; "
            f"base_prefix={base}; no alternate Python installation was searched"
        )
    return base, dll.resolve(strict=True)


def current_runtime_layout() -> dict[str, str]:
    base, dll = resolve_runtime_dll(
        sys.base_prefix, sys.version_info.major, sys.version_info.minor
    )
    return {
        "base_prefix": str(base),
        "python_dll": str(dll),
        "python_version": f"{sys.version_info.major}.{sys.version_info.minor}",
    }


if __name__ == "__main__":
    print(json.dumps(current_runtime_layout(), separators=(",", ":")))
