"""Platform-neutral lifecycle primitives used by the Windows SCM host and tests."""
from __future__ import annotations

import hashlib
import os
import threading
from typing import Any


class BridgeInstanceLock:
    """Exclusive process locks for one journal and one configured MT5 terminal."""

    def __init__(self, journal_path: str, terminal_identity: str | None = None,
                 lock_directory: str | None = None):
        journal_lock = os.path.normcase(os.path.realpath(os.path.abspath(journal_path))) + ".service.lock"
        self.paths = [journal_lock]
        if terminal_identity:
            if lock_directory is None:
                if os.name == "nt":
                    lock_directory = os.path.join(os.environ.get("PROGRAMDATA", r"C:\ProgramData"),
                                                  "VeltrixEye", "locks")
                else:
                    lock_directory = os.path.dirname(journal_lock)
            digest = hashlib.sha256(terminal_identity.strip().casefold().encode("utf-8")).hexdigest()
            self.paths.append(os.path.join(lock_directory, "terminal-" + digest + ".lock"))
        self.paths = sorted(set(os.path.normcase(os.path.realpath(os.path.abspath(path))) for path in self.paths))
        self._files = []

    @staticmethod
    def _lock(handle) -> None:
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

    def acquire(self) -> None:
        if self._files:
            raise RuntimeError("bridge instance lock already acquired")
        try:
            for path in self.paths:
                os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
                handle = open(path, "a+b")
                try:
                    self._lock(handle)
                except OSError:
                    handle.close()
                    raise RuntimeError("another bridge instance owns the journal or terminal") from None
                self._files.append(handle)
        except Exception:
            self.release()
            raise

    def release(self) -> None:
        while self._files:
            handle = self._files.pop()
            try:
                handle.seek(0)
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            finally:
                handle.close()

    def __enter__(self) -> "BridgeInstanceLock":
        self.acquire()
        return self

    def __exit__(self, *_: object) -> None:
        self.release()


def serve_until_stopped(server: Any, service: Any, terminal: Any, stop_event: Any,
                        poll_seconds: float = 0.25, drain_timeout_seconds: float = 30.0,
                        credential_provisioner: Any | None = None) -> None:
    """Stop accepting work, then drain within a bound or fail-stop the process."""
    server_thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.5},
                                     name="mt5-bridge-http", daemon=False)
    heartbeat_started = False
    server_started = False
    provisioner_started = False
    failure: BaseException | None = None
    safe_to_shutdown_terminal = True
    try:
        if credential_provisioner is not None:
            credential_provisioner.start()
            provisioner_started = True
        service.start_heartbeat()
        heartbeat_started = True
        server_thread.start()
        server_started = True
        while not stop_event.wait(poll_seconds):
            if not server_thread.is_alive():
                break
        if server_thread.is_alive() and not stop_event.is_set():
            failure = RuntimeError("bridge HTTP listener stopped unexpectedly")
    except BaseException as exc:
        failure = exc
    finally:
        if provisioner_started:
            try:
                credential_provisioner.stop(timeout_seconds=5.0)
            except BaseException:
                failure = failure or RuntimeError("credential provisioner did not stop cleanly")
        try:
            # shutdown() must be called from a thread other than serve_forever().
            if server_started and server_thread.is_alive():
                server.shutdown()
        except BaseException:
            failure = failure or RuntimeError("bridge listener shutdown failed")
        if server_started:
            server_thread.join(timeout=5.0)
            if server_thread.is_alive():
                failure = failure or RuntimeError("bridge listener did not stop within the deadline")
                safe_to_shutdown_terminal = False
        try:
            # BridgeHTTPServer does not block in server_close; the explicit
            # drain is bounded and keeps the terminal alive for accepted work.
            server.server_close()
        except BaseException:
            failure = failure or RuntimeError("bridge listener close failed")
            safe_to_shutdown_terminal = False
        drained = True
        if server_started and hasattr(server, "wait_for_requests"):
            try:
                drained = bool(server.wait_for_requests(drain_timeout_seconds))
            except BaseException:
                drained = False
        if not drained:
            failure = failure or RuntimeError("in-flight HTTP work exceeded the shutdown deadline")
            safe_to_shutdown_terminal = False
        if heartbeat_started:
            try:
                service.stop_heartbeat(timeout_seconds=drain_timeout_seconds)
            except BaseException:
                failure = failure or RuntimeError("terminal heartbeat exceeded the shutdown deadline")
                safe_to_shutdown_terminal = False
        if safe_to_shutdown_terminal:
            try:
                terminal.shutdown()
            except BaseException:
                failure = failure or RuntimeError("terminal shutdown failed")
    if failure is not None:
        # Windows SCM host converts this into process failure so configured SCM
        # recovery can terminate any blocked daemon request threads. Mutation
        # reservations were committed before provider calls and are never retried.
        raise RuntimeError("bridge runtime stopped unexpectedly") from None
