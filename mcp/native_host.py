#!/usr/bin/env python3
"""
native_host.py — Chrome Native Messaging Host & Live Loopback MCP/REST/SSE Bridge
for Native Dark Selector (Chrome MV3 Extension).

Pure Python 3.11+ stdlib (zero pip packages).
Launched automatically by Chrome/Chromium/Brave/Edge when the extension connects
to host 'com.native_dark_selector.host'.

Responsibilities:
  1. Speaks Chrome's 4-byte little-endian length-prefixed Native Messaging protocol
     on binary stdin/stdout (strictly zero logs on stdout).
  2. Starts the loopback Streamable HTTP MCP + REST API v1 + OpenAPI 3.1 + SSE server
     on http://127.0.0.1:18435 (override via NDS_MCP_PORT or config.json).
  3. Reconciles offline MCP edits stored in ~/.config/native-dark-selector/state.json
     with Chrome's live chrome.storage.sync whenever Chrome connects.
  4. Forwards live MCP/REST write tools directly into background.js so open tabs update
     instantly with zero reload, and streams user/Chrome Sync changes over SSE.
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import hmac
import importlib.util
import io
import json
import logging
import os
import queue
import socket
import struct
import sys
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any, BinaryIO, Callable, Dict, List, Optional, Tuple

# Same floor as native_dark_mcp.MIN_PYTHON, checked here so the message names this script.
if sys.version_info < (3, 11):
    sys.exit("native_host.py needs Python 3.11 or newer; this is %d.%d." % tuple(sys.version_info[:2]))

_SCRIPT_DIR = Path(__file__).resolve().parent

# The installers copy native_host.py and native_dark_mcp.py into a versioned per-user directory
# and record their SHA-256 digests here. A git checkout has no such file and is not checked.
INSTALL_SUMS_FILE = "SHA256SUMS"
INSTALL_REQUIRED_FILES = ("native_host.py", "native_dark_mcp.py")


def verify_install_integrity(directory: Path) -> Optional[str]:
    """None when directory has no SHA256SUMS or every listed file matches; else the problem.

    This catches an edited, half-copied or mixed-version install before any of its code runs.
    It is not a signature: whoever can rewrite the files can rewrite SHA256SUMS too.
    """
    sums_path = directory / INSTALL_SUMS_FILE
    if not sums_path.is_file():
        return None
    expected: Dict[str, str] = {}
    try:
        lines = sums_path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError) as exc:
        return f"cannot read {sums_path}: {exc}"
    for line in lines:
        if not line.strip():
            continue
        digest, sep, name = line.strip().partition("  ")
        name = name.lstrip("*")
        if not sep or len(digest) != 64 or not name or "/" in name or "\\" in name or name.startswith("."):
            return f"malformed line in {sums_path}: {line!r}"
        expected[name] = digest.lower()
    missing = [n for n in INSTALL_REQUIRED_FILES if n not in expected]
    if missing:
        return f"{sums_path} does not list {', '.join(missing)}"
    for name, digest in sorted(expected.items()):
        try:
            actual = hashlib.sha256((directory / name).read_bytes()).hexdigest()
        except OSError as exc:
            return f"cannot read {directory / name}: {exc}"
        if not hmac.compare_digest(actual, digest):
            return f"{directory / name} does not match {INSTALL_SUMS_FILE} (modified after install)"
    return None


def _load_sibling_module(name: str) -> Any:
    """Import <script dir>/<name>.py by absolute path.

    The installed launcher runs python -I, which keeps the script directory (and PYTHONPATH and
    user site-packages) off sys.path. Loading the sibling by path instead of putting that
    directory back on sys.path means a stray file there cannot shadow a stdlib module. The
    source is compiled directly, so no __pycache__ file is written or preferred over the
    source that verify_install_integrity() checked.
    """
    if name in sys.modules:
        return sys.modules[name]
    path = _SCRIPT_DIR / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None:
        raise ImportError(f"cannot load {name} from {_SCRIPT_DIR}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module  # dataclasses and the from-import below look it up here
    try:
        exec(compile(path.read_bytes(), str(path), "exec"), module.__dict__)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    return module


_INTEGRITY_ERROR = verify_install_integrity(_SCRIPT_DIR)
if _INTEGRITY_ERROR:
    sys.exit(f"native_host.py: refusing to start: {_INTEGRITY_ERROR}. Re-run the installer.")
_load_sibling_module("native_dark_mcp")

from native_dark_mcp import (  # noqa: E402
    DEFAULT_HOST,
    EXTENSION_ID_RE,
    LOG,
    SERVER_VERSION,
    NdsEngine,
    NdsHttpServer,
    StateFileError,
    _ACTIVE_TAB_UNSET,
    atomic_write_json,
    clean_profile_id,
    configure_logging,
    default_port,
    default_state_dir,
    http_base_url,
    profile_state_dir,
    read_active_profile,
    remote_bind_error,
    sanitize_extension_config,
    utc_now_iso,
)

# Chrome caps host -> extension messages at 1 MiB. The same cap is applied to inbound
# frames (Chrome allows far larger ones): a bigger frame is read, discarded and skipped.
MAX_NATIVE_MSG_BYTES = 1024 * 1024
_DISCARD_CHUNK_BYTES = 64 * 1024

# Version of the extension <-> host frames documented in mcp/PROTOCOL.md. Sent in hello and
# hello_ack; bump it (here and NATIVE_PROTOCOL_VERSION in background.js) on any change that an
# older peer would misread. A hello without the field comes from a build that predates the
# field and speaks protocol 1.
NATIVE_PROTOCOL_VERSION = 1


def hello_protocol(msg: Dict[str, Any]) -> Optional[int]:
    """The protocol a hello announces; None when the field is malformed."""
    value = msg.get("protocol", 1)
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value

# serve_forever() poll interval for the HTTP bridge thread (socketserver's default is 0.5 s).
HTTP_POLL_INTERVAL = 5.0

_ORIGIN_PREFIX = "chrome-extension://"


def find_caller_origin(extra_args: List[str]) -> Optional[str]:
    """The caller origin Chrome passes as a positional argument (chrome-extension://<id>/), if any."""
    for arg in extra_args:
        if arg.lower().startswith(_ORIGIN_PREFIX):
            return arg
    return None


def check_caller_origin(origin: Optional[str], expected_ids: List[str], *, enforce: bool) -> Tuple[str, str]:
    """Decide whether the extension that launched the host may use it.

    Returns (verdict, message) with verdict "ok", "warn" (allowed, but logged) or "refuse".

    Chrome already refuses origins missing from the manifest's allowed_origins; this is defence
    in depth against a manifest edited to allow more. With `enforce` (the installer's launcher
    passes --extension-id) a mismatch is refused. Without it (a launcher from an older release)
    a mismatch is only logged, so custom-ID installs keep working until the installer is re-run.
    No origin at all means a manual start from a terminal, which is allowed.
    """
    if origin is None:
        return "ok", "no caller origin argument (started by hand, not by the browser)"
    rest = origin[len(_ORIGIN_PREFIX):] if origin.lower().startswith(_ORIGIN_PREFIX) else ""
    caller_id = rest[:-1] if rest.endswith("/") else rest
    if EXTENSION_ID_RE.match(caller_id) and caller_id in expected_ids:
        return "ok", f"caller {caller_id} is an allowed extension"
    shown = caller_id if EXTENSION_ID_RE.match(caller_id) else "a malformed origin"
    msg = f"caller {shown} is not the configured extension ({', '.join(expected_ids)})"
    if enforce:
        return "refuse", msg
    return "warn", msg + "; allowed because the launcher predates origin checks. Re-run the installer to enforce it."


def _configure_binary_stdio() -> None:
    if os.name == "nt":
        try:
            import msvcrt

            msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
            msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
        except Exception:
            pass


def read_exact(stream: BinaryIO, n: int) -> bytes:
    chunks = []
    remaining = n
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _log_stderr(message: str) -> None:
    # stdout carries the framed protocol; diagnostics may only go to stderr.
    try:
        sys.stderr.write(f"[native-dark-selector] {message}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _discard_exact(stream: BinaryIO, n: int) -> bool:
    """Consume n bytes without keeping them. False when the stream ends first."""
    remaining = n
    while remaining > 0:
        chunk = stream.read(min(remaining, _DISCARD_CHUNK_BYTES))
        if not chunk:
            return False
        remaining -= len(chunk)
    return True


def read_native_frame(stream: BinaryIO) -> Tuple[str, Optional[Dict[str, Any]]]:
    """Read one length-prefixed frame.

    Returns ("ok", message), ("skip", None) for a frame that was fully consumed but is
    unusable (empty, oversized, not UTF-8 JSON, not an object), or ("eof", None) when the
    stream ended. A bad frame never desynchronizes the stream or ends the host.
    """
    raw_len = read_exact(stream, 4)
    if len(raw_len) < 4:
        return "eof", None
    (msg_len,) = struct.unpack("<I", raw_len)
    if msg_len == 0:
        return "skip", None
    if msg_len > MAX_NATIVE_MSG_BYTES:
        if not _discard_exact(stream, msg_len):
            return "eof", None
        _log_stderr(f"Skipped oversized native message ({msg_len} bytes > {MAX_NATIVE_MSG_BYTES}).")
        return "skip", None
    raw_body = read_exact(stream, msg_len)
    if len(raw_body) < msg_len:
        return "eof", None
    try:
        parsed = json.loads(raw_body.decode("utf-8"))
    except (ValueError, RecursionError):  # includes JSONDecodeError and UnicodeDecodeError
        _log_stderr(f"Skipped malformed native message ({msg_len} bytes).")
        return "skip", None
    if not isinstance(parsed, dict):
        return "skip", None
    return "ok", parsed


def read_native_message(stream: BinaryIO) -> Optional[Dict[str, Any]]:
    """Return the next usable message, skipping bad frames; None only at end of stream."""
    while True:
        status, msg = read_native_frame(stream)
        if status == "eof":
            return None
        if status == "ok":
            return msg


def write_native_message(stream: BinaryIO, write_lock: threading.Lock, obj: Dict[str, Any]) -> bool:
    data = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    if len(data) > MAX_NATIVE_MSG_BYTES:
        return False
    frame = struct.pack("<I", len(data)) + data
    with write_lock:
        try:
            stream.write(frame)
            stream.flush()
            return True
        except (BrokenPipeError, OSError):
            return False


class NativeHostBridge:
    """Bidirectional Chrome Native Messaging <-> NdsEngine bridge."""

    def __init__(
        self,
        engine: NdsEngine,
        in_stream: BinaryIO,
        out_stream: BinaryIO,
        *,
        server_url: Optional[str],
    ) -> None:
        self.engine = engine
        self.in_stream = in_stream
        self.out_stream = out_stream
        self.server_url = server_url
        self._write_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self._pending: Dict[str, Tuple[threading.Event, Dict[str, Any]]] = {}
        # Requests that timed out (most recent last). A late command_result for one of them still
        # carries Chrome's config, which is applied like a state_sync instead of being dropped.
        self._timed_out: "collections.deque[str]" = collections.deque(maxlen=32)
        self._connected = False
        # Serializes hello_ack with report_http_state so a late bind is never lost.
        self._http_state_lock = threading.Lock()
        self._hello_acked = False
        self._profile_id: Optional[str] = None
        # Set when the extension's hello announced a protocol this host does not speak: the
        # session then carries no commands or syncs, and agents get offline mode.
        self._protocol_mismatch: Optional[str] = None
        # hello and state_sync write state.json under the engine's mutation lock, which a tool
        # call may hold while it waits for a command_result from this very stream. They are
        # applied in arrival order by a worker thread, so the read loop never waits on that lock.
        self._sync_queue: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
        self.engine.attach_bridge(self.send_command, self.is_connected)

    def report_http_state(self, server_url: Optional[str]) -> None:
        """The HTTP bridge was bound (or lost) after start: update the extension's view."""
        with self._http_state_lock:
            self.server_url = server_url
            if not self._hello_acked:
                return  # hello_ack, still to come, carries it
            if self._protocol_mismatch is not None:
                return  # the extension was told this session is unusable
            write_native_message(
                self.out_stream,
                self._write_lock,
                {
                    "type": "bridge_status",
                    "serverUrl": self.server_url,
                    "httpListening": bool(self.engine.http_listening),
                    "httpError": self.engine.http_error,
                    "profileId": self._profile_id,
                    "ts": utc_now_iso(),
                },
            )

    def is_connected(self) -> bool:
        return self._connected and self._protocol_mismatch is None

    def send_command(self, command: str, payload: Dict[str, Any], timeout: float = 2.5) -> Tuple[bool, Dict[str, Any]]:
        if self._protocol_mismatch is not None:
            return False, {"ok": False, "error": "protocol_mismatch", "message": self._protocol_mismatch}
        if not self._connected:
            return False, {"ok": False, "error": "chrome_not_connected"}
        req_id = uuid.uuid4().hex[:12]
        ev = threading.Event()
        holder: Dict[str, Any] = {}
        with self._pending_lock:
            self._pending[req_id] = (ev, holder)

        sent = write_native_message(
            self.out_stream,
            self._write_lock,
            {"type": "command", "reqId": req_id, "command": command, "payload": payload},
        )
        if not sent:
            with self._pending_lock:
                self._pending.pop(req_id, None)
            self._connected = False
            return False, {"ok": False, "error": "chrome_write_failed"}

        if not ev.wait(timeout):
            with self._pending_lock:
                # False when the reply landed between the wait and the lock: use it below.
                still_pending = self._pending.pop(req_id, None) is not None
                if still_pending:
                    self._timed_out.append(req_id)
            if still_pending:
                return False, {"ok": False, "error": "chrome_command_timeout", "command": command}

        ok = bool(holder.get("ok", False))
        res = holder.get("result")
        if not isinstance(res, dict):
            res = {"ok": ok, "result": res}
        return ok, res

    def _reconcile_on_hello(self, msg: Dict[str, Any]) -> None:
        # Every browser profile has its own state.json; never mix one profile's rules into another's.
        profile_id = clean_profile_id(msg.get("profileId"))
        if profile_id is None:
            LOG.warning("hello carried no valid profileId (older extension build); using the shared state.json.")
        self.engine.use_profile(profile_id)
        chrome_cfg = sanitize_extension_config(msg.get("config"))
        active_tab = msg.get("activeTab")
        ext_ver = msg.get("extensionVersion")
        # Hostname-only snapshot, kept in memory (null for incognito or no focused tab).
        self.engine.set_active_tab(active_tab)

        try:
            local_st = self.engine.load_state()
        except StateFileError as exc:
            # Nothing trustworthy to push: Chrome's config replaces the bad file (a corrupt one
            # is kept aside by ingest_chrome_sync).
            LOG.warning("%s; taking the browser's config instead.", exc)
            local_st = {}
        # Offline MCP edits are kept as a delta against the config they were made on (not as a
        # whole config), so only what the agent changed is merged into Chrome's current config;
        # rules changed in the popup or synced in from another device meanwhile survive.
        has_pending = bool(local_st.get("pending"))
        discard = has_pending and not self.engine.is_agent_mcp_enabled()
        if discard:
            # Agent control is switched off: never push agent edits into Chrome. Chrome's
            # config wins and replaces them in state.json.
            LOG.warning("agent_mcp_enabled is false: discarding offline MCP edits; keeping Chrome's config.")
        # Mirror Chrome's config first (pending edits stay on top of it until replayed).
        self.engine.ingest_chrome_sync(
            chrome_cfg,
            active_tab=active_tab,
            extension_version=ext_ver,
            reason="chrome_hello",
            discard_pending=discard,
        )

        if has_pending and not discard:

            def _push_pending() -> None:
                # After hello_ack (this worker holds the mutation lock until then); replay takes
                # the lock itself, so no tool call can slip a change in between.
                self.engine.replay_pending_edits(active_tab=active_tab, extension_version=ext_ver)

            threading.Thread(target=_push_pending, daemon=True).start()

        checked = self.engine.load_server_config_checked()
        with self._http_state_lock:
            self._profile_id = profile_id
            write_native_message(
                self.out_stream,
                self._write_lock,
                {
                    "type": "hello_ack",
                    "protocol": NATIVE_PROTOCOL_VERSION,
                    "protocolOk": True,
                    "hostVersion": SERVER_VERSION,
                    # null when the HTTP port could not be bound: the host then runs sync only
                    # and sends bridge_status if a background retry binds it later.
                    "serverUrl": self.server_url,
                    "httpListening": bool(self.engine.http_listening),
                    "httpError": self.engine.http_error,
                    "profileId": profile_id,
                    "configOk": not checked.errors,
                    "configErrors": list(checked.errors),
                    "ts": utc_now_iso(),
                },
            )
            self._hello_acked = True
        self.engine.broadcast_sse("chrome_connected", self.engine.build_status_payload(refresh=False))

    def _refuse_hello(self, msg: Dict[str, Any], protocol: Optional[int]) -> None:
        """Answer a hello from an incompatible extension without reading its config."""
        reason = (
            f"extension {str(msg.get('extensionVersion') or '?')[:32]} speaks native protocol "
            f"{protocol if protocol is not None else 'unknown'}, this host {SERVER_VERSION} speaks "
            f"{NATIVE_PROTOCOL_VERSION}; reload the extension and re-run the installer from the same release"
        )
        self._protocol_mismatch = reason
        self.engine.last_bridge_error = {"command": "hello", "error": "protocol_mismatch", "ts_utc": utc_now_iso()}
        LOG.error("Native protocol mismatch: %s.", reason)
        with self._http_state_lock:
            write_native_message(
                self.out_stream,
                self._write_lock,
                {
                    "type": "hello_ack",
                    "protocol": NATIVE_PROTOCOL_VERSION,
                    "protocolOk": False,
                    "hostVersion": SERVER_VERSION,
                    "serverUrl": None,
                    "httpListening": False,
                    "httpError": "protocol_mismatch",
                    "ts": utc_now_iso(),
                },
            )
            self._hello_acked = True

    def _apply_sync_message(self, msg: Dict[str, Any]) -> None:
        """hello or state_sync, on the sync worker thread, under the engine's mutation lock."""
        if msg.get("type") == "hello":
            protocol = hello_protocol(msg)
            if protocol != NATIVE_PROTOCOL_VERSION:
                self._refuse_hello(msg, protocol)
                return
        if self._protocol_mismatch is not None:
            return  # frames of an unknown protocol never reach state.json
        with self.engine.mutate():
            if msg.get("type") == "hello":
                self._reconcile_on_hello(msg)
            elif isinstance(msg.get("config"), dict):
                self.engine.ingest_chrome_sync(
                    msg["config"],
                    active_tab=msg["activeTab"] if "activeTab" in msg else _ACTIVE_TAB_UNSET,
                    extension_version=msg.get("extensionVersion"),
                    reason=str(msg.get("reason", "chrome_sync")),
                )

    def _sync_worker(self) -> None:
        while True:
            msg = self._sync_queue.get()
            if msg is None:
                return
            try:
                self._apply_sync_message(msg)
            except Exception:
                # One failed write must not stop later syncs (or end the session).
                LOG.exception("Error while applying a %r message from the browser", msg.get("type"))

    def handle_incoming(self, msg: Dict[str, Any]) -> None:
        mtype = str(msg.get("type", ""))
        if mtype in ("hello", "state_sync"):
            self._connected = True
            self._sync_queue.put(msg)
            return

        if mtype == "active_tab_update":
            if self._protocol_mismatch is not None:
                return
            self._connected = True
            self.engine.update_active_tab(msg.get("activeTab"))
            return

        if mtype == "command_result":
            req_id = str(msg.get("reqId", ""))
            with self._pending_lock:
                pair = self._pending.pop(req_id, None)
                if pair is not None:
                    ev, holder = pair
                    holder["ok"] = bool(msg.get("ok", False))
                    holder["result"] = msg.get("result")
                    ev.set()
                    return
                late = req_id in self._timed_out
                if late:
                    self._timed_out.remove(req_id)
            result = msg.get("result")
            if late and isinstance(result, dict) and isinstance(result.get("config"), dict):
                # The tool call already gave up; keep Chrome's resulting config all the same.
                late_sync: Dict[str, Any] = {
                    "type": "state_sync",
                    "reason": "late_command_result",
                    "config": result["config"],
                }
                if "activeTab" in result:
                    late_sync["activeTab"] = result["activeTab"]
                self._sync_queue.put(late_sync)
            return

        if mtype == "ping":
            write_native_message(self.out_stream, self._write_lock, {"type": "pong", "ts": utc_now_iso()})

    def run_loop(self) -> None:
        self._connected = True
        worker = threading.Thread(target=self._sync_worker, name="nds-native-sync", daemon=True)
        worker.start()
        try:
            while True:
                msg = read_native_message(self.in_stream)
                if msg is None:
                    break
                try:
                    self.handle_incoming(msg)
                except Exception:
                    # One failed write (disk full, a file held open on Windows) must not end the
                    # session: the browser would restart the host and loop through reconnects.
                    LOG.exception("Error while handling a %r message from the browser", msg.get("type"))
        finally:
            self._connected = False
            with self._pending_lock:
                for ev, holder in self._pending.values():
                    holder["ok"] = False
                    holder["result"] = {"ok": False, "error": "chrome_disconnected"}
                    ev.set()
                self._pending.clear()
            # Apply what the browser sent before it went away, then stop the worker.
            self._sync_queue.put(None)
            worker.join(timeout=30.0)
            self.engine.set_active_tab(None)
            try:
                self.engine.broadcast_sse("chrome_disconnected", self.engine.build_status_payload(refresh=False))
            except Exception as exc:  # e.g. StateFileError: the disconnect itself has been handled
                LOG.warning("Could not announce the browser disconnect (%s)", type(exc).__name__)


class SelfTestFailure(AssertionError):
    pass


def _check(cond: Any, detail: Any = "") -> None:
    # An explicit raise, not `assert`: `python -O` strips assert statements, and the
    # self-test must never pass because nothing was checked.
    if not cond:
        raise SelfTestFailure(str(detail) if detail != "" else "self-test check failed")


def _start_checked_thread(target: Callable[[], None]) -> Tuple[threading.Thread, List[BaseException]]:
    """Run target in a daemon thread and collect what it raises (a thread's failure would
    otherwise only be printed, and the self-test would go on and pass)."""
    errors: List[BaseException] = []

    def runner() -> None:
        try:
            target()
        except BaseException as exc:  # recorded and re-checked by the caller after join()
            errors.append(exc)

    thread = threading.Thread(target=runner, daemon=True)
    thread.start()
    return thread, errors


def run_self_test() -> int:
    with tempfile.TemporaryDirectory(prefix="nds-native-host-test-") as tmp:
        engine = NdsEngine(state_dir=Path(tmp), runtime_mode="http")
        # 1. Verify framed 'hello' -> 'hello_ack' + state sync
        hello = {
            "type": "hello",
            "extensionVersion": SERVER_VERSION,
            "profileId": "0f0e0d0c-test-profile-main",
            "config": {"enabled": True, "mode": "blocklist", "rules": {"docs.google.com": "light"}},
            "activeTab": {
                "hostname": "docs.google.com",
                "protected": False,
                "effective_action": "opt-out",
                # An older extension build still sends these; the host must drop them.
                "url": "https://docs.google.com/document/d/1?token=SECRET-QUERY",
                "title": "SECRET-TITLE",
            },
        }
        raw_hello = json.dumps(hello).encode("utf-8")
        in_buf = io.BytesIO(struct.pack("<I", len(raw_hello)) + raw_hello)
        out_buf = io.BytesIO()

        bridge = NativeHostBridge(engine, in_buf, out_buf, server_url="http://127.0.0.1:18435/mcp")
        bridge.run_loop()

        out_buf.seek(0)
        ack = read_native_message(out_buf)
        st = engine.load_state()
        _check(ack is not None and ack.get("type") == "hello_ack", f"Bad hello_ack: {ack}")
        _check(st["rules"].get("docs.google.com") == "light", f"State did not sync: {st}")
        _check(ack.get("configOk") is True and ack.get("configErrors") == [], f"Bad config report: {ack}")
        # This hello has no "protocol" field (a build from before it existed): accepted as protocol 1.
        _check(ack.get("protocol") == NATIVE_PROTOCOL_VERSION and ack.get("protocolOk") is True, f"Bad protocol: {ack}")
        print("[PASS] Native Messaging 4-byte framing + hello/hello_ack + state sync")

        # 1-proto. An extension speaking another protocol is told so; nothing it sent is applied
        rules_before = dict(engine.load_state()["rules"])
        for bad_proto in (NATIVE_PROTOCOL_VERSION + 1, "1"):
            alien = dict(hello, protocol=bad_proto, config={"enabled": True, "mode": "blocklist", "rules": {"alien.example": "force"}})
            raw_alien = json.dumps(alien).encode("utf-8")
            sync_alien = json.dumps({"type": "state_sync", "config": alien["config"]}).encode("utf-8")
            alien_out = io.BytesIO()
            alien_bridge = NativeHostBridge(
                engine,
                io.BytesIO(b"".join(struct.pack("<I", len(b)) + b for b in (raw_alien, sync_alien))),
                alien_out,
                server_url="http://127.0.0.1:18435/mcp",
            )
            alien_bridge.run_loop()
            alien_out.seek(0)
            alien_ack = read_native_message(alien_out)
            _check(alien_ack is not None and alien_ack.get("type") == "hello_ack", f"No hello_ack: {alien_ack}")
            _check(alien_ack.get("protocolOk") is False and alien_ack.get("protocol") == NATIVE_PROTOCOL_VERSION, alien_ack)
            _check(alien_ack.get("serverUrl") is None, f"Incompatible session advertised a URL: {alien_ack}")
            _check(engine.load_state()["rules"] == rules_before, "Frames of an unknown protocol reached state.json")
            ok_cmd, res_cmd = alien_bridge.send_command("get_config", {})
            _check(not ok_cmd and res_cmd.get("error") == "protocol_mismatch", res_cmd)
            _check(not alien_bridge.is_connected())
        _check(engine.build_status_payload()["bridge"]["last_bridge_error"]["error"] == "protocol_mismatch")
        engine.last_bridge_error = None
        print("[PASS] hello with another protocol version is refused without touching state")

        # 1a. A host that could not bind its HTTP port says so instead of advertising a URL
        engine.set_http_listener(False, "OSError: port in use")
        unbound_out = io.BytesIO()
        NativeHostBridge(engine, io.BytesIO(struct.pack("<I", len(raw_hello)) + raw_hello), unbound_out, server_url=None).run_loop()
        unbound_out.seek(0)
        unbound_ack = read_native_message(unbound_out)
        _check(unbound_ack is not None and unbound_ack.get("serverUrl") is None, f"Unbound host advertised a URL: {unbound_ack}")
        _check(unbound_ack.get("httpListening") is False and "port in use" in str(unbound_ack.get("httpError")), unbound_ack)
        status_bridge = engine.build_status_payload()["bridge"]
        _check(status_bridge["http_listening"] is False and status_bridge["http_error"], status_bridge)
        engine.set_http_listener(True)
        print("[PASS] hello_ack and nds_status report an unbound HTTP bridge (sync only)")

        disk_text = engine.state_path.read_text(encoding="utf-8")
        _check("SECRET" not in disk_text and "active_tab" not in disk_text, f"Active tab reached state.json: {disk_text}")
        _check(engine.get_active_tab() is None, "Active tab must be cleared when Chrome disconnects")
        print("[PASS] Active tab snapshot stays out of state.json and is cleared on disconnect")

        # 1b. Oversized and malformed frames are skipped, not fatal
        def frame(body: bytes) -> bytes:
            return struct.pack("<I", len(body)) + body

        bad_frames = (
            frame(b"")
            + frame(b"x" * (MAX_NATIVE_MSG_BYTES + 1))
            + frame(b"{not json")
            + frame(b"\xff\xfe\xfd")
            + frame(b"[1, 2, 3]")
            + frame(b"[" * 200000)
        )
        ping = json.dumps({"type": "ping"}).encode("utf-8")
        probe = io.BytesIO(bad_frames + frame(ping))
        saved_stderr, sys.stderr = sys.stderr, io.StringIO()
        try:
            _check(read_native_message(probe) == {"type": "ping"}, "Bad frames were not skipped")
            _check(read_native_message(probe) is None, "Expected EOF after the last frame")
            truncated = io.BytesIO(struct.pack("<I", MAX_NATIVE_MSG_BYTES + 5) + b"abc")
            _check(read_native_message(truncated) is None, "Truncated oversized frame must end the stream")

            skip_out = io.BytesIO()
            skip_bridge = NativeHostBridge(
                engine, io.BytesIO(bad_frames + frame(raw_hello)), skip_out, server_url="http://127.0.0.1:18435/mcp"
            )
            skip_bridge.run_loop()
            skipped_log = sys.stderr.getvalue()
        finally:
            sys.stderr = saved_stderr
        skip_out.seek(0)
        skip_ack = read_native_message(skip_out)
        _check(skip_ack is not None and skip_ack.get("type") == "hello_ack", f"Host died on bad frames: {skip_ack}")
        _check("oversized" in skipped_log and "malformed" in skipped_log, f"Skips were not logged: {skipped_log!r}")
        print("[PASS] Oversized and malformed frames are skipped; the host keeps running")

        # 1c. With the kill switch off, offline agent edits are not pushed into Chrome on hello
        with tempfile.TemporaryDirectory(prefix="nds-native-host-ks-") as ks_tmp:
            ks_engine = NdsEngine(state_dir=Path(ks_tmp), runtime_mode="http")
            ok_edit, _ = ks_engine.execute_tool("nds_set_site_mode", {"site": "agent-edit.example", "rule": "force"})
            _check(ok_edit and ks_engine.load_state().get("updated_by") == "mcp", "Offline edit was not recorded")
            ks_engine.save_server_config({"agent_mcp_enabled": False})
            ks_out = io.BytesIO()
            saved_stderr, sys.stderr = sys.stderr, io.StringIO()
            try:
                NativeHostBridge(ks_engine, io.BytesIO(frame(raw_hello)), ks_out, server_url=None).run_loop()
            finally:
                sys.stderr = saved_stderr
            ks_out.seek(0)
            sent_types = []
            while True:
                m = read_native_message(ks_out)
                if m is None:
                    break
                sent_types.append(m.get("type"))
            ks_rules = ks_engine.load_state()["rules"]
            _check(sent_types == ["hello_ack"], f"Agent edits were pushed with the kill switch off: {sent_types}")
            _check("agent-edit.example" not in ks_rules and ks_rules.get("docs.google.com") == "light", ks_rules)
        print("[PASS] Kill switch off: pending offline agent edits are dropped, Chrome's config is kept")

        # 1d. Each browser profile keeps its own state.json; the HTTP owner is recorded for stdio
        with tempfile.TemporaryDirectory(prefix="nds-native-host-prof-") as pr_tmp:
            pr_dir = Path(pr_tmp)
            atomic_write_json(
                pr_dir / "state.json",
                {"enabled": True, "mode": "blocklist", "rules": {"legacy.example": "dark"}, "updated_by": "chrome_hello"},
            )
            pid_a, pid_b = "aaaaaaaa-profile-a", "bbbbbbbb-profile-b"

            def hello_for(pid: str, rules: Dict[str, str]) -> bytes:
                body = dict(hello, profileId=pid, config={"enabled": True, "mode": "blocklist", "rules": rules})
                return frame(json.dumps(body).encode("utf-8"))

            eng_a = NdsEngine(state_dir=pr_dir, runtime_mode="http")
            eng_a.set_http_listener(True)  # profile A owns the HTTP port
            a_out = io.BytesIO()
            NativeHostBridge(eng_a, io.BytesIO(hello_for(pid_a, {"a.example": "light"})), a_out, server_url=None).run_loop()
            _check(not (pr_dir / "state.json").exists(), "The shared state.json of an older release was not migrated")
            a_out.seek(0)
            _check((read_native_message(a_out) or {}).get("profileId") == pid_a, "hello_ack does not echo the profile")

            eng_b = NdsEngine(state_dir=pr_dir, runtime_mode="http")
            eng_b.set_http_listener(False, "OSError: port in use")  # profile B runs sync only
            NativeHostBridge(eng_b, io.BytesIO(hello_for(pid_b, {"b.example": "force"})), io.BytesIO(), server_url=None).run_loop()

            a_rules = json.loads((profile_state_dir(pr_dir, pid_a) / "state.json").read_text(encoding="utf-8"))["rules"]
            b_rules = json.loads((profile_state_dir(pr_dir, pid_b) / "state.json").read_text(encoding="utf-8"))["rules"]
            _check(a_rules == {"a.example": "light"} and b_rules == {"b.example": "force"}, (a_rules, b_rules))
            _check(read_active_profile(pr_dir) == pid_a, "A sync-only host took over the active profile")
            offline = NdsEngine(state_dir=pr_dir, runtime_mode="stdio")
            _check(offline.load_state()["rules"] == {"a.example": "light"}, "stdio offline mode reads the wrong profile")
            _check(eng_b.build_status_payload()["bridge"]["profile_id"] == pid_b)
            _check(clean_profile_id("../../etc/passwd") is None and clean_profile_id("short") is None)
            _check(clean_profile_id(" ABCDEF12-x ") == "abcdef12-x")
        print("[PASS] Per-profile state: profiles never share state.json; legacy file migrates; HTTP owner recorded")

        # 1e. A failing handler does not end the read loop, and a corrupt state.json is replaced
        #     by the browser's config on hello (a copy of the bad file is kept).
        with tempfile.TemporaryDirectory(prefix="nds-native-host-err-") as err_tmp:
            err_dir = Path(err_tmp)
            err_engine = NdsEngine(state_dir=err_dir, runtime_mode="http")
            real_ingest = err_engine.ingest_chrome_sync
            failures = {"left": 1}

            def failing_ingest(*a: Any, **kw: Any) -> Dict[str, Any]:
                if failures["left"] > 0:
                    failures["left"] -= 1
                    raise PermissionError(13, "simulated sharing violation")
                return real_ingest(*a, **kw)

            err_engine.ingest_chrome_sync = failing_ingest  # type: ignore[method-assign]
            sync_msg = {"type": "state_sync", "config": {"enabled": True, "mode": "blocklist", "rules": {"x.example": "dark"}}}
            err_out = io.BytesIO()
            saved_stderr, sys.stderr = sys.stderr, io.StringIO()
            try:
                NativeHostBridge(
                    err_engine,
                    io.BytesIO(frame(json.dumps(sync_msg).encode("utf-8")) + frame(ping) + frame(json.dumps(sync_msg).encode("utf-8"))),
                    err_out,
                    server_url=None,
                ).run_loop()
            finally:
                sys.stderr = saved_stderr
            err_out.seek(0)
            pong = read_native_message(err_out)
            _check(pong is not None and pong.get("type") == "pong", f"Read loop died after a handler error: {pong}")
            _check(err_engine.load_state()["rules"] == {"x.example": "dark"}, "Later state_sync was not applied")

            pid_c = "cccccccc-profile-c"
            bad_path = profile_state_dir(err_dir, pid_c) / "state.json"
            bad_path.parent.mkdir(parents=True, exist_ok=True)
            bad_path.write_text("{truncated", encoding="utf-8")
            corrupt_hello = dict(hello, profileId=pid_c, config={"enabled": True, "mode": "blocklist", "rules": {"c.example": "light"}})
            c_out = io.BytesIO()
            saved_stderr, sys.stderr = sys.stderr, io.StringIO()
            try:
                NativeHostBridge(
                    NdsEngine(state_dir=err_dir, runtime_mode="http"),
                    io.BytesIO(frame(json.dumps(corrupt_hello).encode("utf-8"))),
                    c_out,
                    server_url=None,
                ).run_loop()
            finally:
                sys.stderr = saved_stderr
            c_out.seek(0)
            _check((read_native_message(c_out) or {}).get("type") == "hello_ack", "No hello_ack over a corrupt state.json")
            c_rules = json.loads(bad_path.read_text(encoding="utf-8"))["rules"]
            kept = list(bad_path.parent.glob("state.json.corrupt-*"))
            _check(c_rules == {"c.example": "light"} and len(kept) == 1, (c_rules, kept))
            _check(kept[0].read_text(encoding="utf-8") == "{truncated")
        print("[PASS] Handler errors do not end the read loop; a corrupt state.json is rebuilt from the browser")

        # 2. Verify bidirectional live command dispatch -> Chrome command_result roundtrip using OS pipes
        c2h_r_fd, c2h_w_fd = os.pipe()
        h2c_r_fd, h2c_w_fd = os.pipe()
        try:
            c2h_r = os.fdopen(c2h_r_fd, "rb")
            c2h_w = os.fdopen(c2h_w_fd, "wb")
            h2c_r = os.fdopen(h2c_r_fd, "rb")
            h2c_w = os.fdopen(h2c_w_fd, "wb")

            live_bridge = NativeHostBridge(engine, c2h_r, h2c_w, server_url="http://127.0.0.1:18435/mcp")
            loop_thread = threading.Thread(target=live_bridge.run_loop, daemon=True)
            loop_thread.start()

            fake_chrome_lock = threading.Lock()
            write_native_message(c2h_w, fake_chrome_lock, hello)
            ack2 = read_native_message(h2c_r)
            _check(ack2 and ack2.get("type") == "hello_ack")
            live_tab = engine.build_status_payload()["active_tab"]
            _check(live_tab and live_tab.get("hostname") == "docs.google.com", f"Bad live active tab: {live_tab}")
            _check("url" not in live_tab and "title" not in live_tab, f"Page data leaked: {live_tab}")

            # Simulate Chrome responding to outbound command in a background thread
            def fake_chrome_responder() -> None:
                cmd_msg = read_native_message(h2c_r)
                _check(cmd_msg and cmd_msg.get("type") == "command" and cmd_msg.get("command") == "set_site_mode")
                write_native_message(
                    c2h_w,
                    fake_chrome_lock,
                    {
                        "type": "command_result",
                        "reqId": cmd_msg["reqId"],
                        "ok": True,
                        "result": {
                            "ok": True,
                            "config": {
                                "enabled": True,
                                "mode": "blocklist",
                                "rules": {"docs.google.com": "light", "figma.com": "light"},
                            },
                            "reloadedTabs": 0,
                        },
                    },
                )

            resp_thread, resp_errors = _start_checked_thread(fake_chrome_responder)

            ok, tool_res = engine.execute_tool("nds_set_site_mode", {"site": "figma.com", "rule": "light"})
            resp_thread.join(timeout=3.0)
            _check(not resp_thread.is_alive() and not resp_errors, f"Fake Chrome responder failed: {resp_errors!r}")
            _check(ok and tool_res.get("chrome_synced") is True, f"Live command failed: {tool_res}")
            print("[PASS] Bidirectional live Chrome command/command_result roundtrip")

            c2h_w.close()
            loop_thread.join(timeout=3.0)
            c2h_r.close()
            h2c_r.close()
            h2c_w.close()
        except Exception:
            raise

        # 2a. A state_sync that arrives while a tool call holds the mutation lock and waits for
        #     its command_result must not stall the read loop (it would wait out the timeout).
        import time

        with tempfile.TemporaryDirectory(prefix="nds-native-host-lock-") as lock_tmp:
            lock_engine = NdsEngine(state_dir=Path(lock_tmp), runtime_mode="http")
            l_c2h_r_fd, l_c2h_w_fd = os.pipe()
            l_h2c_r_fd, l_h2c_w_fd = os.pipe()
            l_c2h_r = os.fdopen(l_c2h_r_fd, "rb")
            l_c2h_w = os.fdopen(l_c2h_w_fd, "wb")
            l_h2c_r = os.fdopen(l_h2c_r_fd, "rb")
            l_h2c_w = os.fdopen(l_h2c_w_fd, "wb")
            lock_bridge = NativeHostBridge(lock_engine, l_c2h_r, l_h2c_w, server_url=None)
            lock_loop = threading.Thread(target=lock_bridge.run_loop, daemon=True)
            lock_loop.start()
            chrome_lock = threading.Lock()
            write_native_message(l_c2h_w, chrome_lock, dict(hello, profileId="dddddddd-profile-d"))
            _check((read_native_message(l_h2c_r) or {}).get("type") == "hello_ack")
            synced_cfg = {"enabled": True, "mode": "blocklist", "rules": {"docs.google.com": "light", "lock.example": "dark"}}

            def sync_then_reply() -> None:
                cmd = read_native_message(l_h2c_r)
                _check(cmd and cmd.get("type") == "command")
                # The extension's storage.onChanged state_sync usually overtakes the reply.
                write_native_message(l_c2h_w, chrome_lock, {"type": "state_sync", "config": synced_cfg})
                write_native_message(
                    l_c2h_w,
                    chrome_lock,
                    {"type": "command_result", "reqId": cmd["reqId"], "ok": True, "result": {"ok": True, "config": synced_cfg}},
                )

            started = time.monotonic()
            responder, responder_errors = _start_checked_thread(sync_then_reply)
            ok_l, res_l = lock_engine.execute_tool("nds_set_site_mode", {"site": "lock.example", "rule": "dark"})
            elapsed = time.monotonic() - started
            responder.join(timeout=3.0)
            _check(not responder.is_alive() and not responder_errors, f"Fake Chrome responder failed: {responder_errors!r}")
            _check(ok_l and res_l.get("chrome_synced") is True and elapsed < 2.0, f"Read loop stalled: {res_l} in {elapsed:.2f}s")
            l_c2h_w.close()
            lock_loop.join(timeout=5.0)
            _check(lock_engine.load_state()["rules"] == synced_cfg["rules"], lock_engine.load_state()["rules"])
            for fh in (l_c2h_r, l_h2c_r, l_h2c_w):
                fh.close()
        print("[PASS] A state_sync during a pending tool call is applied after it; the read loop never waits")

        # 2a'. A command_result that arrives after the timeout is not dropped: its config is
        #      applied like a state_sync (and keeps the active tab when it carries none).
        with tempfile.TemporaryDirectory(prefix="nds-native-host-late-") as late_tmp:
            late_engine = NdsEngine(state_dir=Path(late_tmp), runtime_mode="http")
            t_c2h_r_fd, t_c2h_w_fd = os.pipe()
            t_h2c_r_fd, t_h2c_w_fd = os.pipe()
            t_c2h_r = os.fdopen(t_c2h_r_fd, "rb")
            t_c2h_w = os.fdopen(t_c2h_w_fd, "wb")
            t_h2c_r = os.fdopen(t_h2c_r_fd, "rb")
            t_h2c_w = os.fdopen(t_h2c_w_fd, "wb")
            late_bridge = NativeHostBridge(late_engine, t_c2h_r, t_h2c_w, server_url=None)
            late_loop = threading.Thread(target=late_bridge.run_loop, daemon=True)
            late_loop.start()
            t_lock = threading.Lock()
            write_native_message(t_c2h_w, t_lock, dict(hello, profileId="eeeeeeee-profile-e"))
            _check((read_native_message(t_h2c_r) or {}).get("type") == "hello_ack")
            ok_t, res_t = late_bridge.send_command("set_site_mode", {"host": "late.example", "rule": "dark"}, timeout=0.2)
            _check(not ok_t and res_t.get("error") == "chrome_command_timeout", res_t)
            late_cmd = read_native_message(t_h2c_r)
            late_cfg = {"enabled": True, "mode": "blocklist", "rules": {"docs.google.com": "light", "late.example": "dark"}}
            write_native_message(
                t_c2h_w,
                t_lock,
                {"type": "command_result", "reqId": late_cmd["reqId"], "ok": True, "result": {"ok": True, "config": late_cfg}},
            )
            t_c2h_w.close()
            late_loop.join(timeout=5.0)
            _check(late_engine.load_state()["rules"] == late_cfg["rules"], late_engine.load_state()["rules"])
            for fh in (t_c2h_r, t_h2c_r, t_h2c_w):
                fh.close()
        print("[PASS] A late command_result is applied as a state_sync instead of being dropped")

        # 2a''. hello with pending offline edits: only the delta is merged into Chrome's config
        #       (bulk_set_rules merge), so a rule synced in from another device survives.
        with tempfile.TemporaryDirectory(prefix="nds-native-host-replay-") as rp_tmp:
            rp_dir = Path(rp_tmp)
            rp_pid = "ffffffff-profile-f"
            rp_engine = NdsEngine(state_dir=rp_dir, runtime_mode="http")
            rp_engine.use_profile(rp_pid)
            rp_engine.ingest_chrome_sync({"enabled": True, "mode": "blocklist", "rules": {"docs.google.com": "light"}})
            ok_rp, _ = rp_engine.execute_tool("nds_set_site_mode", {"site": "agent-offline.example", "rule": "force"})
            _check(ok_rp and rp_engine.load_state()["pending"] == {"rules": {"agent-offline.example": "force"}})
            chrome_now = {"enabled": True, "mode": "blocklist", "rules": {"docs.google.com": "light", "other-device.example": "dark"}}
            r_c2h_r_fd, r_c2h_w_fd = os.pipe()
            r_h2c_r_fd, r_h2c_w_fd = os.pipe()
            r_c2h_r = os.fdopen(r_c2h_r_fd, "rb")
            r_c2h_w = os.fdopen(r_c2h_w_fd, "wb")
            r_h2c_r = os.fdopen(r_h2c_r_fd, "rb")
            r_h2c_w = os.fdopen(r_h2c_w_fd, "wb")
            rp_bridge = NativeHostBridge(rp_engine, r_c2h_r, r_h2c_w, server_url=None)
            rp_loop = threading.Thread(target=rp_bridge.run_loop, daemon=True)
            rp_loop.start()
            r_lock = threading.Lock()
            write_native_message(r_c2h_w, r_lock, dict(hello, profileId=rp_pid, config=chrome_now))
            _check((read_native_message(r_h2c_r) or {}).get("type") == "hello_ack")
            replay_cmd = read_native_message(r_h2c_r) or {}
            _check(replay_cmd.get("command") == "bulk_set_rules", f"Offline edits were pushed as a whole config: {replay_cmd}")
            rp_payload = replay_cmd.get("payload") or {}
            _check(rp_payload.get("strategy") == "merge" and rp_payload.get("rules") == {"agent-offline.example": "force"}, rp_payload)
            merged = {"enabled": True, "mode": "blocklist", "rules": dict(chrome_now["rules"], **rp_payload["rules"])}
            write_native_message(
                r_c2h_w,
                r_lock,
                {"type": "command_result", "reqId": replay_cmd["reqId"], "ok": True, "result": {"ok": True, "config": merged}},
            )
            deadline = time.monotonic() + 3.0
            while rp_engine.load_state().get("pending") and time.monotonic() < deadline:
                time.sleep(0.02)
            r_c2h_w.close()
            rp_loop.join(timeout=5.0)
            rp_state = rp_engine.load_state()
            _check(rp_state["pending"] is None and rp_state["rules"] == merged["rules"], rp_state)
            for fh in (r_c2h_r, r_h2c_r, r_h2c_w):
                fh.close()
        print("[PASS] hello replays pending offline edits as a merge; a rule from another device survives")

        # 2b. Caller origin check (argv[1] from Chrome) against the configured extension ID
        good_id, other_id = "a" * 32, "b" * 32
        win_args = [f"chrome-extension://{good_id}/", "--parent-window=0"]
        _check(find_caller_origin(win_args) == f"chrome-extension://{good_id}/")
        _check(find_caller_origin(["--parent-window=0"]) is None)
        _check(check_caller_origin(win_args[0], [good_id], enforce=True)[0] == "ok")
        _check(check_caller_origin(f"chrome-extension://{other_id}/", [good_id, other_id], enforce=True)[0] == "ok")
        _check(check_caller_origin(f"chrome-extension://{other_id}/", [good_id], enforce=True)[0] == "refuse")
        _check(check_caller_origin("chrome-extension://not-an-id/", [good_id], enforce=True)[0] == "refuse")
        _check(check_caller_origin(f"chrome-extension://{good_id}x/", [good_id], enforce=True)[0] == "refuse")
        _check(check_caller_origin(f"chrome-extension://{other_id}/", [good_id], enforce=False)[0] == "warn")
        _check(check_caller_origin(None, [good_id], enforce=True)[0] == "ok")
        print("[PASS] Caller extension origin is checked; mismatches are refused when the launcher pins the ID")

        # 3. The long serve_forever poll interval does not delay requests.
        import urllib.request

        http_server = NdsHttpServer(("127.0.0.1", 0), engine)
        threading.Thread(target=_serve_http, args=(http_server,), daemon=True).start()
        try:
            port = http_server.server_address[1]
            started = time.monotonic()
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/.well-known/agent.json", timeout=5.0) as resp:
                status = resp.status
            elapsed = time.monotonic() - started
            _check(status == 200 and elapsed < 1.0, f"HTTP bridge slow with poll interval {HTTP_POLL_INTERVAL}: {status} in {elapsed:.2f}s")
        finally:
            close_http_bridge(http_server)
        print(f"[PASS] HTTP bridge answers immediately with a {HTTP_POLL_INTERVAL:g} s poll interval")

        # 4. A host that finds the port taken keeps retrying, binds once it is free, tells the
        #    extension with bridge_status, and releases the port as soon as it is stopped.
        with tempfile.TemporaryDirectory(prefix="nds-native-host-bind-") as bind_tmp:
            squatter = NdsHttpServer(("127.0.0.1", 0), engine)  # the exiting host / another profile
            busy_port = squatter.server_address[1]
            bind_engine = NdsEngine(state_dir=Path(bind_tmp), runtime_mode="http")
            bind_engine.save_server_config({"http_port": busy_port})
            r_fd, w_fd = os.pipe()
            with os.fdopen(r_fd, "rb") as status_r, os.fdopen(w_fd, "wb") as status_w:
                late_bridge = NativeHostBridge(bind_engine, io.BytesIO(), status_w, server_url=None)
                late_bridge._hello_acked = True  # hello_ack already went out with serverUrl null
                keeper = HttpBridgeKeeper(bind_engine, on_change=late_bridge.report_http_state, delays=(0.05,), slow_delay=0.1)
                try:
                    _check(keeper.start() is None and bind_engine.http_listening is False, "Bound a port that was taken")
                    squatter.server_close()  # the other host exits
                    status = read_native_message(status_r)
                    _check(status is not None and status.get("type") == "bridge_status", status)
                    _check(status.get("httpListening") is True and str(status.get("serverUrl")).endswith(f":{busy_port}/mcp"), status)
                    _check(bind_engine.http_listening is True and late_bridge.server_url == status["serverUrl"])
                finally:
                    keeper.stop()
            free_again = NdsHttpServer(("127.0.0.1", busy_port), engine)  # stop() released the port at once
            free_again.server_close()
        print("[PASS] Port taken: the host retries in the background, reports the late bind, and frees the port on stop")

        # 5. Installed copies are checked against SHA256SUMS before any code is loaded.
        with tempfile.TemporaryDirectory(prefix="nds-native-host-install-") as inst_tmp:
            inst = Path(inst_tmp)
            _check(verify_install_integrity(inst) is None, "A directory without SHA256SUMS must not be checked")
            for name in INSTALL_REQUIRED_FILES:
                (inst / name).write_bytes((_SCRIPT_DIR / name).read_bytes())
            sums = "".join(
                f"{hashlib.sha256((inst / n).read_bytes()).hexdigest()}  {n}\n" for n in INSTALL_REQUIRED_FILES
            )
            (inst / INSTALL_SUMS_FILE).write_text(sums, encoding="utf-8")
            _check(verify_install_integrity(inst) is None, verify_install_integrity(inst))
            with open(inst / "native_dark_mcp.py", "ab") as fh:
                fh.write(b"\n# tampered\n")
            err = verify_install_integrity(inst)
            _check(err and "native_dark_mcp.py" in err, err)
            (inst / INSTALL_SUMS_FILE).write_text(sums.splitlines()[0] + "\n", encoding="utf-8")
            err = verify_install_integrity(inst)
            _check(err and "does not list" in err, err)
            (inst / INSTALL_SUMS_FILE).write_text("not-a-digest native_host.py\n", encoding="utf-8")
            err = verify_install_integrity(inst)
            _check(err and "malformed" in err, err)
        print("[PASS] Installed host files are verified against SHA256SUMS; edits and gaps are refused")
    return 0


def _serve_http(http_server: NdsHttpServer) -> None:
    """serve_forever() for the bridge thread; a listener closed on purpose ends it quietly."""
    try:
        http_server.serve_forever(poll_interval=HTTP_POLL_INTERVAL)
    except (OSError, ValueError):
        if not http_server.stop_event.is_set():
            raise


def close_http_bridge(http_server: NdsHttpServer) -> None:
    """Release the port at once: end SSE streams and close the listening socket.

    shutdown() would wait up to HTTP_POLL_INTERVAL first. Calling socket.shutdown(SHUT_RDWR)
    before close() wakes a Linux poll()/epoll() thread immediately and transitions the listening
    socket out of TCP_LISTEN so an immediate rebind never hits EADDRINUSE.
    """
    http_server.stop_event.set()
    try:
        http_server.socket.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        http_server.socket.close()
    except OSError:
        pass


def start_http_bridge(engine: NdsEngine, *, quiet: bool = False) -> Tuple[Optional[NdsHttpServer], Optional[str]]:
    """Bind the loopback HTTP bridge once. Never raises: on failure the host runs sync only.

    Returns (server or None, MCP URL or None). The bind result is recorded on the engine
    so nds_status and hello_ack can report it. `quiet` logs a failure at DEBUG (retries).
    """
    cfg = engine.load_server_config()  # validated: http_host and http_port are well-formed
    host = str(cfg.get("http_host", DEFAULT_HOST))
    port = int(cfg.get("http_port", default_port()))
    bind_err = remote_bind_error(host, cfg)
    if bind_err:
        # The browser starts this host with no flags, so fall back to loopback instead of failing.
        LOG.log(logging.DEBUG if quiet else logging.WARNING, "%s Falling back to %s.", bind_err, DEFAULT_HOST)
        host = DEFAULT_HOST
    try:
        http_server = NdsHttpServer((host, port), engine)
    except Exception as exc:  # OSError (port busy), socket.gaierror, anything else: never kill the host
        # Another Chrome profile or standalone --http server may already own the port.
        reason = f"{type(exc).__name__}: {exc}"
        LOG.log(
            logging.DEBUG if quiet else logging.WARNING,
            "HTTP bridge %s unavailable (%s); running sync only and retrying in the background.",
            http_base_url(host, port),
            reason,
        )
        engine.set_http_listener(False, reason)
        return None, None
    # The host lives as long as the browser holds the native port, usually the whole
    # session. The default 0.5 s poll would wake this thread twice a second even when no
    # agent ever connects; the interval only bounds how long shutdown() waits, and the
    # host closes the listening socket directly instead (close_http_bridge).
    threading.Thread(target=_serve_http, args=(http_server,), daemon=True).start()
    engine.set_http_listener(True)
    engine.mark_active_profile()
    return http_server, f"{engine._bound_url}/mcp"


# Bind retry delays (seconds). The first ones cover a reload, where the previous host is still
# exiting; after that the port belongs to another profile or server and is re-checked slowly,
# so this host takes over when that one goes away.
BIND_RETRY_DELAYS: Tuple[float, ...] = (0.25, 0.5, 1.0, 1.5, 2.0, 3.0)
BIND_RETRY_SLOW_SECONDS = 30.0


class HttpBridgeKeeper:
    """Owns the HTTP bridge: binds it, keeps retrying while the port is taken, closes it at exit."""

    def __init__(
        self,
        engine: NdsEngine,
        *,
        on_change: Optional[Any] = None,
        delays: Tuple[float, ...] = BIND_RETRY_DELAYS,
        slow_delay: float = BIND_RETRY_SLOW_SECONDS,
    ) -> None:
        self.engine = engine
        self.on_change = on_change  # called with the MCP URL once a retry binds
        self.delays = delays
        self.slow_delay = slow_delay
        self.server: Optional[NdsHttpServer] = None
        self.url: Optional[str] = None
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None

    def start(self) -> Optional[str]:
        """Try once now; on failure keep retrying in a daemon thread. Returns the URL if bound."""
        server, url = start_http_bridge(self.engine)
        with self._lock:
            self.server, self.url = server, url
        if server is None:
            self._thread = threading.Thread(target=self._retry_loop, daemon=True)
            self._thread.start()
        return url

    def _retry_loop(self) -> None:
        attempt = 0
        while True:
            delay = self.delays[attempt] if attempt < len(self.delays) else self.slow_delay
            attempt += 1
            if self._stop.wait(delay):
                return
            server, url = start_http_bridge(self.engine, quiet=True)
            if server is None:
                continue
            with self._lock:
                if self._stop.is_set():
                    close_http_bridge(server)
                    return
                self.server, self.url = server, url
            LOG.warning("HTTP bridge bound on retry %d: %s", attempt, url)
            if self.on_change is not None:
                try:
                    self.on_change(url)
                except Exception as exc:  # reporting must never kill the bridge
                    LOG.warning("Could not report the HTTP bridge state (%s)", type(exc).__name__)
            return

    def stop(self) -> None:
        self._stop.set()
        with self._lock:
            server, self.server = self.server, None
        if server is not None:
            close_http_bridge(server)


def main() -> None:
    parser = argparse.ArgumentParser(description="Native Dark Selector Chrome Native Messaging Host")
    parser.add_argument("--self-test", action="store_true", help="Verify Native Messaging binary framing in isolation")
    parser.add_argument("--state-dir", default=None, help="Override config/state directory")
    parser.add_argument(
        "--extension-id",
        action="append",
        default=None,
        help="Extension ID allowed to launch the host (repeatable). The installer's launcher sets it; "
        "a caller with another ID is refused.",
    )
    # Chrome passes the caller extension origin (and on Windows a window handle) as positional args
    args, unknown = parser.parse_known_args()

    if args.self_test:
        sys.exit(run_self_test())

    _configure_binary_stdio()
    sdir = Path(args.state_dir).expanduser() if args.state_dir else default_state_dir()
    # stderr goes to the browser's own log; the file keeps a copy users can attach to reports.
    configure_logging(log_file=sdir / "native-host.log")
    engine = NdsEngine(state_dir=sdir, runtime_mode="http")

    flag_ids = [i.strip() for i in (args.extension_id or [])]
    bad_ids = [i for i in flag_ids if not EXTENSION_ID_RE.match(i)]
    if bad_ids:
        LOG.error("Invalid --extension-id value(s) %s; refusing to start. Re-run the installer.", bad_ids)
        sys.exit(1)
    expected_ids = flag_ids or [str(engine.load_server_config().get("extension_id"))]
    verdict, origin_msg = check_caller_origin(find_caller_origin(unknown), expected_ids, enforce=bool(flag_ids))
    if verdict == "refuse":
        LOG.error("Refusing native messaging connection: %s.", origin_msg)
        sys.exit(1)
    LOG.log(logging.WARNING if verdict == "warn" else logging.DEBUG, "Native messaging origin: %s", origin_msg)

    bridge = NativeHostBridge(engine, sys.stdin.buffer, sys.stdout.buffer, server_url=None)
    # A retry that binds the port later updates hello_ack, or tells the extension if it was sent.
    keeper = HttpBridgeKeeper(engine, on_change=bridge.report_http_state)
    server_url = keeper.start()
    if server_url:
        bridge.server_url = server_url
    try:
        bridge.run_loop()
    finally:
        # Close the listening socket first, so the host the browser starts next (after an
        # extension reload) can bind the port right away; then the process exits.
        keeper.stop()


if __name__ == "__main__":
    main()
