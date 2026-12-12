"""Local-only HTTPS bridge fixture for the TypeScript cross-language contract test."""
import argparse

from bridge import BridgeConfig, BridgeService, create_tls_server


class MockTerminal:
    def __init__(self):
        self.submit_calls = 0

    def connect(self):
        return None

    def shutdown(self):
        return None

    def account(self):
        return {"login": "demo-123", "broker": "Fixture Broker", "server": "Fixture Demo Server",
                "currency": "USD", "balance": 10000.0, "equity": 10000.0,
                "marginFree": 9000.0, "tradeMode": "demo"}

    def symbol(self, symbol):
        return None

    def orders(self):
        return []

    def positions(self):
        return []

    def submit_market(self, order):
        self.submit_calls += 1
        return {"status": "partial", "ticket": "mock-ticket-9", "providerStatus": "partial",
                "filledVolume": min(float(order["volume"]), 0.004), "averagePrice": 1.1012}

    def modify_position(self, ticket, symbol, stop_loss, take_profit, client_order_id, account_identity):
        return False

    def close_position(self, ticket, client_order_id, account_identity):
        return False

    def cancel_order(self, ticket, client_order_id, account_identity):
        return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--database", required=True)
    parser.add_argument("--cert", required=True)
    parser.add_argument("--key", required=True)
    parser.add_argument("--client-ca", required=True)
    parser.add_argument("--hmac-secret", required=True)
    args = parser.parse_args()
    config = BridgeConfig("demo-123", "Fixture Broker", "Fixture Demo Server", args.database,
                          mutation_enabled=True, permit_hmac_key=args.hmac_secret.encode("ascii"))
    service = BridgeService(config, MockTerminal())
    server = create_tls_server(service, args.host, args.port, args.cert, args.key, args.client_ca)
    try:
        print(f"READY {server.server_address[1]}", flush=True)
        server.serve_forever(poll_interval=0.1)
    finally:
        service.stop_heartbeat()
        server.server_close()


if __name__ == "__main__":
    main()
