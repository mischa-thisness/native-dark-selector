"""JS <-> Python rule-engine parity (CONTRIBUTING.md, "Exact JS <-> Python Parity").

Runs tests/fixtures/rule_engine_cases.json, which tests/shared.test.js runs against
shared.js, against the Python engine in mcp/native_dark_mcp.py.
Run with: python -m unittest discover -s tests -v
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "mcp"))

import native_dark_mcp as nds  # noqa: E402

CASES = json.loads((HERE / "fixtures" / "rule_engine_cases.json").read_text(encoding="utf-8"))


class RuleEngineParity(unittest.TestCase):
    def test_normalize_host(self) -> None:
        for raw, expected in CASES["normalize"]:
            with self.subTest(raw=raw):
                self.assertEqual(nds.normalize_host(raw), expected)
                if expected and expected != "local-file":
                    self.assertEqual(nds.normalize_host(expected), expected, "a normalized host must be a fixed point")

    def test_is_protected_url(self) -> None:
        for raw, expected in CASES["is_protected"]:
            with self.subTest(raw=raw):
                self.assertIs(nds.is_protected_url(raw), expected)

    def test_sanitize_extension_config(self) -> None:
        for case in CASES["sanitize"]:
            with self.subTest(case["name"]):
                self.assertEqual(nds.sanitize_extension_config(case["input"]), case["expected"])

    def test_resolve_effective_action(self) -> None:
        for case in CASES["resolve"]:
            with self.subTest(case["name"]):
                res = nds.resolve_effective_action(case["config"], case["host"])
                self.assertEqual(
                    {k: res[k] for k in ("action", "rule", "matched_host", "effective_dark")},
                    {k: case[k] for k in ("action", "rule", "matched_host", "effective_dark")},
                )


class AgentSiteInput(unittest.TestCase):
    """Agent tools take a URL or a bare hostname; only is_protected_url follows the browser
    in treating a bare hostname as "not a URL"."""

    def test_bare_hostnames_are_not_protected_sites(self) -> None:
        self.assertFalse(nds.is_protected_site("example.com"))
        self.assertFalse(nds.is_protected_site("bücher.de"))
        self.assertFalse(nds.is_protected_site("[::1]"))

    def test_protected_sites(self) -> None:
        for site in ("chromewebstore.google.com", "chrome.google.com/webstore/x", "chrome://flags", "about:blank", "", None):
            with self.subTest(site=site):
                self.assertTrue(nds.is_protected_site(site))

    def test_ipv6_rule_survives_a_python_round_trip(self) -> None:
        # Chrome stores "[::1]"; Python used to re-key it as "::1", which shared.js then dropped.
        cfg = nds.sanitize_extension_config({"rules": {"[::1]": "light"}})
        self.assertEqual(cfg["rules"], {"[::1]": "light"})
        self.assertEqual(nds.sanitize_extension_config(cfg)["rules"], {"[::1]": "light"})


if __name__ == "__main__":
    unittest.main()
