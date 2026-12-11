"""Encrypted snapshot/restore tests; use an isolated AES key and mock terminal only."""
from contextlib import closing
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path

from bridge import MutationJournal, mutation_enablement_allowed
from journal_backup import create_encrypted_backup, restore_encrypted_backup
from service_runtime import BridgeInstanceLock

KEY = b"x" * 32


class MutationJournalBackupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.database = self.directory / "bridge.sqlite3"
        self.backup = self.directory / "bridge.sqlite3.aesgcm"
        self.restored = self.directory / "restored.sqlite3"
        self._seed_journal()

    def _seed_journal(self):
        db = sqlite3.connect(self.database)
        db.executescript("""
          CREATE TABLE mutations (
            idempotency_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, operation TEXT NOT NULL,
            client_order_id TEXT, state TEXT NOT NULL CHECK(state IN ('reserved','accepted','rejected','uncertain')),
            response_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, capability_jti TEXT,
            gate9_intent_id TEXT, gate9_request_hash TEXT, authorization_id TEXT, symbol TEXT, volume REAL,
            account_ref TEXT, broker_identity TEXT, server_identity TEXT, identity_binding TEXT,
            provider_ticket TEXT
          );
          CREATE UNIQUE INDEX mutations_capability_jti_uniq ON mutations(capability_jti) WHERE capability_jti IS NOT NULL;
          CREATE UNIQUE INDEX mutations_submit_client_order_uniq ON mutations(client_order_id) WHERE operation='submit' AND client_order_id IS NOT NULL;
        """)
        rows = [
            ("k-reserved", "reserved", None),
            ("k-accepted", "accepted", '{"outcome":"accepted"}'),
            ("k-rejected", "rejected", '{"outcome":"rejected"}'),
            ("k-uncertain", "uncertain", '{"outcome":"uncertain","outcomeUnknown":true}'),
        ]
        for i, (key, state, response) in enumerate(rows):
            db.execute("""INSERT INTO mutations(idempotency_key,request_hash,operation,client_order_id,state,response_json,
              created_at,updated_at,capability_jti,gate9_intent_id,gate9_request_hash,authorization_id,symbol,volume,
              account_ref,broker_identity,server_identity,identity_binding)
              VALUES(?,?, 'submit', ?, ?, ?, '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z', ?, ?, ?, ?, 'EURUSD',1.0,
                     'demo-1','Fixture Broker','Fixture Server',?)""",
              (key, f"hash-{i}", f"ve-{i}", state, response, f"jti-{i}", f"intent-{i}", "a" * 64,
               f"auth-{i}", "b" * 64))
        db.commit()
        db.close()

    def test_encrypted_backup_restore_preserves_all_states_and_blocks_mutations(self):
        create_encrypted_backup(str(self.database), str(self.backup), key=KEY)
        encrypted = self.backup.read_bytes()
        self.assertNotIn(b"k-reserved", encrypted)
        self.assertNotIn(b"EURUSD", encrypted)
        marker = restore_encrypted_backup(str(self.restored), str(self.backup), key=KEY)
        self.assertTrue(Path(marker).exists())
        self.assertFalse(mutation_enablement_allowed(str(self.restored), True))
        with closing(sqlite3.connect(self.restored)) as db:
            states = dict(db.execute("SELECT idempotency_key,state FROM mutations"))
        self.assertEqual(states, {"k-reserved": "reserved", "k-accepted": "accepted",
                                  "k-rejected": "rejected", "k-uncertain": "uncertain"})
        # A reserved row remains unresolved after recovery; nothing is rewritten
        # into a new submit. The service's normal duplicate path stays fail-closed.
        journal = MutationJournal(str(self.restored))
        receipt = journal.lookup_submit("ve-0", KEY)
        self.assertIsNotNone(receipt)
        self.assertEqual(receipt["receipt"]["outcome"], "uncertain")
        self.assertEqual(receipt["receipt"]["outcomeUnknown"], True)
        with closing(sqlite3.connect(self.restored)) as db:
            state = db.execute("SELECT state FROM mutations WHERE idempotency_key='k-reserved'").fetchone()[0]
        self.assertEqual(state, "uncertain")
        disposition, prior = journal.reserve("k-reserved", "hash-0", "submit", "ve-0", "jti-0",
                                             "intent-0", "a" * 64, "auth-0", "EURUSD", 1.0,
                                             "demo-1", "Fixture Broker", "Fixture Server", "ignored")
        self.assertEqual(disposition, "replay")
        self.assertEqual(prior["outcome"], "uncertain")
        with closing(sqlite3.connect(self.restored)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM mutations").fetchone()[0], 4)

    def test_tampered_backup_does_not_replace_existing_journal(self):
        create_encrypted_backup(str(self.database), str(self.backup), key=KEY)
        self.backup.write_bytes(self.backup.read_bytes()[:-1] + bytes([self.backup.read_bytes()[-1] ^ 1]))
        self.restored.write_bytes(b"keep-existing-file")
        with self.assertRaises(RuntimeError):
            restore_encrypted_backup(str(self.restored), str(self.backup), key=KEY)
        self.assertEqual(self.restored.read_bytes(), b"keep-existing-file")

    def test_restore_refuses_when_service_instance_lock_is_held(self):
        create_encrypted_backup(str(self.database), str(self.backup), key=KEY)
        lock = BridgeInstanceLock(str(self.restored))
        lock.acquire()
        try:
            with self.assertRaisesRegex(RuntimeError, "another bridge instance"):
                restore_encrypted_backup(str(self.restored), str(self.backup), key=KEY)
        finally:
            lock.release()


if __name__ == "__main__":
    unittest.main()
