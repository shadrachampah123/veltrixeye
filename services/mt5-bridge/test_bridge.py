import base64
import hashlib
import hmac
import json
import os
import tempfile
import threading
import unittest
import uuid

from bridge import (BridgeConfig, BridgeService, MetaTrader5Terminal, MutationJournal, canonical_json,
                    create_tls_server, receipt_identity_mac)


KEY = b"test-only-shared-capability-key-32-bytes"
ACCOUNT = "demo-48151623"
BROKER = "Fixture Broker"
SERVER = "Fixture Demo Server"


def issue_test_permit(key, operation, account_ref, idempotency_key, client_order_id, request_hash, expires_at, intent_id="test-intent", authorization_id="test-authorization", jti=None, gate9_request_hash="f" * 64, broker=BROKER, server=SERVER):
    jti = jti or str(uuid.uuid4())
    claims = {"accountRef": account_ref, "broker": broker, "server": server,
              "authorizationId": authorization_id, "clientOrderId": client_order_id,
              "expiresAt": expires_at, "gate9IntentId": intent_id, "gate9RequestHash": gate9_request_hash, "idempotencyKey": idempotency_key,
              "jti": jti, "operation": operation, "requestHash": request_hash}
    encoded = base64.urlsafe_b64encode(canonical_json(claims)).decode().rstrip("=")
    return encoded + "." + hmac.new(key, encoded.encode("ascii"), hashlib.sha256).hexdigest()


BINDING = {"protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0",
           "accountRef": ACCOUNT, "broker": BROKER, "server": SERVER, "environment": "demo"}


class MockTerminal:
    def __init__(self, trade_mode="demo"):
        self.trade_mode = trade_mode
        self.login = ACCOUNT
        self.broker = BROKER
        self.server = SERVER
        self.connect_calls = 0
        self.submit_calls = 0
        self.modify_calls = 0
        self.close_calls = 0
        self.cancel_calls = 0
        self.submit_result = {"status": "accepted", "ticket": "mt5-ticket-99"}
        self.submit_block = None
        self.modify_result = True
        self.close_result = True
        self.cancel_result = True
        self.modify_requests = []
        self.close_requests = []
        self.cancel_requests = []
        self.position_record = {"ticket": "position-1", "symbol": "EURUSD", "magic": 730012,
                                "comment": "ve-0123456789abcdef01234567", "clientOrderId": "ve-0123456789abcdef01234567",
                                "stopLoss": 1.09, "takeProfit": 1.12}
        self.order_record = {"ticket": "order-1", "symbol": "EURUSD", "magic": 730012,
                             "comment": "ve-0123456789abcdef01234567", "clientOrderId": "ve-0123456789abcdef01234567"}
        self.closed = False
        self.account_error = None
        self.symbol_error = None

    def connect(self): self.connect_calls += 1; self.closed = False
    def shutdown(self): self.closed = True
    def account(self):
        if self.account_error:
            error, self.account_error = self.account_error, None
            raise RuntimeError(error)
        if self.closed: raise RuntimeError("terminal down")
        return {"login": self.login, "broker": self.broker, "server": self.server, "currency": "USD",
                "balance": 10000.0, "equity": 10000.0, "marginFree": 9000.0, "tradeMode": self.trade_mode}
    def symbol(self, symbol):
        if self.symbol_error: raise RuntimeError(self.symbol_error)
        return {"symbol": symbol, "bid": 1.1, "ask": 1.1002, "timestampMs": 1_700_000_000_000,
                "digits": 5, "volumeMin": 0.01, "volumeMax": 100.0, "volumeStep": 0.01, "contractSize": 100000.0}
    def orders(self): return [{"ticket": "order-1", "symbol": "EURUSD"}]
    def positions(self): return [{"ticket": "position-1", "symbol": "EURUSD", "clientOrderId": "ve-0123456789abcdef01234567"}]
    def submit_market(self, order):
        self.submit_calls += 1
        if self.submit_block:
            entered, release = self.submit_block
            entered.set()
            release.wait(timeout=2)
        return self.submit_result
    def position(self, ticket):
        return dict(self.position_record) if isinstance(self.position_record, dict) and self.position_record.get("ticket") == ticket else None
    def pending_order(self, ticket):
        return dict(self.order_record) if isinstance(self.order_record, dict) and self.order_record.get("ticket") == ticket else None
    def modify_position(self, ticket, symbol, stop_loss, take_profit, client_order_id, account_identity):
        self.modify_calls += 1
        self.modify_requests.append((ticket, symbol, stop_loss, take_profit, client_order_id))
        return self.modify_result
    def close_position(self, ticket, client_order_id, account_identity):
        self.close_calls += 1
        self.close_requests.append((ticket, client_order_id))
        return self.close_result
    def cancel_order(self, ticket, client_order_id, account_identity):
        self.cancel_calls += 1
        self.cancel_requests.append((ticket, client_order_id))
        return self.cancel_result


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.temp.name, "bridge.sqlite3")
        self.terminal = MockTerminal()
        self.config = BridgeConfig(ACCOUNT, BROKER, SERVER, self.db, mutation_enabled=True, permit_hmac_key=KEY)
        self.service = BridgeService(self.config, self.terminal)

    def tearDown(self): self.temp.cleanup()

    def submit_body(self, **overrides):
        body = {"protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0", "accountBinding": dict(BINDING),
                "idempotencyKey": "a" * 64, "clientOrderId": "ve-0123456789abcdef01234567",
                "symbol": "EURUSD", "side": "buy", "orderType": "market", "volume": 0.1,
                "price": None, "stopLoss": 1.09, "takeProfit": 1.12}
        body.update(overrides)
        return body

    def permit_for(self, body, operation="submit", client_order_id=None, **claims):
        digest = claims.pop("request_hash", hashlib.sha256(canonical_json(body)).hexdigest())
        account_ref = claims.pop("account_ref", ACCOUNT)
        return issue_test_permit(KEY, operation, account_ref, body["idempotencyKey"],
                                 client_order_id if client_order_id is not None else body.get("clientOrderId"),
                                 digest, int(__import__("time").time()) + 20, **claims)

    def seed_owned_submission(self, client_order_id="ve-0123456789abcdef01234567", ticket="position-1", symbol="EURUSD"):
        key = hashlib.sha256((client_order_id + ticket).encode()).hexdigest()
        request_hash = hashlib.sha256(("original-submit:" + client_order_id).encode()).hexdigest()
        jti = str(uuid.uuid4())
        receipt = {"mutation": "submit", "outcome": "accepted", "outcomeUnknown": False,
                   "clientOrderId": client_order_id, "idempotencyKey": key, "providerTicket": ticket,
                   "providerStatus": "filled", "symbol": symbol, "volume": 0.1, "filledVolume": 0.1,
                   "averagePrice": 1.1, "timeMs": 1}
        identity = {"accountRef": ACCOUNT, "broker": BROKER, "server": SERVER,
                    "gate9IntentId": "owned-intent", "gate9RequestHash": "1" * 64,
                    "clientOrderId": client_order_id, "idempotencyKey": key,
                    "authorizationId": "owned-authorization", "capabilityJti": jti,
                    "bridgeRequestHash": request_hash,
                    "receiptHash": hashlib.sha256(canonical_json(receipt)).hexdigest()}
        binding = receipt_identity_mac(KEY, identity)
        disposition, _ = self.service.journal.reserve(key, request_hash, "submit", client_order_id, jti,
            "owned-intent", "1" * 64, "owned-authorization", symbol, 0.1, ACCOUNT, BROKER, SERVER, binding)
        self.assertEqual(disposition, "new")
        self.service.journal.finish(key, "accepted", receipt, binding)
        return client_order_id

    def mutation_request(self, operation, client_order_id="ve-0123456789abcdef01234567", ticket=None, **changes):
        key = hashlib.sha256((operation + str(changes)).encode()).hexdigest()
        body = {"protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.0",
                "accountBinding": dict(BINDING), "idempotencyKey": key,
                "clientOrderId": client_order_id, "providerTicket": ticket or ("order-1" if operation == "cancel" else "position-1")}
        if operation == "modify":
            body["symbol"] = "EURUSD"
            body.update(changes or {"stopLoss": 1.095})
            return "PATCH", "/v1/positions/position-1/protection", body
        if operation == "close":
            return "DELETE", f"/v1/positions/{body['providerTicket']}", body
        return "DELETE", f"/v1/orders/{body['providerTicket']}", body

    def test_gate9_handshake_enforces_protocol_compatibility_and_demo_binding(self):
        body = {"protocolId": "veltrixeye.mt5-bridge", "protocolVersion": "1.0.7",
                "requestedCapabilities": ["order_submit", "quote_snapshot"], "accountBinding": {**BINDING, "protocolVersion": "1.0.7"},
                "attestation": None, "transportReadiness": None}
        status, result = self.service.handle("POST", "/v1/handshake", body)
        self.assertEqual((status, result["decision"]), (200, "accepted"))
        self.assertEqual(result["supportedCapabilities"], body["requestedCapabilities"])
        higher = {**body, "protocolVersion": "2.0.0"}
        status, result = self.service.handle("POST", "/v1/handshake", higher)
        self.assertEqual((status, result["decision"]), (409, "protocol_version_unsupported"))
        live = {**body, "accountBinding": {**BINDING, "environment": "live"}}
        status, result = self.service.handle("POST", "/v1/handshake", live)
        self.assertEqual((status, result["decision"]), (409, "live_environment_prohibited"))

    def test_mt5_ticket_adapter_requires_positive_signed_64_bit_decimal(self):
        maximum = "9223372036854775807"
        self.assertEqual(MetaTrader5Terminal._valid_mt5_ticket(maximum), 9_223_372_036_854_775_807)
        for ticket in ("0", "-1", "+1", "01", "9223372036854775808", "1.0", " 1"):
            with self.subTest(ticket=ticket):
                with self.assertRaisesRegex(RuntimeError, "ticket is invalid"):
                    MetaTrader5Terminal._valid_mt5_ticket(ticket)

    def test_mt5_adapter_account_identity_mismatch_refuses_mutation(self):
        terminal = object.__new__(MetaTrader5Terminal)
        terminal.account = lambda: {"login": "123", "broker": "Unexpected", "server": "Demo", "tradeMode": "demo"}
        with self.assertRaisesRegex(RuntimeError, "identity changed"):
            terminal._assert_account_identity({"login": "123", "broker": "Expected", "server": "Demo"})
        terminal.account = lambda: {"login": "123", "broker": "Unexpected", "server": "Demo", "tradeMode": "live"}
        with self.assertRaisesRegex(RuntimeError, "identity changed"):
            terminal._assert_account_identity({"login": "123", "broker": "Unexpected", "server": "Demo"})

    def test_health_account_symbol_and_reconciliation_are_read_only(self):
        status, health = self.service.handle("GET", "/v1/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["healthy"])
        self.assertEqual(health["environment"], "demo")
        self.assertNotIn("password", str(health).lower())
        self.assertEqual(self.service.handle("GET", "/v1/account")[1]["balance"], 10000.0)
        self.assertEqual(self.service.handle("GET", "/v1/symbols/EURUSD")[1]["ask"], 1.1002)
        status, snapshot = self.service.handle("GET", "/v1/reconciliation/snapshot")
        self.assertEqual(status, 200)
        self.assertEqual(len(snapshot["positions"]), 1)
        self.assertEqual(snapshot["correctiveActions"], [])
        self.assertEqual(self.terminal.submit_calls, 0)

    def test_fail_closed_on_live_or_wrong_account(self):
        self.terminal.trade_mode = "live"
        status, result = self.service.handle("GET", "/v1/health")
        self.assertEqual(status, 503)
        self.assertEqual(result["error"], "demo_account_binding_mismatch")
        self.assertTrue(self.terminal.closed)
        self.terminal.trade_mode = "demo"
        self.terminal.account = lambda: {"login": "other", "broker": BROKER, "server": SERVER, "tradeMode": "demo"}
        self.assertEqual(self.service.handle("GET", "/v1/account")[0], 503)

    def test_terminal_recovery_and_provider_exception_redaction(self):
        self.terminal.account_error = "password=never-log-this"
        status, result = self.service.handle("GET", "/v1/health")
        self.assertEqual((status, result["error"]), (503, "terminal_unavailable"))
        self.assertNotIn("never-log-this", repr(result))
        self.assertTrue(self.terminal.closed)
        status, _ = self.service.handle("GET", "/v1/health")
        self.assertEqual(status, 200)
        self.terminal.symbol_error = "secret-token-should-not-leak"
        status, result = self.service.handle("GET", "/v1/symbols/EURUSD")
        self.assertEqual((status, result["error"]), (503, "terminal_unavailable"))
        self.assertNotIn("secret-token-should-not-leak", repr(result))

    def test_durable_submit_lookup_survives_service_restart_without_terminal_access(self):
        body = self.submit_body()
        self.terminal.submit_result = {"status": "partial", "providerStatus": "partial", "ticket": "mt5-partial-17",
                                       "filledVolume": 0.04, "averagePrice": 1.1012}
        status, submitted = self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
        self.assertEqual(status, 200)
        restarted = BridgeService(self.config, self.terminal, MutationJournal(self.db))
        self.terminal.account_error = "terminal intentionally unavailable during journal recovery"
        status, recovered = restarted.handle("GET", f"/v1/mutations/{body['clientOrderId']}")
        self.assertEqual(status, 200)
        self.assertEqual(recovered["accountRef"], ACCOUNT)
        self.assertEqual(recovered["broker"], BROKER)
        self.assertEqual(recovered["server"], SERVER)
        expected_identity = {"accountRef": ACCOUNT, "broker": BROKER, "server": SERVER,
            "gate9IntentId": "test-intent", "gate9RequestHash": "f" * 64,
            "clientOrderId": body["clientOrderId"], "idempotencyKey": body["idempotencyKey"],
            "authorizationId": "test-authorization", "capabilityJti": recovered["capabilityJti"],
            "bridgeRequestHash": recovered["bridgeRequestHash"],
            "receiptHash": hashlib.sha256(canonical_json(recovered["receipt"])).hexdigest()}
        self.assertEqual(recovered["identityBinding"], receipt_identity_mac(KEY, expected_identity))
        self.assertEqual(recovered["gate9IntentId"], "test-intent")
        self.assertEqual(recovered["gate9RequestHash"], "f" * 64)
        self.assertRegex(recovered["bridgeRequestHash"], r"^[0-9a-f]{64}$")
        self.assertEqual(recovered["receipt"], submitted)
        self.assertEqual(recovered["receipt"]["providerTicket"], "mt5-partial-17")
        self.assertEqual(recovered["receipt"]["filledVolume"], 0.04)
        self.assertEqual(self.terminal.submit_calls, 1)

    def test_reserved_crash_receipt_returns_the_newly_committed_hmac_binding(self):
        body = self.submit_body()
        wire_hash = hashlib.sha256(canonical_json(body)).hexdigest()
        self.service.journal.reserve(
            body["idempotencyKey"], wire_hash, "submit", body["clientOrderId"],
            "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "test-intent", "f" * 64,
            "test-authorization", body["symbol"], body["volume"], ACCOUNT, BROKER, SERVER, "pre-reservation-mac",
        )
        lookup = self.service.journal.lookup_submit(body["clientOrderId"], KEY)
        self.assertIsNotNone(lookup)
        self.assertEqual(lookup["receipt"]["outcome"], "uncertain")
        identity = {"accountRef": ACCOUNT, "broker": BROKER, "server": SERVER,
                    "gate9IntentId": "test-intent", "gate9RequestHash": "f" * 64,
                    "clientOrderId": body["clientOrderId"], "idempotencyKey": body["idempotencyKey"],
                    "authorizationId": "test-authorization", "capabilityJti": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                    "bridgeRequestHash": wire_hash,
                    "receiptHash": hashlib.sha256(canonical_json(lookup["receipt"])).hexdigest()}
        self.assertEqual(lookup["identityBinding"], receipt_identity_mac(KEY, identity))
        self.assertEqual(self.terminal.submit_calls, 0)

    def test_submit_rejects_wrong_actual_terminal_broker_or_server_before_journaling(self):
        for field, value in (("broker", "OtherBroker"), ("server", "OtherServer")):
            with self.subTest(field=field):
                setattr(self.terminal, field, value)
                body = self.submit_body(idempotencyKey=("d" if field == "broker" else "e") * 64,
                    clientOrderId="ve-" + ("d" if field == "broker" else "e") * 24)
                status, result = self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
                self.assertEqual((status, result["error"]), (503, "demo_account_binding_mismatch"))
                self.assertEqual(self.terminal.submit_calls, 0)
                self.terminal.broker, self.terminal.server = BROKER, SERVER

    def test_lookup_rejects_missing_or_altered_journal_identity_and_query_substitution(self):
        body = self.submit_body()
        self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
        with self.service.journal._transaction() as db:
            db.execute("UPDATE mutations SET broker_identity=NULL WHERE client_order_id=?", (body["clientOrderId"],))
        status, result = self.service.handle("GET", f"/v1/mutations/{body['clientOrderId']}")
        self.assertEqual((status, result["error"]), (409, "receipt_identity_unverifiable"))
        self.assertEqual(self.terminal.submit_calls, 1)

        tampered = self.submit_body(idempotencyKey="c" * 64, clientOrderId="ve-" + "c" * 24)
        self.service.handle("POST", "/v1/orders", tampered, self.permit_for(tampered))
        with self.service.journal._transaction() as db:
            row = db.execute("SELECT response_json FROM mutations WHERE client_order_id=?", (tampered["clientOrderId"],)).fetchone()
            response = json.loads(row["response_json"])
            response["providerTicket"] = "tampered-ticket"
            db.execute("UPDATE mutations SET response_json=? WHERE client_order_id=?",
                       (json.dumps(response, sort_keys=True, separators=(",", ":")), tampered["clientOrderId"]))
        status, result = self.service.handle("GET", f"/v1/mutations/{tampered['clientOrderId']}")
        self.assertEqual((status, result["error"]), (409, "receipt_identity_unverifiable"))

        altered = self.submit_body(idempotencyKey="f" * 64, clientOrderId="ve-" + "f" * 24)
        self.service.handle("POST", "/v1/orders", altered, self.permit_for(altered))
        with self.service.journal._transaction() as db:
            db.execute("UPDATE mutations SET broker_identity='OtherBroker' WHERE client_order_id=?", (altered["clientOrderId"],))
        status, recovered = self.service.handle("GET", f"/v1/mutations/{altered['clientOrderId']}")
        self.assertEqual((status, recovered["error"]), (409, "receipt_identity_unverifiable"))
        status, result = self.service.handle("GET", f"/v1/mutations/{altered['clientOrderId']}?broker=Fixture Broker")
        self.assertEqual((status, result["error"]), (400, "invalid_client_order_id"))
        self.assertEqual(self.terminal.submit_calls, 3)

    def test_durable_lookup_preserves_uncertain_and_rejected_outcomes(self):
        uncertain = self.submit_body()
        self.terminal.submit_result = None
        self.service.handle("POST", "/v1/orders", uncertain, self.permit_for(uncertain))
        status, outcome = BridgeService(self.config, self.terminal, MutationJournal(self.db)).handle(
            "GET", f"/v1/mutations/{uncertain['clientOrderId']}")
        self.assertEqual(status, 200)
        self.assertEqual(outcome["receipt"]["outcome"], "uncertain")
        self.assertIsNone(outcome["receipt"]["providerTicket"])

        rejected = self.submit_body(idempotencyKey="b" * 64, clientOrderId="ve-abcdef0123456789abcdef01")
        self.terminal.submit_result = {"status": "rejected"}
        self.service.handle("POST", "/v1/orders", rejected, self.permit_for(rejected))
        status, outcome = self.service.handle("GET", f"/v1/mutations/{rejected['clientOrderId']}")
        self.assertEqual(status, 200)
        self.assertEqual(outcome["receipt"]["outcome"], "rejected")
        self.assertIsNone(outcome["receipt"]["providerTicket"])
        self.assertEqual(self.terminal.submit_calls, 2)

    def test_mutations_default_off_even_with_valid_permit(self):
        service = BridgeService(BridgeConfig(ACCOUNT, BROKER, SERVER, self.db, False, KEY), self.terminal)
        body = self.submit_body()
        status, result = service.handle("POST", "/v1/orders", body, self.permit_for(body))
        self.assertEqual((status, result["error"]), (503, "mutations_disabled"))
        self.assertEqual(self.terminal.submit_calls, 0)

    def test_submit_is_durable_idempotent_and_provider_ticket_is_real_adapter_value(self):
        body = self.submit_body()
        permit = self.permit_for(body)
        first = self.service.handle("POST", "/v1/orders", body, permit)
        replay = self.service.handle("POST", "/v1/orders", body, permit)
        self.assertEqual(first[0], 200)
        self.assertEqual(first[1]["outcome"], "accepted")
        self.assertEqual(first[1]["providerTicket"], "mt5-ticket-99")
        self.assertEqual(replay, first)
        self.assertEqual(self.terminal.submit_calls, 1)

    def test_partial_fill_metadata_is_preserved_as_a_verified_acceptance(self):
        self.terminal.submit_result = {"status": "partial", "ticket": "mt5-partial-17",
                                       "filledVolume": 0.004, "averagePrice": 1.1012}
        body = self.submit_body()
        status, result = self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
        self.assertEqual(status, 200)
        self.assertEqual(result["outcome"], "accepted")
        self.assertEqual(result["providerStatus"], "partial")
        self.assertEqual(result["filledVolume"], 0.004)
        self.assertEqual(result["averagePrice"], 1.1012)

    def test_concurrent_duplicate_submit_never_reaches_terminal_twice(self):
        entered, release = threading.Event(), threading.Event()
        self.terminal.submit_block = (entered, release)
        body = self.submit_body()
        permit = self.permit_for(body)
        results = []
        worker = threading.Thread(target=lambda: results.append(self.service.handle("POST", "/v1/orders", body, permit)))
        worker.start()
        self.assertTrue(entered.wait(timeout=2))
        replay = self.service.handle("POST", "/v1/orders", body, permit)
        release.set()
        worker.join(timeout=2)
        self.assertEqual(self.terminal.submit_calls, 1)
        self.assertEqual(results[0][1]["outcome"], "accepted")
        self.assertEqual(replay, results[0])

    def test_uncertain_result_is_sticky_across_service_restart_and_never_retried(self):
        self.terminal.submit_result = None
        body = self.submit_body()
        permit = self.permit_for(body)
        first = self.service.handle("POST", "/v1/orders", body, permit)
        restarted = BridgeService(self.config, self.terminal, MutationJournal(self.db))
        second = restarted.handle("POST", "/v1/orders", body, permit)
        self.assertEqual(first[0], 202)
        self.assertTrue(first[1]["outcomeUnknown"])
        self.assertEqual(second[1], first[1])
        self.assertEqual(self.terminal.submit_calls, 1)

    def test_invalid_permit_binding_protocol_and_unknown_fields_fail_before_order_send(self):
        body = self.submit_body()
        status, response = self.service.handle("POST", "/v1/orders", body, "forged")
        self.assertEqual((status, response["error"]), (403, "execution_permit_required"))
        changed = self.submit_body(accountBinding={**BINDING, "environment": "live"})
        status, _ = self.service.handle("POST", "/v1/orders", changed, self.permit_for(changed))
        self.assertEqual(status, 403)
        extra = self.submit_body(password="must-never-be-accepted")
        status, _ = self.service.handle("POST", "/v1/orders", extra, self.permit_for(extra))
        self.assertEqual(status, 400)
        self.assertEqual(self.terminal.submit_calls, 0)

    def test_raw_request_tampering_invalidates_original_capability_before_terminal_call(self):
        body = self.submit_body()
        original = self.permit_for(body)
        tampered = dict(body, stopLoss=1.05)
        status, result = self.service.handle("POST", "/v1/orders", tampered, original)
        self.assertEqual((status, result["error"]), (403, "execution_permit_required"))
        self.assertEqual(self.terminal.submit_calls, 0)

    def test_idempotency_key_cannot_be_rebound_to_changed_payload(self):
        body = self.submit_body()
        self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
        changed = self.submit_body(volume=0.2)
        status, result = self.service.handle("POST", "/v1/orders", changed, self.permit_for(changed))
        self.assertEqual((status, result["error"]), (409, "idempotency_conflict"))
        self.assertEqual(self.terminal.submit_calls, 1)

    def test_idempotency_replay_cannot_rebind_gate9_intent_or_request_hash(self):
        body = self.submit_body()
        first = self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
        replay = self.service.handle("POST", "/v1/orders", body,
            self.permit_for(body, intent_id="other-intent", gate9_request_hash="9" * 64))
        rebound_authorization = self.service.handle("POST", "/v1/orders", body,
            self.permit_for(body, authorization_id="other-authorization"))
        self.assertEqual(first[0], 200)
        self.assertEqual((replay[0], replay[1]["error"]), (409, "idempotency_conflict"))
        self.assertEqual((rebound_authorization[0], rebound_authorization[1]["error"]), (409, "idempotency_conflict"))
        self.assertEqual(self.terminal.submit_calls, 1)

    def test_rejected_results_are_not_uncertain_and_not_retried(self):
        self.terminal.submit_result = {"status": "rejected"}
        body = self.submit_body()
        first = self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
        second = self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
        self.assertEqual(first[0], 200)
        self.assertEqual(first[1]["outcome"], "rejected")
        self.assertFalse(first[1]["outcomeUnknown"])
        self.assertEqual(second, first)
        self.assertEqual(self.terminal.submit_calls, 1)

    def test_modify_and_close_require_distinct_signed_operations(self):
        client_order_id = self.seed_owned_submission()
        method, path, mod = self.mutation_request("modify", client_order_id, "position-1", stopLoss=1.095, takeProfit=1.13)
        status, modified = self.service.handle(method, path, mod, self.permit_for(mod, "modify"))
        self.assertEqual((status, modified["outcome"]), (200, "accepted"))
        method, path, close = self.mutation_request("close", client_order_id, "position-1")
        status, closed = self.service.handle(method, path, close, self.permit_for(close, "close"))
        self.assertEqual((status, closed["outcome"]), (200, "accepted"))
        self.assertEqual((self.terminal.modify_calls, self.terminal.close_calls), (1, 1))

    def _call_modify(self, **changes):
        client_order_id = self.seed_owned_submission()
        method, path, body = self.mutation_request("modify", client_order_id, "position-1", **changes)
        return body, self.service.handle(method, path, body, self.permit_for(body, "modify"))

    def test_sl_only_update_preserves_existing_take_profit(self):
        _, (status, result) = self._call_modify(stopLoss=1.095)
        self.assertEqual((status, result["outcome"]), (200, "accepted"))
        self.assertEqual(self.terminal.modify_requests[0][2:4], (1.095, 1.12))

    def test_tp_only_update_preserves_existing_stop_loss(self):
        _, (status, result) = self._call_modify(takeProfit=1.13)
        self.assertEqual((status, result["outcome"]), (200, "accepted"))
        self.assertEqual(self.terminal.modify_requests[0][2:4], (1.09, 1.13))

    def test_explicit_null_removes_only_the_requested_protection(self):
        _, (status, result) = self._call_modify(stopLoss=None)
        self.assertEqual((status, result["outcome"]), (200, "accepted"))
        self.assertEqual(self.terminal.modify_requests[0][2:4], (None, 1.12))

    def test_both_protections_are_removed_only_when_both_nulls_are_explicit(self):
        _, (status, result) = self._call_modify(stopLoss=None, takeProfit=None)
        self.assertEqual((status, result["outcome"]), (200, "accepted"))
        self.assertEqual(self.terminal.modify_requests[0][2:4], (None, None))

    def test_one_null_cannot_accidentally_remove_both_when_other_is_already_clear(self):
        client_order_id = self.seed_owned_submission()
        self.terminal.position_record["takeProfit"] = None
        method, path, body = self.mutation_request("modify", client_order_id, "position-1", stopLoss=None)
        status, result = self.service.handle(method, path, body, self.permit_for(body, "modify"))
        self.assertEqual((status, result["error"]), (400, "both_protections_must_be_explicitly_removed"))
        self.assertEqual(self.terminal.modify_calls, 0)

    def test_modify_fails_closed_for_missing_position_ticket_or_symbol_mismatch(self):
        client_order_id = self.seed_owned_submission()
        method, path, body = self.mutation_request("modify", client_order_id, "position-1", stopLoss=1.095)
        self.terminal.position_record = None
        status, result = self.service.handle(method, path, body, self.permit_for(body, "modify"))
        self.assertEqual((status, result["error"]), (409, "mutation_target_not_found"))
        self.assertEqual(self.terminal.modify_calls, 0)

        self.terminal.position_record = {"ticket": "position-1", "symbol": "EURUSD", "magic": 730012,
            "comment": client_order_id, "clientOrderId": client_order_id, "stopLoss": 1.09, "takeProfit": 1.12}
        wrong_ticket = dict(body, providerTicket="position-2")
        status, result = self.service.handle("PATCH", "/v1/positions/position-2/protection", wrong_ticket,
                                             self.permit_for(wrong_ticket, "modify"))
        self.assertEqual((status, result["error"]), (409, "mutation_target_not_found"))
        wrong_symbol = dict(body, symbol="GBPUSD", idempotencyKey="7" * 64)
        status, result = self.service.handle("PATCH", path, wrong_symbol, self.permit_for(wrong_symbol, "modify"))
        self.assertEqual((status, result["error"]), (403, "mutation_target_not_owned"))
        self.assertEqual(self.terminal.modify_calls, 0)

    def test_mutation_replay_authenticates_journal_receipt_without_requiring_target_to_still_exist(self):
        client_order_id = self.seed_owned_submission()
        method, path, body = self.mutation_request("close", client_order_id, "position-1")
        permit = self.permit_for(body, "close")
        status, first = self.service.handle(method, path, body, permit)
        self.assertEqual((status, first["outcome"]), (200, "accepted"))
        self.terminal.position_record = None
        status, replay = self.service.handle(method, path, body, permit)
        self.assertEqual((status, replay), (200, first))
        self.assertEqual(self.terminal.close_calls, 1)

        with self.service.journal._transaction() as db:
            db.execute("UPDATE mutations SET response_json=? WHERE idempotency_key=?",
                       (json.dumps({**first, "outcome": "rejected", "providerTicket": None}), body["idempotencyKey"]))
        status, result = self.service.handle(method, path, body, permit)
        self.assertEqual((status, result["error"]), (409, "mutation_receipt_unverifiable"))
        self.assertEqual(self.terminal.close_calls, 1)

    def test_reserved_mutation_recovery_is_uncertain_and_never_reaches_provider(self):
        client_order_id = self.seed_owned_submission()
        method, path, body = self.mutation_request("close", client_order_id, "position-1")
        permit = self.permit_for(body, "close")
        request_hash = hashlib.sha256(canonical_json(body)).hexdigest()
        claims = self.service.permits.verify(permit, "close", ACCOUNT, body["idempotencyKey"], client_order_id, request_hash)
        account = self.service._account()
        identity = self.service._mutation_identity(claims, account, body, request_hash, "close")
        reserved, _ = self.service.journal.reserve(body["idempotencyKey"], request_hash, "close", client_order_id,
            claims["jti"], claims["gate9IntentId"], claims["gate9RequestHash"], claims["authorizationId"],
            None, None, ACCOUNT, BROKER, SERVER, self.service._receipt_binding(identity, {}), "position-1")
        self.assertEqual(reserved, "new")
        status, receipt = self.service.handle(method, path, body, permit)
        self.assertEqual((status, receipt["outcome"], receipt["outcomeUnknown"]), (202, "uncertain", True))
        self.assertEqual(self.terminal.close_calls, 0)

    def test_modify_provider_rejection_is_durable_and_uncertain_outcome_is_not_retried(self):
        client_order_id = self.seed_owned_submission()
        method, path, rejected = self.mutation_request("modify", client_order_id, "position-1", stopLoss=1.095)
        self.terminal.modify_result = False
        status, result = self.service.handle(method, path, rejected, self.permit_for(rejected, "modify"))
        self.assertEqual((status, result["outcome"]), (200, "rejected"))
        with self.service.journal._transaction() as db:
            state = db.execute("SELECT state FROM mutations WHERE idempotency_key=?", (rejected["idempotencyKey"],)).fetchone()[0]
        self.assertEqual(state, "rejected")

        uncertain = dict(rejected, idempotencyKey="8" * 64, stopLoss=1.096)
        self.terminal.modify_result = None
        permit = self.permit_for(uncertain, "modify")
        first = self.service.handle(method, path, uncertain, permit)
        replay = self.service.handle(method, path, uncertain, permit)
        self.assertEqual(first[0], 202)
        self.assertTrue(first[1]["outcomeUnknown"])
        self.assertEqual(replay[1], first[1])
        self.assertEqual(self.terminal.modify_calls, 2)

    def test_foreign_manual_mismatched_account_and_missing_owner_records_fail_closed(self):
        client_order_id = self.seed_owned_submission()
        method, path, body = self.mutation_request("modify", client_order_id, "position-1", stopLoss=1.095)
        invalid_records = [
            {"ticket": "position-1", "symbol": "EURUSD", "magic": 7, "comment": client_order_id,
             "clientOrderId": client_order_id, "stopLoss": 1.09, "takeProfit": 1.12},
            {"ticket": "position-1", "symbol": "EURUSD", "magic": 730012, "comment": "manual",
             "clientOrderId": "manual", "stopLoss": 1.09, "takeProfit": 1.12},
            {"ticket": "position-1", "symbol": "EURUSD", "magic": 730012, "comment": "ve-ffffffffffffffffffffffff",
             "clientOrderId": "ve-ffffffffffffffffffffffff", "stopLoss": 1.09, "takeProfit": 1.12},
            {"ticket": "position-1", "symbol": "GBPUSD", "magic": 730012, "comment": client_order_id,
             "clientOrderId": client_order_id, "stopLoss": 1.09, "takeProfit": 1.12},
        ]
        for record in invalid_records:
            with self.subTest(record=record):
                self.terminal.position_record = record
                status, result = self.service.handle(method, path, body, self.permit_for(body, "modify"))
                self.assertIn(status, (403, 409))
                self.assertEqual(self.terminal.modify_calls, 0)
        self.terminal.position_record = {**invalid_records[0], "magic": 730012, "comment": client_order_id,
                                          "clientOrderId": client_order_id, "symbol": "EURUSD"}
        self.terminal.login = "different-account"
        status, result = self.service.handle(method, path, body, self.permit_for(body, "modify"))
        self.assertEqual(status, 503)
        self.assertEqual(self.terminal.modify_calls, 0)

    def test_owned_pending_order_can_be_cancelled_but_foreign_or_manual_orders_cannot(self):
        client_order_id = self.seed_owned_submission(ticket="order-1")
        method, path, body = self.mutation_request("cancel", client_order_id, "order-1")
        status, result = self.service.handle(method, path, body, self.permit_for(body, "cancel"))
        self.assertEqual((status, result["outcome"]), (200, "accepted"))
        self.assertEqual(self.terminal.cancel_calls, 1)

        self.terminal.order_record.update({"magic": 0})
        foreign = dict(body, idempotencyKey="9" * 64, clientOrderId="ve-abcdef0123456789abcdef01")
        self.seed_owned_submission(foreign["clientOrderId"], "order-1")
        status, result = self.service.handle(method, path, foreign, self.permit_for(foreign, "cancel"))
        self.assertEqual((status, result["error"]), (403, "mutation_target_not_owned"))
        self.assertEqual(self.terminal.cancel_calls, 1)

    def test_wrong_capability_bindings_fail_for_each_mutation_before_provider_call(self):
        operations = ("submit", "modify", "close", "cancel")
        for operation in operations:
            with self.subTest(operation=operation):
                client_order_id = "ve-" + ("a" if operation == "submit" else "b" if operation == "modify" else "c" if operation == "close" else "d") * 24
                if operation == "submit":
                    method, path, body = "POST", "/v1/orders", self.submit_body(clientOrderId=client_order_id,
                        idempotencyKey=hashlib.sha256((operation + "-id").encode()).hexdigest())
                else:
                    body_operation = operation
                    if body_operation in ("modify", "close"):
                        self.seed_owned_submission(client_order_id, "position-1")
                    else:
                        self.seed_owned_submission(client_order_id, "order-1")
                    method, path, body = self.mutation_request(body_operation, client_order_id,
                        "order-1" if operation == "cancel" else "position-1", stopLoss=1.095) if operation == "modify" else self.mutation_request(body_operation, client_order_id,
                        "order-1" if operation == "cancel" else "position-1")
                expected_calls = (self.terminal.submit_calls, self.terminal.modify_calls, self.terminal.close_calls, self.terminal.cancel_calls)
                cases = [
                    {"broker": "OtherBroker"}, {"server": "OtherServer"}, {"account_ref": "other-account"},
                    {"request_hash": "0" * 64}, {"client_order_id": "ve-" + "e" * 24},
                ]
                for overrides in cases:
                    permit = self.permit_for(body, operation, **overrides)
                    status, _ = self.service.handle(method, path, body, permit)
                    self.assertEqual(status, 403, (operation, overrides, status))
                wrong_operation = self.permit_for(body, "not-" + operation)
                self.assertEqual(self.service.handle(method, path, body, wrong_operation)[0], 403)
                self.assertEqual((self.terminal.submit_calls, self.terminal.modify_calls, self.terminal.close_calls,
                                  self.terminal.cancel_calls), expected_calls)

    def test_transport_listener_refuses_to_start_without_mutual_tls_material(self):
        with self.assertRaises(OSError):
            create_tls_server(self.service, "127.0.0.1", 0, "missing-server.crt", "missing-server.key", "missing-client-ca.crt")

    def test_new_client_order_id_cannot_submit_again_under_a_new_idempotency_key(self):
        body = self.submit_body()
        self.service.handle("POST", "/v1/orders", body, self.permit_for(body))
        duplicate = self.submit_body(idempotencyKey="d" * 64)
        status, result = self.service.handle("POST", "/v1/orders", duplicate, self.permit_for(duplicate))
        self.assertEqual((status, result["error"]), (409, "client_order_id_already_reserved"))
        self.assertEqual(self.terminal.submit_calls, 1)

    def test_expired_or_wrong_operation_permit_refuses(self):
        body = self.submit_body()
        digest = hashlib.sha256(canonical_json(body)).hexdigest()
        expired = issue_test_permit(KEY, "submit", ACCOUNT, body["idempotencyKey"], body["clientOrderId"], digest, 1)
        self.assertEqual(self.service.handle("POST", "/v1/orders", body, expired)[0], 403)
        wrong_op = self.permit_for(body, "close")
        self.assertEqual(self.service.handle("POST", "/v1/orders", body, wrong_op)[0], 403)
        self.assertEqual(self.terminal.submit_calls, 0)


if __name__ == "__main__": unittest.main(verbosity=2)
