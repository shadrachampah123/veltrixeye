"""AES-GCM encrypted SQLite journal backups for controlled disaster recovery.

The 256-bit backup key is retrieved from Windows Credential Manager. An
out-of-band encrypted escrow copy is required to recover onto a replacement
host. A restored journal is always marked for Gate 9 reconciliation and
mutations stay disabled until an operator completes the documented checks.
"""
from __future__ import annotations

import argparse
from contextlib import closing
import hashlib
import os
import sqlite3
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from service_runtime import BridgeInstanceLock

MAGIC = b"VELTRIXEYE-MT5-JOURNAL-AESGCM-V1\0"
RESTORE_MARKER_SUFFIX = ".restore-reconciliation-required"


def _credential_key(target: str | None) -> bytes:
    if os.name != "nt":
        raise RuntimeError("journal backup key access requires Windows Credential Manager")
    if not target:
        raise RuntimeError("a backup-key Credential Manager target is required")
    from bridge import read_windows_credential
    key = read_windows_credential(target)
    if len(key) != 32:
        raise RuntimeError("journal backup key must be exactly 32 bytes")
    return key


def _encrypt(data: bytes, key: bytes) -> bytes:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    if len(key) != 32:
        raise RuntimeError("journal backup key must be exactly 32 bytes")
    nonce = os.urandom(12)
    return MAGIC + nonce + AESGCM(key).encrypt(nonce, data, MAGIC)


def _decrypt(data: bytes, key: bytes) -> bytes:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    if len(key) != 32 or not data.startswith(MAGIC) or len(data) <= len(MAGIC) + 12 + 16:
        raise RuntimeError("encrypted backup format is invalid")
    nonce = data[len(MAGIC):len(MAGIC) + 12]
    try:
        return AESGCM(key).decrypt(nonce, data[len(MAGIC) + 12:], MAGIC)
    except Exception:
        raise RuntimeError("encrypted backup authentication failed") from None


def _atomic_write(destination: Path, data: bytes) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=destination.name + ".", suffix=".tmp", dir=str(destination.parent))
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(name, destination)
    finally:
        try:
            os.unlink(name)
        except FileNotFoundError:
            pass


def create_encrypted_backup(database_path: str, destination: str, key: bytes | None = None,
                            credential_target: str | None = None,
                            encrypt: Callable[[bytes, bytes], bytes] = _encrypt) -> None:
    source = Path(database_path).resolve()
    if not source.is_file():
        raise RuntimeError("mutation journal does not exist")
    target = Path(destination)
    target.parent.mkdir(parents=True, exist_ok=True)
    # Never create an unencrypted snapshot beside an off-host backup artifact;
    # stage it only inside the ACL-restricted journal directory.
    fd, snapshot_name = tempfile.mkstemp(prefix="mt5-journal-snapshot-", suffix=".sqlite", dir=str(source.parent))
    os.close(fd)
    try:
        with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True, timeout=15)) as origin:
            with closing(sqlite3.connect(snapshot_name)) as snapshot:
                origin.backup(snapshot)
                check = snapshot.execute("PRAGMA integrity_check").fetchone()
                if not check or check[0] != "ok":
                    raise RuntimeError("mutation journal snapshot failed integrity validation")
        raw = Path(snapshot_name).read_bytes()
        payload = MAGIC + hashlib.sha256(raw).digest() + raw
        encryption_key = key if key is not None else _credential_key(credential_target)
        protected = encrypt(payload, encryption_key)
        if not protected or not protected.startswith(MAGIC):
            raise RuntimeError("journal backup encryption failed")
        _atomic_write(target, protected)
    finally:
        try:
            os.unlink(snapshot_name)
        except FileNotFoundError:
            pass


def _validate_database(path: str) -> None:
    with closing(sqlite3.connect(path)) as db:
        result = db.execute("PRAGMA integrity_check").fetchone()
        if not result or result[0] != "ok":
            raise RuntimeError("restored journal failed SQLite integrity validation")
        columns = {row[1] for row in db.execute("PRAGMA table_info(mutations)")}
        required = {"idempotency_key", "request_hash", "operation", "client_order_id", "state", "response_json",
                    "capability_jti", "gate9_intent_id", "gate9_request_hash", "authorization_id", "provider_ticket"}
        if not required.issubset(columns):
            raise RuntimeError("restored file is not a supported MT5 mutation journal")
        indexes = {row[1]: row for row in db.execute("PRAGMA index_list(mutations)")}
        if ("mutations_capability_jti_uniq" not in indexes or not indexes["mutations_capability_jti_uniq"][2]
                or "mutations_submit_client_order_uniq" not in indexes or not indexes["mutations_submit_client_order_uniq"][2]):
            raise RuntimeError("restored journal is missing at-most-once uniqueness indexes")
        invalid = db.execute("SELECT 1 FROM mutations WHERE state NOT IN ('reserved','accepted','rejected','uncertain') LIMIT 1").fetchone()
        if invalid:
            raise RuntimeError("restored journal contains an unsupported mutation state")


def restore_encrypted_backup(database_path: str, backup_path: str, key: bytes | None = None,
                             credential_target: str | None = None,
                             decrypt: Callable[[bytes, bytes], bytes] = _decrypt) -> str:
    destination = Path(database_path).resolve()
    backup = Path(backup_path)
    encrypted = backup.read_bytes()
    decryption_key = key if key is not None else _credential_key(credential_target)
    plaintext = decrypt(encrypted, decryption_key)
    if len(plaintext) < len(MAGIC) + 32 or not plaintext.startswith(MAGIC):
        raise RuntimeError("encrypted backup format is invalid")
    expected, raw = plaintext[len(MAGIC):len(MAGIC) + 32], plaintext[len(MAGIC) + 32:]
    if not raw or not hashlib.sha256(raw).digest() == expected:
        raise RuntimeError("encrypted backup checksum is invalid")

    destination.parent.mkdir(parents=True, exist_ok=True)
    with BridgeInstanceLock(str(destination)):
        # Never discard possible uncheckpointed writes from a prior crash.
        for suffix in ("-wal", "-shm"):
            if Path(str(destination) + suffix).exists():
                raise RuntimeError("journal sidecar exists; recover/checkpoint it before restore")
        fd, temp_name = tempfile.mkstemp(prefix=destination.name + ".restore-", suffix=".sqlite", dir=str(destination.parent))
        try:
            with os.fdopen(fd, "wb") as output:
                output.write(raw)
                output.flush()
                os.fsync(output.fileno())
            _validate_database(temp_name)
            marker = Path(str(destination) + RESTORE_MARKER_SUFFIX)
            restored_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
            # Create the fail-closed marker first. A crash at any point in the
            # following atomic replace leaves broker mutations disabled.
            _atomic_write(marker, ("restored_at=" + restored_at + "\nreconciliation_required=true\n").encode("ascii"))
            os.replace(temp_name, destination)
        finally:
            try:
                os.unlink(temp_name)
            except FileNotFoundError:
                pass
    return str(Path(str(destination) + RESTORE_MARKER_SUFFIX))


def main() -> None:
    parser = argparse.ArgumentParser(description="AES-256-GCM encrypted MT5 mutation journal backup/restore")
    parser.add_argument("action", choices=("backup", "restore"))
    parser.add_argument("database")
    parser.add_argument("artifact")
    parser.add_argument("--credential-target", required=True,
                        help="Windows Credential Manager target containing the 32-byte AES-256 key")
    args = parser.parse_args()
    if args.action == "backup":
        create_encrypted_backup(args.database, args.artifact, credential_target=args.credential_target)
    else:
        marker = restore_encrypted_backup(args.database, args.artifact, credential_target=args.credential_target)
        print("restore completed; bridge mutations remain disabled until operator reconciliation; marker=" + marker)


if __name__ == "__main__":
    main()
