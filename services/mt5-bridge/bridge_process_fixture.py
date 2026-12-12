"""Subprocess-only fixture for bridge process restart tests; never loads MT5."""
import argparse
import json
import os
import time

from bridge import BridgeConfig, BridgeService, MutationJournal
from test_bridge import ACCOUNT, BROKER, KEY, SERVER, MockTerminal


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", required=True)
    parser.add_argument("--permit", required=True)
    parser.add_argument("--invocations")
    parser.add_argument("--provider-entered")
    parser.add_argument("--block-provider", action="store_true")
    args = parser.parse_args()
    body = {
        "protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0",
        "accountBinding": {"protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0",
                           "accountRef": ACCOUNT, "broker": BROKER, "server": SERVER, "environment": "demo"},
        "idempotencyKey": "b" * 64, "clientOrderId": "ve-" + "b" * 24,
        "symbol": "EURUSD", "side": "buy", "orderType": "market", "volume": 0.1,
        "price": None, "stopLoss": 1.09, "takeProfit": 1.12,
    }
    class CountingFakeTerminal(MockTerminal):
        def submit_market(self, order):
            self.submit_calls += 1
            if args.invocations:
                fd = os.open(args.invocations, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600)
                try:
                    os.write(fd, b"provider-call\n")
                    os.fsync(fd)
                finally:
                    os.close(fd)
            if args.block_provider:
                if not args.provider_entered:
                    raise RuntimeError("blocked-provider mode requires a readiness marker")
                marker = args.provider_entered + ".tmp"
                with open(marker, "w", encoding="ascii") as stream:
                    stream.write("entered")
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(marker, args.provider_entered)
                # Deliberately never complete the fake provider call. The parent
                # terminates this child only after observing durable reservation.
                while True:
                    time.sleep(60)
            return self.submit_result

    terminal = CountingFakeTerminal()
    config = BridgeConfig(ACCOUNT, BROKER, SERVER, args.database, mutation_enabled=True, permit_hmac_key=KEY)
    service = BridgeService(config, terminal, MutationJournal(args.database))
    status, result = service.handle("POST", "/v1/orders", body, args.permit)
    print(json.dumps({"status": status, "result": result, "providerCalls": terminal.submit_calls},
                     separators=(",", ":")), flush=True)


if __name__ == "__main__":
    main()
