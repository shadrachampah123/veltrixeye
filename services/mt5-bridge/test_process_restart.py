import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from contextlib import closing
from pathlib import Path

from bridge import canonical_json
from test_bridge import ACCOUNT, BROKER, KEY, SERVER, issue_test_permit


class BridgeProcessRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.database = os.path.join(self.temp.name, "process-bridge.sqlite3")
        self.fixture = Path(__file__).with_name("bridge_process_fixture.py")
        self.body = {
            "protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0",
            "accountBinding": {"protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0",
                               "accountRef": ACCOUNT, "broker": BROKER, "server": SERVER, "environment": "demo"},
            "idempotencyKey": "b" * 64, "clientOrderId": "ve-" + "b" * 24,
            "symbol": "EURUSD", "side": "buy", "orderType": "market", "volume": 0.1,
            "price": None, "stopLoss": 1.09, "takeProfit": 1.12,
        }
        self.permit = issue_test_permit(
            KEY, "submit", ACCOUNT, self.body["idempotencyKey"], self.body["clientOrderId"],
            hashlib.sha256(canonical_json(self.body)).hexdigest(), int(time.time()) + 20,
            intent_id="process-test-intent", authorization_id="process-test-authorization", jti=str(uuid.uuid4()),
        )

    def tearDown(self):
        self.temp.cleanup()

    def run_bridge_process(self, permit, *, invocations=None):
        command = [sys.executable, str(self.fixture), "--database", self.database, "--permit", permit]
        if invocations:
            command.extend(["--invocations", str(invocations)])
        result = subprocess.run(
            command, cwd=str(self.fixture.parent), capture_output=True, text=True, timeout=20, check=True,
            env={**os.environ, "PYTHONPATH": str(self.fixture.parent)},
        )
        self.assertEqual(result.stderr, "")
        return json.loads(result.stdout)

    def test_process_restart_recovers_durable_result_without_second_provider_call(self):
        first_process = self.run_bridge_process(self.permit)
        restarted_process = self.run_bridge_process(self.permit)
        self.assertEqual(first_process["status"], 200)
        self.assertEqual(first_process["result"]["outcome"], "accepted")
        self.assertEqual(first_process["providerCalls"], 1)
        self.assertEqual(restarted_process["status"], 200)
        self.assertEqual(restarted_process["result"], first_process["result"])
        self.assertEqual(restarted_process["providerCalls"], 0)

    def test_shutdown_during_blocked_provider_call_restarts_as_uncertain_without_retry(self):
        invocation_file = Path(self.temp.name) / "provider-invocations.log"
        entered_file = Path(self.temp.name) / "provider-entered"
        command = [
            sys.executable, str(self.fixture), "--database", self.database, "--permit", self.permit,
            "--invocations", str(invocation_file), "--provider-entered", str(entered_file), "--block-provider",
        ]
        process = subprocess.Popen(
            command, cwd=str(self.fixture.parent), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env={**os.environ, "PYTHONPATH": str(self.fixture.parent)},
        )
        try:
            deadline = time.monotonic() + 10
            while not entered_file.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(entered_file.exists(), "fake provider never entered its deliberately blocked call")
            self.assertEqual(invocation_file.read_text(encoding="ascii").splitlines(), ["provider-call"])

            # Provider entry happens only after BridgeService commits its durable
            # reservation. Assert that boundary directly before triggering process shutdown.
            with closing(sqlite3.connect(self.database, timeout=2)) as db:
                reservation = db.execute(
                    "SELECT state,response_json FROM mutations WHERE idempotency_key=?",
                    (self.body["idempotencyKey"],),
                ).fetchone()
            self.assertIsNotNone(reservation, "provider call began without a journal reservation")
            self.assertEqual(reservation[0], "reserved")
            self.assertIsNone(reservation[1])

            shutdown_started = time.monotonic()
            process.terminate()
            try:
                process.communicate(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate(timeout=2)
                self.fail("blocked bridge child exceeded the bounded shutdown deadline")
            self.assertLess(time.monotonic() - shutdown_started, 3.5)

            restarted = self.run_bridge_process(self.permit, invocations=invocation_file)
            self.assertEqual(restarted["status"], 202)
            self.assertEqual(restarted["result"]["outcome"], "uncertain")
            self.assertTrue(restarted["result"]["outcomeUnknown"])
            self.assertEqual(restarted["providerCalls"], 0)
            self.assertEqual(invocation_file.read_text(encoding="ascii").splitlines(), ["provider-call"])
            with closing(sqlite3.connect(self.database, timeout=2)) as db:
                state = db.execute(
                    "SELECT state FROM mutations WHERE idempotency_key=?",
                    (self.body["idempotencyKey"],),
                ).fetchone()[0]
            self.assertEqual(state, "uncertain")
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=2)



if __name__ == "__main__":
    unittest.main()
