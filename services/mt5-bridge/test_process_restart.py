import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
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

    def run_bridge_process(self, permit):
        result = subprocess.run(
            [sys.executable, str(self.fixture), "--database", self.database, "--permit", permit],
            cwd=str(self.fixture.parent), capture_output=True, text=True, timeout=20, check=True,
            env={**os.environ, "PYTHONPATH": str(self.fixture.parent)},
        )
        self.assertEqual(result.stderr, "")
        return json.loads(result.stdout)

    def test_blocked_operation_in_process_does_not_call_fake_provider(self):
        blocked = self.run_bridge_process("not-a-valid-capability")
        self.assertEqual(blocked["status"], 403)
        self.assertEqual(blocked["result"]["error"], "execution_permit_required")
        self.assertEqual(blocked["providerCalls"], 0)

    def test_process_restart_recovers_durable_result_without_second_provider_call(self):
        first_process = self.run_bridge_process(self.permit)
        restarted_process = self.run_bridge_process(self.permit)
        self.assertEqual(first_process["status"], 200)
        self.assertEqual(first_process["result"]["outcome"], "accepted")
        self.assertEqual(first_process["providerCalls"], 1)
        self.assertEqual(restarted_process["status"], 200)
        self.assertEqual(restarted_process["result"], first_process["result"])
        self.assertEqual(restarted_process["providerCalls"], 0)


if __name__ == "__main__":
    unittest.main()
