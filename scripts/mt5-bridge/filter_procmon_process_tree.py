#!/usr/bin/env python3
"""Filter an unfiltered Procmon CSV by the exact service PID tree.

The raw PML remains the authoritative unfiltered capture. This helper resolves
root PIDs only after process creation, using the service image plus independently
observed WMI PID hints, then includes descendants from Procmon Parent PID fields.
"""
from __future__ import annotations

import csv
import json
import ntpath
import re
import sys
from pathlib import Path
from typing import Any

REQUIRED_COLUMNS = {"PID", "Process Name", "Operation", "Path", "Result", "Detail"}
PROCESS_START_OPERATIONS = {"process start", "process create"}
PARENT_PID = re.compile(r"(?i)Parent PID:\s*(\d+)")
SENSITIVE_ARGUMENT = re.compile(
    r"(?i)(--?(?:password|token|secret|api[_-]?(?:key|token)|private[_-]?key)(?:=|\s+))(?:\"[^\"]*\"|'[^']*'|[^\s,;]+)"
)
SENSITIVE_ASSIGNMENT = re.compile(
    r"(?i)\b(password|token|secret|api[_-]?(?:key|token)|private[_-]?key)\s*([=:])\s*(?:\"[^\"]*\"|'[^']*'|[^\s,;]+)"
)


def redact_sensitive_text(value: str) -> str:
    value = SENSITIVE_ARGUMENT.sub(lambda match: match.group(1) + "[REDACTED]", value or "")
    return SENSITIVE_ASSIGNMENT.sub(lambda match: match.group(1) + match.group(2) + "[REDACTED]", value)


def normalize_windows_path(value: str) -> str:
    path = (value or "").strip().strip('"')
    if not path:
        return ""
    if path.startswith("\\\\?\\"):
        path = path[4:]
    return ntpath.normcase(ntpath.normpath(path))


def filter_csv(
    source: Path,
    destination: Path,
    expected_image: str,
    sentinel_path: str,
    pid_hints_path: Path,
) -> dict[str, Any]:
    hint_data = json.loads(pid_hints_path.read_text(encoding="utf-8"))
    if not isinstance(hint_data, list):
        hint_data = [hint_data]
    pid_hints = {str(int(value)) for value in hint_data if str(value).strip().isdigit()}
    expected = normalize_windows_path(expected_image)
    sentinel = normalize_windows_path(sentinel_path)
    starts: list[dict[str, str]] = []
    source_event_count = 0
    sentinel_seen = False
    columns: list[str] = []

    with source.open("r", encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        columns = reader.fieldnames or []
        missing = REQUIRED_COLUMNS.difference(columns)
        if missing:
            raise ValueError("unexpected Procmon CSV schema; missing " + ",".join(sorted(missing)))
        for row in reader:
            source_event_count += 1
            operation = (row.get("Operation") or "").strip()
            path = row.get("Path") or ""
            result = (row.get("Result") or "").strip().upper()
            if (
                normalize_windows_path(path) == sentinel
                and operation.casefold() in {"createfile", "writefile", "setendoffile"}
                and result == "SUCCESS"
            ):
                sentinel_seen = True
            if operation.casefold() != "process start":
                continue
            detail = row.get("Detail") or ""
            parent = PARENT_PID.search(detail)
            starts.append(
                {
                    "pid": (row.get("PID") or "").strip(),
                    "parent": parent.group(1) if parent else "",
                    "path": path,
                    "name": (row.get("Process Name") or "").strip(),
                    "detail": detail,
                }
            )

    root_pids = {
        item["pid"]
        for item in starts
        if item["pid"]
        and ntpath.basename(normalize_windows_path(item["path"]) or item["name"]).casefold()
        == "pythonservice.exe"
        and item["pid"] in pid_hints
        and (
            expected in (item["detail"] or "").replace("/", "\\").casefold()
            or normalize_windows_path(item["path"]) == expected
        )
    }
    family = set(root_pids)
    changed = True
    while changed:
        changed = False
        for item in starts:
            if item["pid"] and item["parent"] in family and item["pid"] not in family:
                family.add(item["pid"])
                changed = True

    operation_counts: dict[str, int] = {}
    target_event_count = 0
    process_events: list[dict[str, str]] = []
    loaded_images: dict[str, set[str]] = {pid: set() for pid in family}
    failed_dlls: dict[str, dict[str, dict[str, object]]] = {pid: {} for pid in family}
    failure_pattern = re.compile(r"(?i)NAME NOT FOUND|PATH NOT FOUND|ACCESS DENIED|BAD IMAGE|INVALID IMAGE|NAME COLLISION|SHARING VIOLATION")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with source.open("r", encoding="utf-8-sig", newline="") as src, destination.open(
        "w", encoding="utf-8", newline=""
    ) as dst:
        reader = csv.DictReader(src)
        writer = csv.DictWriter(dst, fieldnames=reader.fieldnames, extrasaction="ignore")
        writer.writeheader()
        for row in reader:
            pid = (row.get("PID") or "").strip()
            if pid not in family:
                continue
            operation = (row.get("Operation") or "").strip()
            path = row.get("Path") or ""
            result = (row.get("Result") or "").strip()
            detail = row.get("Detail") or ""
            if operation.casefold() in PROCESS_START_OPERATIONS:
                parent = PARENT_PID.search(detail)
                env_index = detail.casefold().find("environment:")
                safe_detail = detail[:env_index] + "Environment: [REDACTED]" if env_index >= 0 else "[REDACTED: Process Start detail may contain environment values]"
                safe_detail = redact_sensitive_text(safe_detail)
                process_events.append({"time": row.get("Time of Day", ""), "pid": pid, "processName": row.get("Process Name", ""), "operation": operation, "path": path, "result": result, "parentPid": parent.group(1) if parent else "", "detail": safe_detail})
            elif operation.casefold() == "process exit":
                process_events.append({"time": row.get("Time of Day", ""), "pid": pid, "processName": row.get("Process Name", ""), "operation": operation, "path": path, "result": result, "parentPid": "", "detail": detail})
            if operation.casefold() == "load image":
                loaded_images.setdefault(pid, set()).add(ntpath.basename(path).casefold())
            if operation.casefold() in {"createfile", "queryopen"} and failure_pattern.search(result) and ntpath.splitext(path)[1].casefold() in {".dll", ".pyd", ".exe"}:
                basename = ntpath.basename(path)
                entry = failed_dlls.setdefault(pid, {}).setdefault(basename.casefold(), {"name": basename, "count": 0, "results": {}, "paths": []})
                entry["count"] = int(entry["count"]) + 1
                entry["results"][result] = int(entry["results"].get(result, 0)) + 1
                if path not in entry["paths"] and len(entry["paths"]) < 12:
                    entry["paths"].append(path)
            if operation.casefold() in PROCESS_START_OPERATIONS:
                env_index = detail.casefold().find("environment:")
                row["Detail"] = redact_sensitive_text(
                    detail[:env_index] + "Environment: [REDACTED]"
                    if env_index >= 0
                    else "[REDACTED: Process Start detail may contain environment values]"
                )
            writer.writerow(row)
            target_event_count += 1
            operation_counts[operation] = operation_counts.get(operation, 0) + 1

    unresolved_candidates = {}
    for pid, items in failed_dlls.items():
        loaded = loaded_images.get(pid, set())
        unresolved_candidates[pid] = []
        for item in items.values():
            item["loadedInSameProcess"] = str(item["name"]).casefold() in loaded
            unresolved_candidates[pid].append(item)
        unresolved_candidates[pid].sort(key=lambda item: (-int(item["count"]), str(item["name"]).casefold()))
    summary = {
        "rootPids": sorted(root_pids),
        "processTreePids": sorted(family),
        "targetEventCount": target_event_count,
        "sourceEventCount": source_event_count,
        "operationCounts": operation_counts,
        "captureSentinelObserved": sentinel_seen,
        "csvColumns": columns,
        "processEvents": process_events,
        "loadedImages": {pid: sorted(names) for pid, names in loaded_images.items()},
        "failedDllLookupSummary": unresolved_candidates,
        "status": "complete-target-pid-verified"
        if sentinel_seen and root_pids and target_event_count
        else "inconclusive-capture-or-target-process-not-observed",
    }
    summary_path = destination.with_name("process-monitor-summary.json")
    summary_path.write_text(json.dumps(summary, separators=(",", ":")), encoding="utf-8")
    return summary


def main(argv: list[str]) -> int:
    if len(argv) != 6:
        print("usage: filter_procmon_process_tree.py SOURCE.csv TARGET.csv SERVICE_IMAGE SENTINEL PID_HINTS.json", file=sys.stderr)
        return 2
    source, destination, image, sentinel, hints = argv[1:]
    summary = filter_csv(Path(source), Path(destination), image, sentinel, Path(hints))
    public = {key: value for key, value in summary.items() if key not in {"processEvents", "loadedImages", "failedDllLookupSummary"}}
    print(json.dumps(public, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
