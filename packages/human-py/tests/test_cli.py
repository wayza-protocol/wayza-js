"""python -m wayza_human sign-up (17 Dec 2026, package audit): the key and claim link go to a private file, never the
output, which CI logs and AI transcripts keep. This fails if either comes back to stdout or stderr."""

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from mock_server import MockHome  # noqa: E402

SRC = str(HERE.parent / "src")


class SignUpCliTests(unittest.TestCase):
    def setUp(self):
        self.home = MockHome().start()
        self.dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.home.stop()
        self.dir.cleanup()

    def run_cli(self, *args):
        env = {"PATH": os.environ.get("PATH", ""), "HOME": self.dir.name, "PYTHONPATH": SRC, "WAYZA_HOME": self.home.home}
        p = subprocess.run([sys.executable, "-m", "wayza_human", *args], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        return p

    def test_sign_up_saves_the_key_and_claim_link_privately_and_prints_neither(self):
        p = self.run_cli("sign-up", "Ledger")
        out = json.loads(p.stdout)
        saved_to = Path(out["saved_to"])
        saved = json.loads(saved_to.read_text())
        self.assertTrue(saved["key"].startswith("fam_new"))
        self.assertIn("/claim/", saved["claim_link"])
        self.assertNotIn(saved["key"], p.stdout + p.stderr)
        self.assertNotIn("/claim/", p.stdout + p.stderr)
        self.assertEqual(stat.S_IMODE(os.stat(saved_to).st_mode), 0o600)
        self.assertEqual(saved_to.parent, Path(self.dir.name, ".wayza", "sign-up").resolve())

    def test_key_file_and_show_secrets(self):
        file = os.path.join(self.dir.name, "ledger.json")
        quiet = self.run_cli("sign-up", "Ledger", "--key-file", file)
        self.assertEqual(json.loads(quiet.stdout)["saved_to"], str(Path(file).resolve()))
        self.assertNotIn("/claim/", quiet.stdout)
        shown = json.loads(self.run_cli("sign-up", "Ledger", "--key-file", file, "--show-secrets").stdout)
        self.assertTrue(shown["key"].startswith("fam_new"))
        self.assertIn("/claim/", shown["claim_link"])


if __name__ == "__main__":
    unittest.main()
