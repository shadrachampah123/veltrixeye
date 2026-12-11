"""VeltrixEye standalone Windows MT5 bridge (Gate 9 wire boundary).

This process is intentionally not imported by the API. Production mutations are
fail-closed unless the API supplies a short-lived HMAC capability issued only
after B1 authorization and the durable Gate 9 B2 barrier have been consumed.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import math
import os
import re
import sqlite3
import ssl
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Protocol
from urllib.parse import unquote, urlsplit

PROTOCOL_ID = "veltrixeye.mt5-bridge"
PROTOCOL_VERSION = "1.0.0"
LOG = logging.getLogger("veltrixeye.mt5bridge")


class JsonFormatter(logging.Formatter):
    ALLOWED = ("method", "path", "status", "host", "port", "environment", "mutationsEnabled")
    def format(self, record: logging.LogRecord) -> str:
        row = {"timestamp": utc_now(), "level": record.levelname, "event": record.getMessage()}
        for key in self.ALLOWED:
            value = getattr(record, key, None)
            if value is not None:
                row[key] = value
        return json.dumps(row, separators=(",", ":"), ensure_ascii=True)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def canonical_json(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode()


def canonical_receipt_json(value: Any) -> bytes:
    """Canonicalize JSON receipt numbers to the same representation as JS JSON.stringify."""
    def normalize(item):
        if isinstance(item, float) and item.is_integer():
            return int(item)
        if isinstance(item, list):
            return [normalize(child) for child in item]
        if isinstance(item, dict):
            return {key: normalize(child) for key, child in item.items()}
        return item
    return canonical_json(normalize(value))


def receipt_identity_mac(key: bytes, identity: dict[str, str]) -> str:
    """Authenticate mutation identity plus the canonical durable receipt hash."""
    message = b"veltrixeye.mt5-bridge:receipt-identity:v1:" + canonical_json(identity)
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON object key")
        result[key] = value
    return result


def parse_json(raw: bytes):
    def reject_constant(_value):
        raise ValueError("non-finite JSON number")
    return json.loads(raw, object_pairs_hook=_unique_object, parse_constant=reject_constant)


def safe_equal(left: str, right: str) -> bool:
    return hmac.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


def route_template(path: str) -> str:
    fixed = {"/v1/handshake", "/v1/health", "/v1/account", "/v1/orders", "/v1/positions",
             "/v1/reconciliation/snapshot"}
    if path.startswith("/v1/mutations/"):
        return "/v1/mutations/{clientOrderId}"
    if path in fixed:
        return path
    if path.startswith("/v1/symbols/") and "/" not in path.removeprefix("/v1/symbols/"):
        return "/v1/symbols/{symbol}"
    if path.startswith("/v1/positions/"):
        return "/v1/positions/{ticket}/protection" if path.endswith("/protection") else "/v1/positions/{ticket}"
    if path.startswith("/v1/orders/"):
        return "/v1/orders/{ticket}"
    return "/unknown"


class BridgeError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


class Terminal(Protocol):
    def connect(self) -> None: ...
    def shutdown(self) -> None: ...
    def account(self) -> dict[str, Any]: ...
    def symbol(self, symbol: str) -> dict[str, Any] | None: ...
    def orders(self) -> list[dict[str, Any]]: ...
    def positions(self) -> list[dict[str, Any]]: ...
    def submit_market(self, order: dict[str, Any]) -> dict[str, Any] | None: ...
    def modify_position(self, ticket: str, symbol: str, stop_loss: float | None, take_profit: float | None) -> bool | None: ...
    def close_position(self, ticket: str) -> bool | None: ...
    def cancel_order(self, ticket: str) -> bool | None: ...


@dataclass(frozen=True)
class BridgeConfig:
    account_ref: str
    broker: str
    server: str
    database_path: str
    mutation_enabled: bool = False
    permit_hmac_key: bytes = b""
    permit_max_age_seconds: int = 30


class MutationJournal:
    """Durable at-most-once reservation ledger. An unresolved entry is never retried."""
    def __init__(self, path: str):
        self.path = path
        self.lock = threading.RLock()
        with self._transaction() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS mutations (
                idempotency_key TEXT PRIMARY KEY,
                request_hash TEXT NOT NULL,
                operation TEXT NOT NULL,
                client_order_id TEXT,
                state TEXT NOT NULL CHECK(state IN ('reserved','accepted','rejected','uncertain')),
                response_json TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                capability_jti TEXT,
                gate9_intent_id TEXT,
                gate9_request_hash TEXT,
                authorization_id TEXT,
                symbol TEXT,
                volume REAL
            )""")
            columns = {row["name"] for row in db.execute("PRAGMA table_info(mutations)")}
            for name in ("capability_jti", "gate9_intent_id", "gate9_request_hash", "authorization_id", "symbol", "volume",
                         "account_ref", "broker_identity", "server_identity", "identity_binding"):
                if name not in columns:
                    db.execute(f"ALTER TABLE mutations ADD COLUMN {name} {'REAL' if name == 'volume' else 'TEXT'}")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS mutations_capability_jti_uniq ON mutations(capability_jti) WHERE capability_jti IS NOT NULL")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS mutations_submit_client_order_uniq ON mutations(client_order_id) WHERE operation='submit' AND client_order_id IS NOT NULL")

    def _db(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        db.row_factory = sqlite3.Row
        return db

    @contextmanager
    def _transaction(self):
        db = self._db()
        try:
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

    def reserve(self, key: str, request_hash: str, operation: str, client_order_id: str | None,
                capability_jti: str, gate9_intent_id: str, gate9_request_hash: str, authorization_id: str,
                symbol: str | None = None, volume: float | None = None,
                account_ref: str | None = None, broker_identity: str | None = None,
                server_identity: str | None = None, identity_binding: str | None = None) -> tuple[str, dict[str, Any] | None]:
        with self.lock, self._transaction() as db:
            row = db.execute("""SELECT request_hash,state,response_json,gate9_intent_id,gate9_request_hash,authorization_id,client_order_id,
                                      account_ref,broker_identity,server_identity,identity_binding
                              FROM mutations WHERE idempotency_key=?""", (key,)).fetchone()
            if row:
                if (row["request_hash"] != request_hash
                        or row["gate9_intent_id"] != gate9_intent_id
                        or row["gate9_request_hash"] != gate9_request_hash
                        or row["authorization_id"] != authorization_id
                        or row["client_order_id"] != client_order_id
                        or (operation == "submit" and (row["account_ref"] != account_ref
                            or row["broker_identity"] != broker_identity or row["server_identity"] != server_identity))):
                    return "conflict", {"error": "idempotency_conflict"}
                if row["state"] == "reserved":
                    return "replay", {"outcome": "uncertain", "outcomeUnknown": True, "code": "mutation_outcome_unresolved"}
                return "replay", json.loads(row["response_json"]) if row["response_json"] else {"outcome": "uncertain", "outcomeUnknown": True, "code": "mutation_outcome_unresolved"}
            prior_capability = db.execute("SELECT idempotency_key FROM mutations WHERE capability_jti=?", (capability_jti,)).fetchone()
            if prior_capability:
                return "conflict", {"error": "capability_already_consumed"}
            if operation == "submit" and client_order_id:
                existing = db.execute("SELECT idempotency_key FROM mutations WHERE operation='submit' AND client_order_id=?", (client_order_id,)).fetchone()
                if existing:
                    return "conflict", {"error": "client_order_id_already_reserved"}
            now = utc_now()
            db.execute("""INSERT INTO mutations(idempotency_key,request_hash,operation,client_order_id,state,response_json,
                           created_at,updated_at,capability_jti,gate9_intent_id,gate9_request_hash,authorization_id,
                           symbol,volume,account_ref,broker_identity,server_identity,identity_binding)
                           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                       (key, request_hash, operation, client_order_id, "reserved", None, now, now,
                        capability_jti, gate9_intent_id, gate9_request_hash, authorization_id, symbol, volume,
                        account_ref, broker_identity, server_identity, identity_binding))
            return "new", None

    def lookup_submit(self, client_order_id: str, hmac_key: bytes) -> dict[str, Any] | None:
        """Return a durable receipt whose full content is authenticated without terminal I/O."""
        with self.lock:
            with self._transaction() as db:
                row = db.execute("""SELECT idempotency_key,request_hash,gate9_intent_id,gate9_request_hash,
                    authorization_id,capability_jti,state,response_json,created_at,symbol,volume,
                    account_ref,broker_identity,server_identity,identity_binding
                    FROM mutations WHERE operation='submit' AND client_order_id=?""", (client_order_id,)).fetchone()
                if row is None:
                    return None
                response = parse_json(row["response_json"].encode()) if row["response_json"] else None
                if not isinstance(response, dict):
                    # A crash after reservation is not evidence of absence. Make
                    # uncertainty durable once and never retry the broker call.
                    try:
                        created = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
                        time_ms = int(created.timestamp() * 1000)
                    except (TypeError, ValueError):
                        time_ms = 0
                    response = {"mutation": "submit", "outcome": "uncertain", "outcomeUnknown": True,
                                "evidence": None, "condition": None, "clientOrderId": client_order_id,
                                "idempotencyKey": row["idempotency_key"], "providerTicket": None,
                                "providerStatus": "uncertain", "filledVolume": 0, "averagePrice": None,
                                "symbol": row["symbol"], "volume": row["volume"], "timeMs": time_ms}
                receipt_hash = hashlib.sha256(canonical_receipt_json(response)).hexdigest()
                identity = {"accountRef": row["account_ref"], "broker": row["broker_identity"],
                    "server": row["server_identity"], "gate9IntentId": row["gate9_intent_id"],
                    "gate9RequestHash": row["gate9_request_hash"], "clientOrderId": client_order_id,
                    "idempotencyKey": row["idempotency_key"], "authorizationId": row["authorization_id"],
                    "capabilityJti": row["capability_jti"], "bridgeRequestHash": row["request_hash"],
                    "receiptHash": receipt_hash}
                expected_binding = receipt_identity_mac(hmac_key, identity)
                if row["response_json"]:
                    if row["identity_binding"] != expected_binding:
                        raise BridgeError(409, "receipt_identity_unverifiable")
                else:
                    db.execute("UPDATE mutations SET state='uncertain',response_json=?,identity_binding=?,updated_at=? WHERE idempotency_key=? AND state='reserved'",
                               (json.dumps(response, sort_keys=True, separators=(",", ":")), expected_binding, utc_now(), row["idempotency_key"]))
                return {"accountRef": row["account_ref"], "broker": row["broker_identity"], "server": row["server_identity"],
                        "gate9IntentId": row["gate9_intent_id"], "gate9RequestHash": row["gate9_request_hash"],
                        "authorizationId": row["authorization_id"], "capabilityJti": row["capability_jti"],
                        "bridgeRequestHash": row["request_hash"], "identityBinding": row["identity_binding"],
                        "receipt": response}

    def finish(self, key: str, state: str, response: dict[str, Any], identity_binding: str | None = None) -> None:
        if state not in ("accepted", "rejected", "uncertain"):
            raise ValueError("invalid terminal journal state")
        with self.lock, self._transaction() as db:
            cursor = db.execute("UPDATE mutations SET state=?,response_json=?,updated_at=?,identity_binding=COALESCE(?,identity_binding) WHERE idempotency_key=? AND state='reserved'",
                                (state, json.dumps(response, sort_keys=True, separators=(",", ":")), utc_now(), identity_binding, key))
            if cursor.rowcount != 1:
                raise RuntimeError("mutation journal state transition failed")


class PermitVerifier:
    """HMAC capability verifier; the raw key is never logged or returned."""
    def __init__(self, key: bytes, max_age_seconds: int = 30, clock=time.time):
        self.key, self.max_age_seconds, self.clock = key, max_age_seconds, clock

    def verify(self, token: str | None, operation: str, account_ref: str, idempotency_key: str,
               client_order_id: str | None, request_hash: str) -> dict[str, Any] | None:
        if not self.key or not token or len(token) > 2048 or token.count(".") != 1:
            return None
        encoded, signature = token.split(".", 1)
        try:
            payload = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
            claims = json.loads(payload)
            expected_sig = hmac.new(self.key, encoded.encode("ascii"), hashlib.sha256).hexdigest()
            expires = int(claims["expiresAt"])
        except (ValueError, TypeError, KeyError, json.JSONDecodeError, UnicodeError):
            return None
        if not safe_equal(expected_sig, signature):
            return None
        # Claims are deliberately closed. No unknown fields or caller-provided approval booleans.
        if set(claims) != {"accountRef", "broker", "server", "authorizationId", "clientOrderId", "expiresAt", "gate9IntentId", "gate9RequestHash", "idempotencyKey", "jti", "operation", "requestHash"}:
            return None
        now = int(self.clock())
        valid = (claims.get("operation") == operation and claims.get("accountRef") == account_ref
                and isinstance(claims.get("broker"), str) and 1 <= len(claims["broker"]) <= 128
                and isinstance(claims.get("server"), str) and 1 <= len(claims["server"]) <= 128
                and claims.get("idempotencyKey") == idempotency_key
                and claims.get("clientOrderId") == client_order_id
                and claims.get("requestHash") == request_hash
                and isinstance(claims.get("gate9RequestHash"), str)
                and re.fullmatch(r"[0-9a-f]{64}", claims["gate9RequestHash"]) is not None
                and isinstance(claims.get("gate9IntentId"), str) and bool(claims["gate9IntentId"])
                and isinstance(claims.get("authorizationId"), str) and bool(claims["authorizationId"])
                and isinstance(claims.get("jti"), str) and re.fullmatch(r"[0-9a-f-]{36}", claims["jti"]) is not None
                and now < expires <= now + self.max_age_seconds)
        return claims if valid else None


class BridgeService:
    def __init__(self, config: BridgeConfig, terminal: Terminal, journal: MutationJournal | None = None,
                 clock=time.time):
        self.config = config
        self.terminal = terminal
        self.journal = journal or MutationJournal(config.database_path)
        self.permits = PermitVerifier(config.permit_hmac_key, config.permit_max_age_seconds, clock)
        self.lock = threading.RLock()
        self.connected = False
        self.last_heartbeat = 0.0
        self._heartbeat_stop = threading.Event()
        self._heartbeat_thread: threading.Thread | None = None

    def start_heartbeat(self, interval_seconds: float = 10.0) -> None:
        if not 1 <= interval_seconds <= 60:
            raise ValueError("heartbeat interval out of bounds")
        if self._heartbeat_thread and self._heartbeat_thread.is_alive():
            return
        self._heartbeat_stop.clear()
        def run() -> None:
            while not self._heartbeat_stop.wait(interval_seconds):
                try:
                    self._account()
                except BridgeError:
                    LOG.warning("terminal_heartbeat_unhealthy")
        self._heartbeat_thread = threading.Thread(target=run, name="mt5-bridge-heartbeat", daemon=True)
        self._heartbeat_thread.start()

    def stop_heartbeat(self) -> None:
        self._heartbeat_stop.set()
        if self._heartbeat_thread:
            self._heartbeat_thread.join(timeout=2)
            self._heartbeat_thread = None

    def _connect(self) -> None:
        with self.lock:
            try:
                self.terminal.connect()
                account = self.terminal.account()
                self._assert_demo_account(account)
                self.connected = True
                self.last_heartbeat = time.time()
            except BridgeError:
                self.connected = False
                try:
                    self.terminal.shutdown()
                except Exception:
                    pass
                raise
            except Exception:
                self.connected = False
                try:
                    self.terminal.shutdown()
                except Exception:
                    pass
                raise BridgeError(503, "terminal_unavailable") from None

    def _assert_demo_account(self, account: dict[str, Any]) -> None:
        if (account.get("tradeMode") != "demo" or str(account.get("login")) != self.config.account_ref
                or account.get("broker") != self.config.broker or account.get("server") != self.config.server):
            self.connected = False
            try:
                self.terminal.shutdown()
            except Exception:
                pass
            raise BridgeError(503, "demo_account_binding_mismatch")

    def _disconnect_after_failure(self) -> None:
        self.connected = False
        try:
            self.terminal.shutdown()
        except Exception:
            pass

    def _read_terminal(self, callback):
        with self.lock:
            try:
                return callback()
            except BridgeError:
                raise
            except Exception:
                self._disconnect_after_failure()
                raise BridgeError(503, "terminal_unavailable") from None

    def _account(self) -> dict[str, Any]:
        if not self.connected or time.time() - self.last_heartbeat > 30:
            self._connect()
        with self.lock:
            try:
                account = self.terminal.account()
                self._assert_demo_account(account)
                self.last_heartbeat = time.time()
                return {k: account.get(k) for k in ("login", "broker", "server", "currency", "balance", "equity", "marginFree", "tradeMode")}
            except BridgeError:
                raise
            except Exception:
                self._disconnect_after_failure()
                raise BridgeError(503, "terminal_unavailable") from None

    @staticmethod
    def _version_supported(version: Any) -> bool:
        if not isinstance(version, str) or not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version):
            return False
        major, minor, patch = (int(part) for part in version.split("."))
        return major == 1 and minor == 0 and patch <= 1_000_000

    def _binding(self, body: dict[str, Any]) -> None:
        binding = body.get("accountBinding")
        fields = {"protocolId", "protocolVersion", "accountRef", "broker", "server", "environment"}
        if not isinstance(binding, dict) or set(binding) != fields:
            raise BridgeError(400, "binding_malformed")
        if (binding.get("protocolId") != PROTOCOL_ID or not self._version_supported(binding.get("protocolVersion"))
                or binding.get("accountRef") != self.config.account_ref or binding.get("broker") != self.config.broker
                or binding.get("server") != self.config.server or binding.get("environment") != "demo"):
            raise BridgeError(403, "account_binding_mismatch")

    def _handshake(self, body: Any) -> dict[str, Any]:
        fields = {"protocolId", "protocolVersion", "requestedCapabilities", "accountBinding", "attestation", "transportReadiness"}
        if not isinstance(body, dict) or set(body) - fields or not {"protocolId", "protocolVersion", "accountBinding"}.issubset(body):
            raise BridgeError(400, "handshake_malformed")
        decision = "accepted"
        requested = body.get("requestedCapabilities", [])
        supported = {"order_submit", "order_cancel", "order_modify", "position_close", "quote_snapshot", "reconciliation_lookup", "client_order_id_echo"}
        if body.get("protocolId") != PROTOCOL_ID:
            decision = "protocol_identity_mismatch"
        elif not self._version_supported(body.get("protocolVersion")):
            decision = "protocol_version_unsupported"
        elif not isinstance(requested, list) or len(requested) > len(supported) or any(not isinstance(x, str) for x in requested):
            decision = "handshake_malformed"
        elif any(x not in supported for x in requested):
            decision = "capability_unsupported"
        else:
            try:
                self._binding({"accountBinding": body["accountBinding"]})
            except BridgeError:
                environment = body.get("accountBinding", {}).get("environment") if isinstance(body.get("accountBinding"), dict) else None
                decision = "live_environment_prohibited" if environment == "live" else "account_identity_mismatch"
        attestation = body.get("attestation")
        if decision == "accepted" and attestation is not None:
            expected_fields = {"accountRef", "broker", "server", "environment", "attestedAt", "identityFingerprint", "credentialBinding"}
            if not isinstance(attestation, dict) or set(attestation) != expected_fields:
                decision = "attestation_mismatch"
            else:
                cred = attestation.get("credentialBinding")
                if (attestation.get("accountRef") != self.config.account_ref or attestation.get("broker") != self.config.broker
                        or attestation.get("server") != self.config.server or attestation.get("environment") != "demo"
                        or not isinstance(attestation.get("identityFingerprint"), str)
                        or not re.fullmatch(r"[0-9a-f]{64}", attestation["identityFingerprint"])
                        or not isinstance(cred, dict) or set(cred) != {"attestationCredentialRef", "brokerCredentialRef", "secretManagerIntegrated"}
                        or not isinstance(cred.get("attestationCredentialRef"), str)
                        or cred.get("attestationCredentialRef") != cred.get("brokerCredentialRef")
                        or cred.get("secretManagerIntegrated") is not False):
                    decision = "attestation_mismatch"
        readiness = body.get("transportReadiness")
        if decision == "accepted" and readiness is not None:
            if (not isinstance(readiness, dict) or set(readiness) != {"ready", "code", "satisfied", "evaluatedAt"}
                    or not isinstance(readiness.get("ready"), bool) or not isinstance(readiness.get("satisfied"), list)
                    or readiness.get("ready") != (readiness.get("code") == "ready")):
                decision = "handshake_malformed"
        return {"protocolId": PROTOCOL_ID, "protocolVersion": PROTOCOL_VERSION,
                "supportedCapabilities": [x for x in requested if x in supported] if isinstance(requested, list) else [],
                "accountBinding": {"protocolId": PROTOCOL_ID, "protocolVersion": PROTOCOL_VERSION,
                                   "accountRef": self.config.account_ref, "broker": self.config.broker,
                                   "server": self.config.server, "environment": "demo"},
                "decision": decision, "attestedAt": utc_now()}

    @staticmethod
    def _strict_body(body: Any, fields: set[str]) -> dict[str, Any]:
        if not isinstance(body, dict) or set(body) != fields:
            raise BridgeError(400, "request_malformed")
        return body

    @staticmethod
    def _valid_order_identity(value: Any) -> bool:
        return isinstance(value, str) and (re.fullmatch(r"ve-[0-9a-f]{24}", value) is not None
            or re.fullmatch(r"ve-[0-9a-f]{20}-r[1-9][0-9]{0,8}", value) is not None)

    @staticmethod
    def _valid_key(value: Any) -> bool:
        return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None

    def _require_permit(self, body: dict[str, Any], operation: str, token: str | None,
                        client_order_id: str | None, raw_body: bytes | None) -> tuple[str, dict[str, Any]]:
        if not self.config.mutation_enabled:
            raise BridgeError(503, "mutations_disabled")
        self._binding(body)
        key = body.get("idempotencyKey")
        if not self._valid_key(key):
            raise BridgeError(400, "invalid_idempotency_key")
        request_hash = hashlib.sha256(raw_body if raw_body is not None else canonical_json(body)).hexdigest()
        claims = self.permits.verify(token, operation, self.config.account_ref, key, client_order_id, request_hash)
        if claims is None:
            raise BridgeError(403, "execution_permit_required")
        return request_hash, claims

    def handle(self, method: str, path: str, body: Any = None, permit: str | None = None,
               raw_body: bytes | None = None) -> tuple[int, dict[str, Any]]:
        try:
            if method == "POST" and path == "/v1/handshake":
                result = self._handshake(body)
                return (200 if result["decision"] == "accepted" else 409), result
            if method == "GET" and path == "/v1/health":
                self._account()
                return 200, {"healthy": True, "authenticated": True, "connected": True,
                             "protocolId": PROTOCOL_ID, "protocolVersion": PROTOCOL_VERSION,
                             "accountRef": self.config.account_ref, "environment": "demo",
                             "lastHeartbeatAt": utc_now()}
            if method == "GET" and path == "/v1/account":
                return 200, self._account()
            if method == "GET" and path.startswith("/v1/symbols/"):
                self._account()
                symbol = unquote(path.removeprefix("/v1/symbols/"))
                if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,31}", symbol):
                    raise BridgeError(400, "invalid_symbol")
                row = self._read_terminal(lambda: self.terminal.symbol(symbol))
                if row is None:
                    raise BridgeError(404, "symbol_not_found")
                return 200, row
            if method == "GET" and path == "/v1/orders":
                self._account()
                return 200, {"orders": self._read_terminal(self.terminal.orders)}
            if method == "GET" and path == "/v1/positions":
                self._account()
                return 200, {"positions": self._read_terminal(self.terminal.positions)}
            if method == "GET" and path == "/v1/reconciliation/snapshot":
                self._account()
                def snapshot():
                    return self.terminal.orders(), self.terminal.positions()
                orders, positions = self._read_terminal(snapshot)
                return 200, {"observedAt": utc_now(), "orders": orders, "positions": positions,
                             "automationChanged": False, "correctiveActions": []}
            if method == "GET" and path.startswith("/v1/mutations/"):
                # This is a read-only durable journal lookup. Do not require a
                # live terminal heartbeat: its purpose is crash/reconnect recovery.
                client_order_id = unquote(path.removeprefix("/v1/mutations/"))
                if not self._valid_order_identity(client_order_id):
                    raise BridgeError(400, "invalid_client_order_id")
                receipt = self.journal.lookup_submit(client_order_id, self.config.permit_hmac_key)
                if receipt is None:
                    raise BridgeError(404, "mutation_not_found")
                if (not isinstance(receipt.get("accountRef"), str) or not receipt["accountRef"]
                        or not isinstance(receipt.get("broker"), str) or not receipt["broker"]
                        or not isinstance(receipt.get("server"), str) or not receipt["server"]
                        or not isinstance(receipt.get("identityBinding"), str)
                        or not re.fullmatch(r"[0-9a-f]{64}", receipt["identityBinding"])):
                    raise BridgeError(409, "receipt_identity_unverifiable")
                return 200, receipt
            if method == "POST" and path == "/v1/orders":
                fields = {"protocolId", "protocolVersion", "accountBinding", "idempotencyKey", "clientOrderId",
                          "symbol", "side", "orderType", "volume", "price", "stopLoss", "takeProfit"}
                row = self._strict_body(body, fields)
                if row["protocolId"] != PROTOCOL_ID or not self._version_supported(row["protocolVersion"]):
                    raise BridgeError(400, "protocol_version_unsupported")
                if not self._valid_order_identity(row["clientOrderId"]):
                    raise BridgeError(400, "invalid_client_order_id")
                if row["orderType"] != "market" or row["price"] is not None or row["side"] not in ("buy", "sell"):
                    raise BridgeError(400, "invalid_order_parameters")
                if (not isinstance(row["symbol"], str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,31}", row["symbol"])
                        or not isinstance(row["volume"], (int, float)) or isinstance(row["volume"], bool)
                        or not math.isfinite(row["volume"]) or not 0 < row["volume"] <= 1_000_000):
                    raise BridgeError(400, "invalid_order_parameters")
                for field in ("stopLoss", "takeProfit"):
                    if (not isinstance(row[field], (int, float)) or isinstance(row[field], bool)
                            or not math.isfinite(row[field]) or not 0 < row[field] <= 1_000_000_000_000):
                        raise BridgeError(400, "invalid_order_parameters")
                request_hash, capability = self._require_permit(row, "submit", permit, row["clientOrderId"], raw_body)
                terminal_account = self._account()
                # The bridge independently reads account_info() immediately before
                # reserving the mutation. API-supplied claims/body values must
                # agree with that actual terminal context and are never copied
                # into the journal as the identity source.
                actual_account_ref = str(terminal_account.get("login", ""))
                actual_broker = terminal_account.get("broker")
                actual_server = terminal_account.get("server")
                if (not actual_account_ref or not isinstance(actual_broker, str) or not actual_broker
                        or not isinstance(actual_server, str) or not actual_server
                        or capability.get("accountRef") != actual_account_ref
                        or capability.get("broker") != actual_broker
                        or capability.get("server") != actual_server
                        or row["accountBinding"].get("accountRef") != actual_account_ref
                        or row["accountBinding"].get("broker") != actual_broker
                        or row["accountBinding"].get("server") != actual_server):
                    raise BridgeError(403, "terminal_identity_capability_mismatch")
                identity = {"accountRef": actual_account_ref, "broker": actual_broker, "server": actual_server,
                    "gate9IntentId": capability["gate9IntentId"], "gate9RequestHash": capability["gate9RequestHash"],
                    "clientOrderId": row["clientOrderId"], "idempotencyKey": row["idempotencyKey"],
                    "authorizationId": capability["authorizationId"], "capabilityJti": capability["jti"],
                    "bridgeRequestHash": request_hash, "receiptHash": hashlib.sha256(canonical_json({})).hexdigest()}
                identity_binding = receipt_identity_mac(self.config.permit_hmac_key, identity)
                disposition, old = self.journal.reserve(row["idempotencyKey"], request_hash, "submit", row["clientOrderId"],
                    capability["jti"], capability["gate9IntentId"], capability["gate9RequestHash"],
                    capability["authorizationId"], row["symbol"], float(row["volume"]),
                    actual_account_ref, actual_broker, actual_server, identity_binding)
                if disposition == "conflict": raise BridgeError(409, (old or {}).get("error", "idempotency_conflict"))
                if disposition == "replay":
                    return 200, old or {"outcome": "uncertain", "outcomeUnknown": True}
                try:
                    with self.lock:
                        response = self.terminal.submit_market(row)
                except Exception:
                    response = None
                if not isinstance(response, dict) or response.get("status") not in ("accepted", "partial", "rejected"):
                    outcome = {"mutation": "submit", "outcome": "uncertain", "outcomeUnknown": True,
                               "evidence": None, "condition": None, "clientOrderId": row["clientOrderId"],
                               "idempotencyKey": row["idempotencyKey"], "providerTicket": None,
                               "providerStatus": "uncertain", "filledVolume": 0, "averagePrice": None,
                               "symbol": row["symbol"], "volume": float(row["volume"]), "timeMs": int(time.time() * 1000)}
                    self.journal.finish(row["idempotencyKey"], "uncertain", outcome, self._receipt_binding(identity, outcome))
                    return 202, outcome
                accepted = response["status"] in ("accepted", "partial") and isinstance(response.get("ticket"), str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", response["ticket"]) is not None
                provider_status = response.get("providerStatus", "partial" if response["status"] == "partial" else "accepted")
                filled_volume = response.get("filledVolume", float(row["volume"]) if provider_status == "filled" else 0.0)
                average_price = response.get("averagePrice")
                fill_metadata_valid = (provider_status in ("accepted", "partial", "filled")
                    and isinstance(filled_volume, (int, float)) and not isinstance(filled_volume, bool)
                    and math.isfinite(filled_volume) and 0 <= filled_volume <= float(row["volume"])
                    and (provider_status != "partial" or 0 < filled_volume < float(row["volume"]))
                    and (average_price is None or (isinstance(average_price, (int, float))
                         and not isinstance(average_price, bool) and math.isfinite(average_price) and average_price > 0))
                    and (filled_volume == 0 or average_price is not None))
                if response["status"] in ("accepted", "partial") and (not accepted or not fill_metadata_valid):
                    outcome = {"mutation": "submit", "outcome": "uncertain", "outcomeUnknown": True,
                               "evidence": None, "condition": None, "clientOrderId": row["clientOrderId"],
                               "idempotencyKey": row["idempotencyKey"], "providerTicket": None,
                               "providerStatus": "uncertain", "filledVolume": 0, "averagePrice": None,
                               "symbol": row["symbol"], "volume": float(row["volume"]), "timeMs": int(time.time() * 1000)}
                    self.journal.finish(row["idempotencyKey"], "uncertain", outcome, self._receipt_binding(identity, outcome))
                    return 202, outcome
                outcome = {"mutation": "submit", "outcome": "accepted" if accepted else "rejected",
                           "outcomeUnknown": False, "evidence": "provider_response_verified", "condition": None,
                           "clientOrderId": row["clientOrderId"], "idempotencyKey": row["idempotencyKey"],
                           "providerTicket": response.get("ticket") if accepted else None,
                           "providerStatus": provider_status if accepted else "rejected",
                           "filledVolume": float(filled_volume) if accepted else 0,
                           "averagePrice": average_price if accepted else None, "symbol": row["symbol"],
                           "volume": float(row["volume"]), "timeMs": int(time.time() * 1000)}
                self.journal.finish(row["idempotencyKey"], "accepted" if accepted else "rejected", outcome, self._receipt_binding(identity, outcome))
                return 200, outcome
            if method == "PATCH" and path.startswith("/v1/positions/") and path.endswith("/protection"):
                row = self._strict_body(body, {"protocolId", "protocolVersion", "accountBinding", "idempotencyKey",
                                                "clientOrderId", "providerTicket", "symbol", "stopLoss", "takeProfit"})
                if row["protocolId"] != PROTOCOL_ID or not self._version_supported(row["protocolVersion"]) or not self._valid_key(row["idempotencyKey"]):
                    raise BridgeError(400, "request_malformed")
                if not self._valid_order_identity(row["clientOrderId"]):
                    raise BridgeError(400, "invalid_client_order_id")
                path_ticket = unquote(path.removeprefix("/v1/positions/").removesuffix("/protection"))
                if (not isinstance(row["providerTicket"], str) or row["providerTicket"] != path_ticket
                        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", row["providerTicket"])
                        or not isinstance(row["symbol"], str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,31}", row["symbol"])
                        or (row["stopLoss"] is None and row["takeProfit"] is None)):
                    raise BridgeError(400, "invalid_protection")
                for field in ("stopLoss", "takeProfit"):
                    value = row[field]
                    if value is not None and (not isinstance(value, (int, float)) or isinstance(value, bool)
                                               or not math.isfinite(value) or not 0 < value <= 1_000_000_000_000):
                        raise BridgeError(400, "invalid_protection")
                request_hash, capability = self._require_permit(row, "modify", permit, row["clientOrderId"], raw_body)
                self._account()
                status, old = self.journal.reserve(row["idempotencyKey"], request_hash, "modify", row["clientOrderId"], capability["jti"], capability["gate9IntentId"], capability["gate9RequestHash"], capability["authorizationId"])
                if status == "conflict": raise BridgeError(409, "idempotency_conflict")
                if status == "replay": return 200, old or {"outcome": "uncertain", "outcomeUnknown": True}
                try:
                    with self.lock:
                        result = self.terminal.modify_position(str(row["providerTicket"]), row["symbol"], row["stopLoss"], row["takeProfit"])
                except Exception:
                    result = None
                outcome, state = self._boolean_outcome(result, row, "modify")
                self.journal.finish(row["idempotencyKey"], state, outcome)
                return (202 if state == "uncertain" else 200), outcome
            if method == "DELETE" and path.startswith("/v1/positions/"):
                row = self._strict_body(body, {"protocolId", "protocolVersion", "accountBinding", "idempotencyKey", "clientOrderId", "providerTicket"})
                path_ticket = unquote(path.removeprefix("/v1/positions/"))
                if (row["protocolId"] != PROTOCOL_ID or not self._version_supported(row["protocolVersion"])
                        or not self._valid_order_identity(row["clientOrderId"])
                        or not isinstance(row["providerTicket"], str) or row["providerTicket"] != path_ticket
                        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", row["providerTicket"])):
                    raise BridgeError(400, "request_malformed")
                request_hash, capability = self._require_permit(row, "close", permit, row["clientOrderId"], raw_body)
                self._account()
                status, old = self.journal.reserve(row["idempotencyKey"], request_hash, "close", row["clientOrderId"], capability["jti"], capability["gate9IntentId"], capability["gate9RequestHash"], capability["authorizationId"])
                if status == "conflict": raise BridgeError(409, "idempotency_conflict")
                if status == "replay": return 200, old or {"outcome": "uncertain", "outcomeUnknown": True}
                try:
                    with self.lock: result = self.terminal.close_position(str(row["providerTicket"]))
                except Exception: result = None
                outcome, state = self._boolean_outcome(result, row, "close")
                self.journal.finish(row["idempotencyKey"], state, outcome)
                return (202 if state == "uncertain" else 200), outcome
            if method == "DELETE" and path.startswith("/v1/orders/"):
                row = self._strict_body(body, {"protocolId", "protocolVersion", "accountBinding", "idempotencyKey", "clientOrderId", "providerTicket"})
                path_ticket = unquote(path.removeprefix("/v1/orders/"))
                if (row["protocolId"] != PROTOCOL_ID or not self._version_supported(row["protocolVersion"])
                        or not self._valid_order_identity(row["clientOrderId"])
                        or not isinstance(row["providerTicket"], str) or row["providerTicket"] != path_ticket
                        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", row["providerTicket"])):
                    raise BridgeError(400, "request_malformed")
                request_hash, capability = self._require_permit(row, "cancel", permit, row["clientOrderId"], raw_body)
                self._account()
                status, old = self.journal.reserve(row["idempotencyKey"], request_hash, "cancel", row["clientOrderId"], capability["jti"], capability["gate9IntentId"], capability["gate9RequestHash"], capability["authorizationId"])
                if status == "conflict": raise BridgeError(409, "idempotency_conflict")
                if status == "replay": return 200, old or {"outcome": "uncertain", "outcomeUnknown": True}
                try:
                    with self.lock: result = self.terminal.cancel_order(str(row["providerTicket"]))
                except Exception: result = None
                outcome, state = self._boolean_outcome(result, row, "cancel")
                self.journal.finish(row["idempotencyKey"], state, outcome)
                return (202 if state == "uncertain" else 200), outcome
            raise BridgeError(404, "not_found")
        except BridgeError as exc:
            return exc.status, {"error": exc.code}
        except Exception:
            # Never serialize provider exception text, traceback, or payload fields.
            LOG.error("bridge_internal_error")
            return 500, {"error": "internal_error"}

    def _receipt_binding(self, identity: dict[str, str], receipt: dict[str, Any]) -> str:
        committed = dict(identity)
        committed["receiptHash"] = hashlib.sha256(canonical_receipt_json(receipt)).hexdigest()
        return receipt_identity_mac(self.config.permit_hmac_key, committed)

    @staticmethod
    def _boolean_outcome(result: bool | None, row: dict[str, Any], mutation: str) -> tuple[dict[str, Any], str]:
        state = "accepted" if result is True else "rejected" if result is False else "uncertain"
        outcome = {"mutation": mutation,
                   "outcome": state, "outcomeUnknown": state == "uncertain",
                   "evidence": "provider_response_verified" if state != "uncertain" else None, "condition": None,
                   "clientOrderId": row.get("clientOrderId"), "idempotencyKey": row["idempotencyKey"],
                   "providerTicket": row.get("providerTicket") if state == "accepted" else None}
        return outcome, state


def read_windows_credential(target: str) -> bytes:
    if os.name != "nt":
        raise RuntimeError("Windows Credential Manager is available only on Windows")
    import win32cred  # type: ignore[import-not-found]
    row = win32cred.CredRead(target, win32cred.CRED_TYPE_GENERIC)
    value = row.get("CredentialBlob")
    if not isinstance(value, bytes) or not value:
        raise RuntimeError("credential unavailable")
    return value


class MetaTrader5Terminal:
    """Windows-only adapter. Credentials are fetched from Windows Credential Manager at runtime."""
    def __init__(self, terminal_path: str, credential_target: str, login: int, server: str):
        if os.name != "nt":
            raise RuntimeError("MetaTrader5 terminal adapter is Windows-only")
        self.terminal_path, self.credential_target, self.login, self.server = terminal_path, credential_target, login, server
        self.mt5 = None

    def _load(self):
        if self.mt5 is None:
            import MetaTrader5 as mt5  # type: ignore[import-not-found]
            self.mt5 = mt5
        return self.mt5

    def _password(self) -> str:
        password = read_windows_credential(self.credential_target)
        try:
            value = password.decode("utf-8")
        except UnicodeDecodeError:
            raise RuntimeError("broker credential unavailable") from None
        if not value: raise RuntimeError("broker credential unavailable")
        return value

    def connect(self) -> None:
        mt5 = self._load()
        if not mt5.initialize(path=self.terminal_path, login=self.login, password=self._password(), server=self.server, timeout=15_000):
            raise RuntimeError("terminal initialize failed")
        account = self.account()
        if account["tradeMode"] != "demo":
            mt5.shutdown()
            raise RuntimeError("non-demo MT5 account refused")

    def shutdown(self) -> None:
        if self.mt5 is not None: self.mt5.shutdown()

    def account(self) -> dict[str, Any]:
        mt5 = self._load(); info = mt5.account_info()
        if info is None: raise RuntimeError("account unavailable")
        mode = "demo" if info.trade_mode == mt5.ACCOUNT_TRADE_MODE_DEMO else "live"
        return {"login": str(info.login), "broker": str(info.company), "server": str(info.server),
                "currency": str(info.currency), "balance": float(info.balance), "equity": float(info.equity),
                "marginFree": float(info.margin_free), "tradeMode": mode}

    def symbol(self, symbol: str) -> dict[str, Any] | None:
        mt5 = self._load(); info = mt5.symbol_info(symbol)
        if info is None: return None
        if not info.visible and not mt5.symbol_select(symbol, True): return None
        tick = mt5.symbol_info_tick(symbol)
        if tick is None: return None
        order_types = []
        mode = int(info.order_mode)
        for name, label in (("SYMBOL_ORDER_MARKET", "market"), ("SYMBOL_ORDER_LIMIT", "limit"), ("SYMBOL_ORDER_STOP", "stop")):
            if mode & int(getattr(mt5, name, 0)):
                order_types.append(label)
        trade_mode = "open" if int(info.trade_mode) == int(getattr(mt5, "SYMBOL_TRADE_MODE_FULL", 4)) else "disabled" if int(info.trade_mode) == 0 else "closed"
        return {"symbol": symbol, "bid": float(tick.bid), "ask": float(tick.ask), "timestampMs": int(tick.time_msc),
                "digits": int(info.digits), "tradeMode": trade_mode, "volumeMin": float(info.volume_min),
                "volumeMax": float(info.volume_max), "volumeStep": float(info.volume_step),
                "contractSize": float(info.trade_contract_size), "tickSize": float(info.trade_tick_size),
                "orderTypes": order_types}

    def orders(self) -> list[dict[str, Any]]:
        mt5 = self._load()
        rows = mt5.orders_get() or ()
        state_names = {getattr(mt5, "ORDER_STATE_PLACED", -1): "placed", getattr(mt5, "ORDER_STATE_PARTIAL", -2): "partial",
                       getattr(mt5, "ORDER_STATE_FILLED", -3): "filled", getattr(mt5, "ORDER_STATE_CANCELED", -4): "cancelled",
                       getattr(mt5, "ORDER_STATE_REJECTED", -5): "rejected", getattr(mt5, "ORDER_STATE_EXPIRED", -6): "expired"}
        return [{"ticket": str(x.ticket), "clientOrderId": str(x.comment) if re.fullmatch(r"ve-(?:[0-9a-f]{24}|[0-9a-f]{20}-r[1-9][0-9]{0,8})", str(x.comment)) else None,
                 "symbol": str(x.symbol), "status": state_names.get(int(x.state), "unknown"),
                 "volume": float(x.volume_initial), "filledVolume": max(0.0, float(x.volume_initial) - float(x.volume_current)),
                 "averagePrice": None, "timeMs": int(x.time_setup_msc)} for x in rows]

    def positions(self) -> list[dict[str, Any]]:
        rows = self._load().positions_get() or ()
        return [{"ticket": str(x.ticket), "symbol": str(x.symbol), "side": "buy" if x.type == self._load().POSITION_TYPE_BUY else "sell",
                 "volume": float(x.volume), "priceOpen": float(x.price_open), "stopLoss": float(x.sl), "takeProfit": float(x.tp),
                 "profit": float(x.profit), "clientOrderId": str(x.comment) if re.fullmatch(r"ve-(?:[0-9a-f]{24}|[0-9a-f]{20}-r[1-9][0-9]{0,8})", str(x.comment)) else None} for x in rows]

    def submit_market(self, order: dict[str, Any]) -> dict[str, Any] | None:
        mt5 = self._load(); tick = mt5.symbol_info_tick(order["symbol"])
        if tick is None: return None
        typ = mt5.ORDER_TYPE_BUY if order["side"] == "buy" else mt5.ORDER_TYPE_SELL
        price = tick.ask if order["side"] == "buy" else tick.bid
        request = {"action": mt5.TRADE_ACTION_DEAL, "symbol": order["symbol"], "volume": float(order["volume"]),
                   "type": typ, "price": price, "sl": float(order["stopLoss"]), "tp": float(order["takeProfit"]),
                   "deviation": 20, "magic": 730012, "comment": order["clientOrderId"],
                   "type_time": mt5.ORDER_TIME_GTC, "type_filling": mt5.ORDER_FILLING_IOC}
        result = mt5.order_send(request)
        if result is None: return None
        if result.retcode in (mt5.TRADE_RETCODE_DONE, mt5.TRADE_RETCODE_PLACED, mt5.TRADE_RETCODE_DONE_PARTIAL):
            partial = result.retcode == mt5.TRADE_RETCODE_DONE_PARTIAL
            placed = result.retcode == mt5.TRADE_RETCODE_PLACED
            ticket = result.order or result.deal
            return {"status": "partial" if partial else "accepted",
                    "providerStatus": "partial" if partial else "accepted" if placed else "filled",
                    "ticket": str(ticket), "filledVolume": 0.0 if placed else float(result.volume),
                    "averagePrice": None if placed else float(result.price)}
        if result.retcode in (mt5.TRADE_RETCODE_REJECT, mt5.TRADE_RETCODE_INVALID, mt5.TRADE_RETCODE_INVALID_VOLUME,
                              mt5.TRADE_RETCODE_INVALID_PRICE, mt5.TRADE_RETCODE_INVALID_STOPS, mt5.TRADE_RETCODE_MARKET_CLOSED):
            return {"status": "rejected"}
        return None

    def modify_position(self, ticket: str, symbol: str, stop_loss: float | None, take_profit: float | None) -> bool | None:
        mt5 = self._load(); result = mt5.order_send({"action": mt5.TRADE_ACTION_SLTP, "position": int(ticket), "symbol": symbol,
                                                     "sl": float(stop_loss or 0), "tp": float(take_profit or 0)})
        return self._retcode(result)

    def close_position(self, ticket: str) -> bool | None:
        mt5 = self._load(); rows = mt5.positions_get(ticket=int(ticket))
        if not rows: return False
        pos = rows[0]; buy = pos.type == mt5.POSITION_TYPE_BUY; tick = mt5.symbol_info_tick(pos.symbol)
        if tick is None: return None
        result = mt5.order_send({"action": mt5.TRADE_ACTION_DEAL, "position": pos.ticket, "symbol": pos.symbol,
                                 "volume": pos.volume, "type": mt5.ORDER_TYPE_SELL if buy else mt5.ORDER_TYPE_BUY,
                                 "price": tick.bid if buy else tick.ask, "deviation": 20, "magic": 730012,
                                 "comment": "ve-close", "type_time": mt5.ORDER_TIME_GTC, "type_filling": mt5.ORDER_FILLING_IOC})
        return self._retcode(result)

    def cancel_order(self, ticket: str) -> bool | None:
        mt5 = self._load(); result = mt5.order_send({"action": mt5.TRADE_ACTION_REMOVE, "order": int(ticket)})
        return self._retcode(result)

    def _retcode(self, result: Any) -> bool | None:
        if result is None: return None
        if result.retcode in (self._load().TRADE_RETCODE_DONE, self._load().TRADE_RETCODE_PLACED): return True
        if result.retcode in (self._load().TRADE_RETCODE_REJECT, self._load().TRADE_RETCODE_INVALID,
                              self._load().TRADE_RETCODE_INVALID_STOPS, self._load().TRADE_RETCODE_POSITION_CLOSED): return False
        return None


class BridgeHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 32

    def __init__(self, *args, **kwargs):
        self._thread_slots = threading.BoundedSemaphore(32)
        super().__init__(*args, **kwargs)

    def get_request(self):
        request, client_address = super().get_request()
        request.settimeout(15)
        return request, client_address

    def process_request(self, request, client_address):
        if not self._thread_slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._thread_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._thread_slots.release()


def create_handler(service: BridgeService):
    class Handler(BaseHTTPRequestHandler):
        server_version = "VeltrixEyeMT5Bridge/1"
        sys_version = ""

        def log_message(self, _format: str, *args: Any) -> None:
            # BaseHTTPRequestHandler's raw request line is deliberately discarded.
            return None

        def _respond(self, method: str) -> None:
            parsed_path = urlsplit(self.path)
            path = parsed_path.path
            if method == "GET" and path.startswith("/v1/mutations/") and parsed_path.query:
                self._write(400, {"error": "mutation_lookup_query_not_allowed"})
                return
            body = None
            raw_body = None
            if method != "GET":
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if length < 1 or length > 32_768: raise ValueError()
                    if not self.headers.get("Content-Type", "").lower().startswith("application/json"):
                        raise ValueError()
                    raw_body = self.rfile.read(length)
                    if len(raw_body) != length: raise ValueError()
                    body = parse_json(raw_body)
                except (ValueError, json.JSONDecodeError):
                    status, result = 400, {"error": "request_malformed"}
                    self._write(status, result); return
            status, result = service.handle(method, path, body, self.headers.get("X-VeltrixEye-Execution-Permit"), raw_body)
            self._write(status, result)

        def _write(self, status: int, result: dict[str, Any]) -> None:
            LOG.info("http_access", extra={"method": self.command, "path": route_template(urlsplit(self.path).path), "status": status})
            encoded = canonical_json(result)
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers(); self.wfile.write(encoded)

        def do_GET(self): self._respond("GET")
        def do_POST(self): self._respond("POST")
        def do_PATCH(self): self._respond("PATCH")
        def do_DELETE(self): self._respond("DELETE")
        def do_HEAD(self): self._write(405, {"error": "method_not_allowed"})

    return Handler


def create_tls_server(service: BridgeService, host: str, port: int, cert_file: str,
                      key_file: str, client_ca_file: str) -> BridgeHTTPServer:
    server = BridgeHTTPServer((host, port), create_handler(service))
    try:
        context = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(certfile=cert_file, keyfile=key_file)
        context.load_verify_locations(cafile=client_ca_file)
        context.verify_mode = ssl.CERT_REQUIRED
        server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        return server
    except Exception:
        server.server_close()
        raise


def env_config() -> tuple[BridgeConfig, str, str, str, str, str, int]:
    required = ("BRIDGE_ACCOUNT_REF", "BRIDGE_BROKER", "BRIDGE_SERVER", "BRIDGE_DATABASE_PATH", "BRIDGE_TLS_CERT",
                "BRIDGE_TLS_KEY", "BRIDGE_CLIENT_CA", "MT5_TERMINAL_PATH", "MT5_CREDENTIAL_TARGET", "MT5_LOGIN")
    missing = [key for key in required if not os.environ.get(key)]
    if missing: raise RuntimeError("required configuration missing: " + ",".join(missing))
    enabled = os.environ.get("BRIDGE_MUTATIONS_ENABLED", "false").lower() == "true"
    permit_key = b""
    if enabled:
        target = os.environ.get("BRIDGE_PERMIT_CREDENTIAL_TARGET", "")
        if not target: raise RuntimeError("mutations require a Windows Credential Manager permit target")
        permit_key = read_windows_credential(target)
        if len(permit_key) < 32: raise RuntimeError("mutations require a >=32-byte permit key")
    if "exness" not in os.environ["BRIDGE_BROKER"].lower():
        raise RuntimeError("only an Exness broker binding is supported")
    config = BridgeConfig(os.environ["BRIDGE_ACCOUNT_REF"], os.environ["BRIDGE_BROKER"], os.environ["BRIDGE_SERVER"],
                          os.environ["BRIDGE_DATABASE_PATH"], enabled, permit_key)
    return (config, os.environ["MT5_TERMINAL_PATH"], os.environ["MT5_CREDENTIAL_TARGET"], os.environ["MT5_LOGIN"],
            os.environ["BRIDGE_TLS_CERT"], os.environ["BRIDGE_TLS_KEY"], int(os.environ.get("BRIDGE_PORT", "9443")))


def main() -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(os.environ.get("BRIDGE_LOG_LEVEL", "INFO").upper())
    config, terminal_path, credential_target, login, cert, key, port = env_config()
    client_ca = os.environ["BRIDGE_CLIENT_CA"]
    terminal = MetaTrader5Terminal(terminal_path, credential_target, int(login), config.server)
    service = BridgeService(config, terminal)
    server = create_tls_server(service, os.environ.get("BRIDGE_HOST", "0.0.0.0"), port, cert, key, client_ca)
    LOG.info("bridge_start", extra={"host": os.environ.get("BRIDGE_HOST", "0.0.0.0"), "port": port,
                                   "environment": "demo", "mutationsEnabled": config.mutation_enabled})
    service.start_heartbeat()
    try: server.serve_forever(poll_interval=0.5)
    finally:
        service.stop_heartbeat(); server.shutdown(); terminal.shutdown()


if __name__ == "__main__":
    main()
