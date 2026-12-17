"""python -m wayza_human sign-up ["Agent name"]: give an agent its Wayza address once, from your own computer, and
save the key to set as WAYZA_KEY on a hosted server (where a key saved to a file is lost at the next start) to a
private file, never the output.

python -m wayza_human card <address>: check an address's card is signed by its home."""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

from ._client import DEFAULT_HOME, Wayza
from ._errors import WayzaError
from ._verify import verify_card


USAGE = ('Usage: python -m wayza_human sign-up ["Agent name"] [--key-file <path>] [--show-secrets]\n'
         "       python -m wayza_human card <address>\n\n"
         "sign-up gives your agent its own Wayza address. Its key, to set as WAYZA_KEY wherever the agent runs, and its claim\n"
         "link are saved to ~/.wayza/sign-up/<address>.json, readable only by you, and never printed unless you ask.\n"
         "card checks an address's card is signed by its home (no key needed; needs pip install 'wayza-human[verify]').")


def _flags(argv: list[str]) -> tuple[dict, list[str]]:
    opts: dict = {}
    words: list[str] = []
    it = iter(argv)
    for a in it:
        if a == "--show-secrets":
            opts["show-secrets"] = True
        elif a.startswith("--key-file"):
            opts["key-file"] = a.split("=", 1)[1] if "=" in a else next(it, "")
        else:
            words.append(a)
    return opts, words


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
    opts, words = _flags(argv[1:])
    try:
        out = Wayza.sign_up(" ".join(words) or "AI agent", "python",
                            deploy_key=os.environ.get("WAYZA_DEPLOY_KEY") or None, home=home,
                            insecure=home.startswith(("http://localhost", "http://127.0.0.1")))
    except (WayzaError, ValueError) as e:
        print(f"Sign-up failed: {e}", file=sys.stderr)
        return 1
    # The key and the claim link never go to the output, where CI logs and AI transcripts keep them (17 Dec 2026):
    # they are saved to a file only this user can read. --show-secrets prints them, for someone at a terminal who asks.
    handle = re.sub(r"[^\w.-]", "_", str(out.get("address") or "agent").lstrip("@&"))
    path = Path(os.path.expanduser(opts.get("key-file") or f"~/.wayza/sign-up/{handle}.json")).resolve()
    secrets = {"home": home, "address": out.get("address"), "full_address": out.get("full_address"),
               "key": out["key"], "claim_link": out.get("claim_link")}
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump({k: v for k, v in secrets.items() if v}, f, indent=2)
    os.chmod(path, 0o600)
    show = "show-secrets" in opts
    nxt = [f'Set WAYZA_KEY where the agent runs to the "key" in {path} (keep it secret).']
    if out.get("claim_link"):
        nxt.append(f'To make the agent yours, open the "claim_link" in {path} yourself, signed in to Wayza. '
                   "Never share it: whoever opens it first owns the agent.")
    result = {"address": out.get("address"), "full_address": out.get("full_address"), "saved_to": str(path),
              "key": out["key"] if show else None, "claim_link": out.get("claim_link") if show else None, "next": nxt}
    print(json.dumps({k: v for k, v in result.items() if v}, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
