import csv
import json
import tempfile
import unittest
from pathlib import Path

from filter_procmon_process_tree import filter_csv, redact_sensitive_text


class FilterProcmonProcessTreeTests(unittest.TestCase):
    def test_filters_root_and_descendants_by_pid_and_verifies_capture_probe(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "all.csv"
            destination = root / "service.csv"
            hints = root / "hints.json"
            expected_image = r"C:\ProgramData\VeltrixEye\verify\python-env\pythonservice.exe"
            sentinel = r"D:\runner-temp\capture-probe.tmp"
            fields = ["Time of Day", "Process Name", "PID", "Operation", "Path", "Result", "Detail"]
            rows = [
                ["1", "powershell.exe", "100", "CreateFile", sentinel, "SUCCESS", "Open"],
                ["2", "pwsh.exe", "100", "Process Create", expected_image, "SUCCESS", "New process"],
                ["3", "pythonservice.exe", "501", "Process Start", "", "SUCCESS", "Parent PID: 100, Command line: \"" + expected_image + "\""],
                ["4", "pythonservice.exe", "501", "Load Image", r"C:\Windows\System32\python311.dll", "SUCCESS", "Image Base"],
                ["4", "child.exe", "502", "Process Start", r"C:\Program Files\child.exe", "SUCCESS", "Parent PID: 501; Command line: child.exe --token synthetic-value; Environment: SECRET=value"],
                ["4", "pythonservice.exe", "601", "Process Start", "", "SUCCESS", "Parent PID: 100, Command line: \"" + expected_image + "\""],
                ["5", "child.exe", "502", "CreateFile", r"C:\missing\dependency.dll", "NAME NOT FOUND", "Open"],
                ["5", "pythonservice.exe", "601", "Load Image", r"C:\Windows\System32\unrelated-python-dll.dll", "SUCCESS", "Image Base"],
                ["6", "unrelated.exe", "900", "Load Image", r"C:\Windows\System32\unrelated.dll", "SUCCESS", "Image Base"],
            ]
            with source.open("w", newline="", encoding="utf-8") as stream:
                writer = csv.writer(stream)
                writer.writerow(fields)
                writer.writerows(rows)
            hints.write_text('["501"]', encoding="utf-8")

            summary = filter_csv(source, destination, expected_image, sentinel, hints)

            self.assertEqual(summary["status"], "complete-target-pid-verified")
            self.assertTrue(summary["captureSentinelObserved"])
            self.assertEqual(summary["rootPids"], ["501"])
            self.assertEqual(summary["processTreePids"], ["501", "502"])
            self.assertNotIn("601", summary["processTreePids"])
            self.assertEqual(summary["targetEventCount"], 4)
            with destination.open(newline="", encoding="utf-8") as stream:
                selected = list(csv.DictReader(stream))
            self.assertEqual({row["PID"] for row in selected}, {"501", "502"})
            process_start = next(row for row in selected if row["Operation"] == "Process Start" and row["PID"] == "502")
            self.assertIn("Environment: [REDACTED]", process_start["Detail"])
            self.assertNotIn("SECRET=value", process_start["Detail"])
            self.assertIn("--token [REDACTED]", process_start["Detail"])
            self.assertNotIn("synthetic-value", process_start["Detail"])
            self.assertNotIn("synthetic-value", summary["processEvents"][1]["detail"])

    def test_redacts_sensitive_assignment_forms(self):
        sanitized = redact_sensitive_text('password=hunter2 --private-key "pem-data" api_token:abc123')
        self.assertNotIn("hunter2", sanitized)
        self.assertNotIn("pem-data", sanitized)
        self.assertNotIn("abc123", sanitized)
        self.assertIn("password=[REDACTED]", sanitized)
        self.assertIn("--private-key [REDACTED]", sanitized)

    def test_requires_explicit_scm_pid_hint_even_when_image_matches(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "all.csv"
            destination = root / "service.csv"
            hints = root / "hints.json"
            expected = r"C:\ProgramData\VeltrixEye\verify\python-env\pythonservice.exe"
            sentinel = r"D:\runner-temp\capture-probe.tmp"
            with source.open("w", newline="", encoding="utf-8") as stream:
                writer = csv.writer(stream)
                writer.writerow(["Time of Day", "Process Name", "PID", "Operation", "Path", "Result", "Detail"])
                writer.writerow(["1", "powershell.exe", "100", "CreateFile", sentinel, "SUCCESS", "Open"])
                writer.writerow(["2", "pythonservice.exe", "601", "Process Start", "", "SUCCESS", 'Parent PID: 100, Command line: "' + expected + '"'])
            hints.write_text("[]", encoding="utf-8")

            summary = filter_csv(source, destination, expected, sentinel, hints)

            self.assertEqual(summary["rootPids"], [])
            self.assertEqual(summary["status"], "inconclusive-capture-or-target-process-not-observed")

    def test_fails_closed_when_process_or_sentinel_is_absent(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "all.csv"
            destination = root / "service.csv"
            hints = root / "hints.json"
            with source.open("w", newline="", encoding="utf-8") as stream:
                writer = csv.writer(stream)
                writer.writerow(["Time of Day", "Process Name", "PID", "Operation", "Path", "Result", "Detail"])
                writer.writerow(["1", "other.exe", "9", "Load Image", r"C:\other.dll", "SUCCESS", "Image Base"])
            hints.write_text("[]", encoding="utf-8")

            summary = filter_csv(
                source,
                destination,
                r"C:\expected\pythonservice.exe",
                r"D:\capture-probe.tmp",
                hints,
            )

            self.assertEqual(summary["status"], "inconclusive-capture-or-target-process-not-observed")
            self.assertEqual(summary["rootPids"], [])
            self.assertEqual(summary["targetEventCount"], 0)
            self.assertFalse(summary["captureSentinelObserved"])


if __name__ == "__main__":
    unittest.main()
