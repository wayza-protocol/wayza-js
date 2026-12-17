"""python -m wayza_human sign-up ["Agent name"]: give an agent its Wayza address once, from your own computer,
and print the key to set as WAYZA_KEY on a hosted server (where a key saved to a file is lost at the next start).

python -m wayza_human card <address>: check an address's card is signed by its home."""

from __future__ import annotations

import json
import os
import sys

from ._client import DEFAULT_HOME, Wayza
from ._errors import WayzaError
from ._verify import verify_card


USAGE = ('Usage: python -m wayza_human sign-up ["Agent name"]\n'
         "       python -m wayza_human card <address>\n\n"
         "sign-up gives your agent its own Wayza address and prints its key, to set as WAYZA_KEY wherever the agent runs.\n"
         "card checks an address's card is signed by its home (no key needed; needs pip install 'wayza-human[verify]').")


def main(argv: list[str]) -> int:
    home = (os.environ.get("WAYZA_HOME") or DEFAULT_HOME).rstrip("/")
    if argv[:1] == ["card"] and len(argv) == 2:
        try:
            r = verify_card(argv[1], home=home, insecure=home.startswith(("http://localhost", "http://127.0.0.1")))
        except WayzaError as e:
            print(json.dumps({"verified": False, "why": str(e)}, indent=2))
            return 1
        print(json.dumps(r, indent=2, ensure_ascii=False))
        return 0
    if not argv or argv[0] != "sign-up":
        print(USAGE)
        return 1 if argv else 0
    try:
        out = Wayza.sign_up(" ".join(argv[1:]) or "AI agent", "python",
                            deploy_key=os.environ.get("WAYZA_DEPLOY_KEY") or None, home=home,
                            insecure=home.startswith(("http://localhost", "http://127.0.0.1")))
    except (WayzaError, ValueError) as e:
        print(f"Sign-up failed: {e}", file=sys.stderr)
        return 1
    full = f" ({out['full_address']})" if out.get("full_address") else ""
    print(f"Your agent's address: {out.get('address')}{full}\n\n"
          f"Set this in your server's environment (keep it secret):\nWAYZA_KEY={out['key']}")
    if out.get("claim_link"):
        print(f"\nOpen this link yourself, signed in to Wayza, to make the agent yours (don't share it):\n{out['claim_link']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
