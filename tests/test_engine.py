"""Unit tests for the Python engine: config.json validation and the hello reconcile path.

Every test uses a temporary state directory and clears NDS_* environment overrides.
Run with: python -m unittest discover -s tests -v
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "mcp"))

import native_dark_mcp as nds  # noqa: E402
import native_host  # noqa: E402

CLEAN_ENV = {k: v for k, v in os.environ.items() if not k.startswith("NDS_")}


def _frame(obj: dict) -> bytes:
    raw = json.dumps(obj).encode("utf-8")
    return struct.pack("<I", len(raw)) + raw


def _frames_out(buf: io.BytesIO) -> list:
    buf.seek(0)
    out = []
    while True:
        msg = native_host.read_native_message(buf)
        if msg is None:
            return out
        out.append(msg)


class TempEngineCase(unittest.TestCase):
    def setUp(self) -> None:
        env = mock.patch.dict(os.environ, CLEAN_ENV, clear=True)
        env.start()
        self.addCleanup(env.stop)
        tmp = tempfile.TemporaryDirectory(prefix="nds-unittest-")
        self.addCleanup(tmp.cleanup)
        self.state_dir = Path(tmp.name)
        self.engine = nds.NdsEngine(state_dir=self.state_dir, runtime_mode="http")


class ServerConfigValidation(unittest.TestCase):
    def test_wrong_type_in_a_security_key_disables_the_agent_api(self) -> None:
        for key, value in (
            ("agent_mcp_enabled", "yes"),
            ("agent_remote_token", 123),
            ("require_token_on_loopback", "sometimes"),
            ("allow_remote", 1),
            ("http_allowed_hosts", "example.test"),
        ):
            with self.subTest(key=key):
                cfg = nds.ServerConfig.from_dict({key: value})
                self.assertFalse(cfg.agent_mcp_enabled)
                self.assertTrue(any(e.startswith(key) for e in cfg.errors), cfg.errors)

    def test_wrong_type_in_a_cosmetic_key_falls_back_with_a_warning(self) -> None:
        cfg = nds.ServerConfig.from_dict({"http_port": "abc", "auto_reload_on_bulk": "no"})
        self.assertTrue(cfg.agent_mcp_enabled)
        self.assertEqual(cfg.errors, [])
        self.assertEqual(cfg.http_port, nds.DEFAULT_PORT)
        self.assertEqual(len(cfg.warnings), 2)

    def test_misspelt_security_key_is_an_error_and_other_unknown_keys_a_warning(self) -> None:
        cfg = nds.ServerConfig.from_dict({"agent_remote_tokn": "x", "colour": "blue"})
        self.assertFalse(cfg.agent_mcp_enabled)
        self.assertEqual(len(cfg.errors), 1)
        self.assertIn("did you mean 'agent_remote_token'", cfg.errors[0])
        self.assertEqual(cfg.warnings, ["unknown key 'colour' ignored"])

    def test_non_object_config_fails_closed(self) -> None:
        for raw in ([], "x", 1, None):
            with self.subTest(raw=raw):
                cfg = nds.ServerConfig.from_dict(raw)
                self.assertFalse(cfg.agent_mcp_enabled)
                self.assertTrue(cfg.errors)


class ConfigFileLoading(TempEngineCase):
    def test_malformed_config_json_fails_closed_and_env_cannot_reenable(self) -> None:
        self.engine.config_path.write_text("{not json", encoding="utf-8")
        os.environ["NDS_MCP_ENABLED"] = "1"
        with self.assertLogs(nds.LOG, level="ERROR"):
            cfg = self.engine.load_server_config_checked()
        self.assertFalse(cfg.agent_mcp_enabled)
        self.assertTrue(any("not valid JSON" in e for e in cfg.errors), cfg.errors)

    def test_config_json_with_a_bom_is_read(self) -> None:
        self.engine.config_path.write_bytes(b"\xef\xbb\xbf" + json.dumps({"http_port": 18999}).encode("utf-8"))
        cfg = self.engine.load_server_config_checked()
        self.assertEqual(cfg.errors, [])
        self.assertEqual(cfg.http_port, 18999)


class ReconcileOnHello(TempEngineCase):
    HELLO = {
        "type": "hello",
        "protocol": native_host.NATIVE_PROTOCOL_VERSION,
        "extensionVersion": "1.1.0",
        "profileId": "0f0e0d0c-unittest-profile",
        "config": {"enabled": True, "mode": "allowlist", "rules": {"chrome.example": "dark"}},
    }

    def _hello(self) -> list:
        out = io.BytesIO()
        with contextlib.redirect_stderr(io.StringIO()):
            native_host.NativeHostBridge(self.engine, io.BytesIO(_frame(self.HELLO)), out, server_url=None).run_loop()
        return _frames_out(out)

    def test_without_pending_edits_chrome_config_replaces_local_state(self) -> None:
        self.engine.use_profile(self.HELLO["profileId"])
        self.engine.ingest_chrome_sync({"enabled": False, "mode": "blocklist", "rules": {"stale.example": "light"}})
        self.engine.use_profile(None)
        sent = self._hello()
        self.assertEqual([m.get("type") for m in sent], ["hello_ack"])
        st = self.engine.load_state()
        self.assertEqual((st["enabled"], st["mode"], st["rules"]), (True, "allowlist", {"chrome.example": "dark"}))
        self.assertIsNone(st["pending"])

    def test_pending_edits_are_discarded_when_the_kill_switch_is_off(self) -> None:
        self.engine.use_profile(self.HELLO["profileId"])
        ok, _ = self.engine.execute_tool("nds_set_site_mode", {"site": "agent.example", "rule": "force"})
        self.assertTrue(ok)
        self.assertEqual(self.engine.load_state()["pending"], {"rules": {"agent.example": "force"}})
        self.engine.save_server_config({"agent_mcp_enabled": False})
        self.engine.use_profile(None)
        sent = self._hello()
        self.assertEqual([m.get("type") for m in sent], ["hello_ack"], "nothing may be pushed into Chrome")
        st = self.engine.load_state()
        self.assertEqual(st["rules"], {"chrome.example": "dark"})
        self.assertIsNone(st["pending"])


if __name__ == "__main__":
    unittest.main()
