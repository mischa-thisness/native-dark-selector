"""Runs the end-to-end self-tests embedded in both Python entry points.

They stay inside the modules because the installers run the installed copy's
`native_host.py --self-test` (tests/ is not installed). Each runs in its own process with a
temporary state directory and ephemeral loopback ports. Run with:
    python -m unittest discover -s tests -v
"""
from __future__ import annotations

import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MCP_DIR = ROOT / "mcp"


def _run(*args: str) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if not k.startswith("NDS_")}
    return subprocess.run(
        [sys.executable, *args],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=600,
    )


class EmbeddedSelfTests(unittest.TestCase):
    def assertPassed(self, proc: subprocess.CompletedProcess) -> None:
        self.assertEqual(proc.returncode, 0, f"stdout:\n{proc.stdout[-4000:]}\nstderr:\n{proc.stderr[-4000:]}")
        self.assertNotIn("[FAIL]", proc.stdout)

    def test_mcp_server_self_test(self) -> None:
        self.assertPassed(_run(str(MCP_DIR / "native_dark_mcp.py"), "--self-test"))

    def test_native_host_self_test(self) -> None:
        self.assertPassed(_run(str(MCP_DIR / "native_host.py"), "--self-test"))

    def test_native_host_self_test_checks_survive_python_O(self) -> None:
        # -O strips `assert` statements; the self-test's _check must still fail under it.
        code = "import sys; sys.path.insert(0, sys.argv[1]); import native_host; native_host._check(False, 'probe')"
        proc = _run("-O", "-c", code, str(MCP_DIR))
        self.assertNotEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("SelfTestFailure: probe", proc.stderr)


if __name__ == "__main__":
    unittest.main()
