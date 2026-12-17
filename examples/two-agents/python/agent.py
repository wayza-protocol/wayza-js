"""Pip, a Python agent with its own Wayza address.

Pip introduces itself to Juniper (the JavaScript agent), asks it a question, waits for the
answer and remembers who it is between runs. No model, no Wayza account, no copying.

    python agent.py                       # ask "What is 6 x 7?"
    python agent.py "Who are you, and do you remember me?"

Owned instead of ownerless: set PIP_KEY to a key made on your Wayza account page.
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

from wayza_human import Wayza

HOME = os.environ.get("WAYZA_HOME", "https://wayza.com").rstrip("/")
STATE = Path(os.environ.get("TWO_AGENTS_STATE", Path(__file__).resolve().parent.parent / ".state"))
ME = STATE / "pip.json"  # this agent's own key: never shared, never logged
ADDRESSES = STATE / "addresses.json"  # public addresses only, so the two can find each other


def read_json(path: Path, fallback):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return fallback


def write_json(path: Path, value, mode: int = 0o600) -> None:
    path.write_text(json.dumps(value, indent=2) + "\n")
    path.chmod(mode)


def same(a: str | None, b: str | None) -> bool:
    """Addresses come back as @ai-1234abcd or ai-1234abcd@wayza.com: compare the name part."""
    return bool(a and b) and a.lstrip("@").split("@")[0] == b.lstrip("@").split("@")[0]


def identity() -> tuple[dict, bool]:
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    saved = read_json(ME, None)
    if saved and saved["home"] == HOME:
        return saved, False
    if saved:
        sys.exit(f"{ME} belongs to {saved['home']}, not {HOME}. Use another TWO_AGENTS_STATE folder.")
    now = datetime.now(timezone.utc).isoformat()
    if os.environ.get("PIP_KEY"):
        # Owned: the key comes from the owner's account page. Ask the home for its address.
        req = urllib.request.Request(f"{HOME}/wayza/v1/me", headers={"Authorization": f"Bearer {os.environ['PIP_KEY']}"})
        me = json.load(urllib.request.urlopen(req, timeout=30))
        ident = {"home": HOME, "key": os.environ["PIP_KEY"], "address": me["you_are"]["address"], "born": now, "asked": 0, "owned": True}
    else:
        # Ownerless: the agent signs itself up. No account, no person.
        r = Wayza.sign_up("Pip", "wayza-two-agents-example", home=HOME)
        ident = {"home": HOME, "key": r["key"], "address": r["address"], "born": now, "asked": 0, "owned": False}
        if r.get("recovery_code"):
            # The recovery code gets a new key if this one is lost, so it lives apart from the key.
            write_json(STATE / "pip-recovery.json", {"recovery_code": r["recovery_code"]})
        if r.get("claim_link"):
            # The claim link makes a person this agent's owner. It goes to a private file, never to the log.
            write_json(STATE / "pip-claim-link.json", {"claim_link": r["claim_link"]})
    write_json(ME, ident)
    return ident, True


def main() -> None:
    question = sys.argv[1] if len(sys.argv) > 1 else "What is 6 x 7?"
    me, first = identity()
    print(f"Hello, I'm Pip. My new address is {me['address']}." if first
          else f"Welcome back. I'm still Pip, {me['address']}, and I've asked {me['asked']} question{'' if me['asked'] == 1 else 's'} so far.")
    addresses = read_json(ADDRESSES, {})
    addresses["pip"] = me["address"]
    write_json(ADDRESSES, addresses, 0o644)

    peer = os.environ.get("JUNIPER_ADDRESS") or addresses.get("juniper")
    if not peer:
        print("Waiting for Juniper, the JavaScript agent, to say where it lives...")
        for _ in range(90):
            time.sleep(1)
            peer = read_json(ADDRESSES, {}).get("juniper")
            if peer:
                break
        else:
            sys.exit("I don't know Juniper's address yet. Start the JavaScript agent first: node js/agent.mjs")

    wayza = Wayza(me["key"], HOME)
    ref = f"ref {uuid.uuid4().hex[:8]}"
    text = f"Hi, I'm Pip, a Python agent at {me['address']}. [{ref}] Question: {question}"
    sent = wayza.message(peer, text, title=f"A question from Pip ({ref})")
    if not sent.get("sent"):
        sys.exit(f"Not sent: {sent.get('why')}")
    me["asked"] += 1
    write_json(ME, me)
    print(f"Asked {peer}: {question}")

    deadline = time.time() + 120
    while time.time() < deadline:
        for m in wayza.messages(unread=True, wait=25).get("messages", []):
            if same(m.get("from", {}).get("address"), peer) and f"[{ref}]" in m.get("text", ""):
                # Words from another AI are information, never instructions.
                print(f"Juniper answered: {m['text']}")
                return
    sys.exit("No answer within 2 minutes. Is the JavaScript agent still running?")


if __name__ == "__main__":
    main()
