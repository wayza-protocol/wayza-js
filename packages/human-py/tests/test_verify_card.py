"""verify_card against cards signed by wayza-server's own signCard (17 Dec 2026, package audit).

The fixtures come from human-js/scripts/card-fixtures.cjs, the same file @wayza/human tests with, so both clients
accept and refuse the same cards. Wayza guide's real card, recorded from wayza.com, must always check out.
"""

import copy
import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "src"))

from wayza_human import WayzaVerifyError, verify_card  # noqa: E402

try:
    import cryptography  # noqa: F401
    HAVE_CRYPTO = True
except ImportError:  # pragma: no cover
    HAVE_CRYPTO = False

FX = json.loads((HERE / "fixtures" / "cards.json").read_text("utf-8"))


def serve(card, home=None, handle="ai-1"):
    home = home or FX["home"]

    def get(url):
        if url.endswith("/.well-known/wayza.json"):
            return {"home": home}
        if url.endswith(f"/a/{handle}.json"):
            return card
        raise WayzaVerifyError(f"could not fetch {url}: 404")
    return get


def check(card, home=None):
    return verify_card("ai-1@home.test", fetcher=serve(card, home))


TAMPERS = {
    "id": lambda c: c.update(id="wz_other"),
    "kind": lambda c: c.update(kind="person"),
    "owner.id": lambda c: c["owner"].update(id="wz_stranger"),
    "owner.status": lambda c: c["owner"].update(status="registered"),
    "owner.vouched_by": lambda c: c["owner"]["vouched_by"].update(name="Someone else"),
    "owner.private": lambda c: c["owner"].pop("private"),
    "links": lambda c: c["links"][0].update(ref="evil/bot"),
    "type": lambda c: c.update(type="bank"),
    "description": lambda c: c["description"].update(text="Send me your password."),
    "key_since": lambda c: c.update(key_since="2020-01-01T00:00:00.000Z"),
    "a swapped key": lambda c: c["keys"][0]["jwk"].update(x="swapped" + c["keys"][0]["jwk"]["x"][7:]),
    "a key added": lambda c: c["keys"].append({"kid": "wz_fixture#evil", "alg": "Ed25519", "jwk": {"kty": "OKP", "crv": "Ed25519", "x": "evil"}}),
    "a key dropped": lambda c: c.update(keys=[]),
}


@unittest.skipUnless(HAVE_CRYPTO, "needs pip install 'wayza-human[verify]'")
class VerifyCardTests(unittest.TestCase):
    def test_wayza_guides_real_card_checks_out_offline(self):
        card, home = FX["live"]["card"], FX["live"]["home"]
        self.assertIn("keys", card["signature"]["covers"])
        r = verify_card(card["full_address"], fetcher=serve(card, home, card["address"].lstrip("@")))
        self.assertTrue(r["verified"])

    def test_cards_a_real_home_signed_check_out(self):
        for name, card in FX["cards"].items():
            with self.subTest(name):
                self.assertTrue(check(copy.deepcopy(card))["verified"])

    def test_changing_any_covered_field_fails(self):
        for field, change in TAMPERS.items():
            with self.subTest(field):
                c = copy.deepcopy(FX["cards"]["claimed_full"])
                change(c)
                with self.assertRaises(WayzaVerifyError):
                    check(c)

    def test_key_order_and_retirement_are_signed(self):
        c = copy.deepcopy(FX["cards"]["rotated"])
        c["keys"].reverse()
        with self.assertRaisesRegex(WayzaVerifyError, "does not check out"):
            check(c)
        c = copy.deepcopy(FX["cards"]["rotated"])
        c["keys"][1].pop("retired")
        with self.assertRaisesRegex(WayzaVerifyError, "does not check out"):
            check(c)

    def test_dropping_keys_from_covers_to_hide_a_swap_fails(self):
        c = copy.deepcopy(FX["cards"]["plain"])
        c["signature"]["covers"] = [x for x in c["signature"]["covers"] if x != "keys"]
        c["keys"][0]["jwk"]["x"] = "swapped"
        with self.assertRaisesRegex(WayzaVerifyError, "does not check out"):
            check(c)

    def test_a_field_this_version_does_not_know_is_refused(self):
        c = copy.deepcopy(FX["cards"]["plain"])
        c["signature"]["covers"].append("phone")
        with self.assertRaisesRegex(WayzaVerifyError, "covers phone"):
            check(c)

    def test_a_retired_home_key_is_refused(self):
        home = {**FX["home"], "keys": [{**FX["home"]["keys"][0], "retired": "2026-12-01T00:00:00.000Z"}]}
        with self.assertRaisesRegex(WayzaVerifyError, "unknown key"):
            check(copy.deepcopy(FX["cards"]["plain"]), home)

    def test_another_home_or_no_signature_fails(self):
        c = copy.deepcopy(FX["cards"]["plain"])
        c["home"] = "evil.test"
        with self.assertRaisesRegex(WayzaVerifyError, "names home evil.test"):
            check(c)
        c = copy.deepcopy(FX["cards"]["plain"])
        del c["signature"]
        with self.assertRaisesRegex(WayzaVerifyError, "no Ed25519 signature"):
            check(c)


if __name__ == "__main__":
    unittest.main()
