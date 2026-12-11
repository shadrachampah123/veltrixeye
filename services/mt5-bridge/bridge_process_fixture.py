"""Subprocess-only fixture for bridge process restart tests; never loads MT5."""
import argparse
import json
import os

from bridge import BridgeConfig, BridgeService, MutationJournal
from test_bridge import ACCOUNT, BROKER, KEY, SERVER, MockTerminal


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", required=True)
    parser.add_argument("--permit", required=True)
    args = parser.parse_args()
    body = {
        "protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0",
        "accountBinding": {"protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0",
                           "accountRef": ACCOUNT, "broker": BROKER, "server": SERVER, "environment": "demo"},
        "idempotencyKey": "b" * 64, "clientOrderId": "ve-" + "b" * 24,
        "symbol": "EURUSD", "side": "buy", "orderType": "market", "volume": 0.1,
        "price": None, "stopLoss": 1.09, "takeProfit": 1.12,
    }
    terminal = MockTerminal()
    config = BridgeConfig(ACCOUNT, BROKER, SERVER, args.database, mutation_enabled=True, permit_hmac_key=KEY)
    service = BridgeService(config, terminal, MutationJournal(args.database))
    status, result = service.handle("POST", "/v1/orders", body, args.permit)
    print(json.dumps({"status": status, "result": result, "providerCalls": terminal.submit_calls},
                     separators=(",", ":")), flush=True)


if __name__ == "__main__":
    main()
