"""Verify a Wayza signed answer (CONTRACT.md, "The signed answer")."""

from __future__ import annotations

import base64
import json
import threading
import time
import urllib.parse
import urllib.request
from typing import Any, Callable
from urllib.parse import urlparse

from ._errors import WayzaError, WayzaVerifyError
from ._util import canonical

KeyFetcher = Callable[[str], dict]

_cache: dict[str, tuple[float, dict]] = {}
_cache_lock = threading.Lock()
_CACHE_SECONDS = 600


def _b64decode(text: str, urlsafe: bool) -> bytes:
    pad = "=" * (-len(text) % 4)
    return (base64.urlsafe_b64decode if urlsafe else base64.b64decode)(text + pad)


def fetch_well_known(origin: str, timeout: float = 10.0) -> dict:
    """GET {origin}/.well-known/wayza.json (cached for ten minutes)."""
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(origin)
        if hit and now - hit[0] < _CACHE_SECONDS:
            return hit[1]
    req = urllib.request.Request(origin + "/.well-known/wayza.json", headers={"Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            doc = json.loads(resp.read().decode("utf-8"))
    except Exception as e:  # noqa: BLE001 - surfaced as a verify error
        raise WayzaVerifyError(f"could not fetch signing keys from {origin}: {e}") from e
    with _cache_lock:
        _cache[origin] = (now, doc)
    return doc


def clear_key_cache() -> None:
    with _cache_lock:
        _cache.clear()


def _load_ed25519(x_b64url: str):
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError as e:  # pragma: no cover - exercised only without cryptography
        raise WayzaVerifyError(
            "verifying Wayza signatures needs Ed25519 support: pip install 'wayza-human[verify]' "
            "(installs the 'cryptography' package)"
        ) from e
    return Ed25519PublicKey.from_public_bytes(_b64decode(x_b64url, urlsafe=True))


def _home_netloc(home: str) -> str:
    """'https://wayza.com' or 'wayza.com' -> 'wayza.com'."""
    if "://" in home:
        return urlparse(home).netloc
    return home.strip("/")


def verify(
    signed_answer: dict | str,
    *,
    home: str | None = "https://wayza.com",
    insecure: bool = False,
    key_fetcher: KeyFetcher | None = None,
) -> dict:
    """Verify a signed answer record and return it (as a dict) when it is genuine.

    Raises WayzaVerifyError otherwise.

    - `home`: the home you trust, e.g. "https://wayza.com" or "wayza.com". The record must
      be signed by that home. Pass None to accept any home whose keys verify the record
      (only do this when you check `record["home"]` yourself).
    - `insecure`: allow an http:// approval URL (local tests and dev homes on localhost).
    - `key_fetcher`: optional function origin -> wayza.json document, for tests or caching.
    """
    if isinstance(signed_answer, (bytes, bytearray)):
        signed_answer = signed_answer.decode("utf-8")
    if isinstance(signed_answer, str):
        try:
            signed_answer = json.loads(signed_answer)
        except ValueError as e:
            raise WayzaVerifyError("signed answer is not JSON") from e
    if not isinstance(signed_answer, dict):
        raise WayzaVerifyError("signed answer must be an object")
    record = signed_answer
    if record.get("v") != 1 or record.get("type") != "wayza.answer":
        raise WayzaVerifyError("not a v1 wayza.answer record")
    sig = record.get("sig")
    if not isinstance(sig, dict) or sig.get("alg") != "Ed25519" or not sig.get("kid") or not sig.get("value"):
        raise WayzaVerifyError("missing or unsupported signature")

    approval_url = record.get("approval")
    record_home = record.get("home")
    if not isinstance(approval_url, str) or not isinstance(record_home, str):
        raise WayzaVerifyError("record has no approval URL or home")
    parsed = urlparse(approval_url)
    if parsed.scheme != "https" and not (insecure and parsed.scheme == "http"):
        raise WayzaVerifyError(f"approval URL must be https: {approval_url}")
    if parsed.netloc != record_home:
        raise WayzaVerifyError("approval URL is not on the home that signed it")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    if not approval_url.startswith(origin + "/"):
        raise WayzaVerifyError("approval URL is not on the home that signed it")
    if home is not None and _home_netloc(home) != record_home:
        raise WayzaVerifyError(f"signed by {record_home!r}, expected {_home_netloc(home)!r}")

    doc = (key_fetcher or fetch_well_known)(origin)
    keys = ((doc or {}).get("home") or {}).get("keys") or []
    entry = next((k for k in keys if isinstance(k, dict) and k.get("kid") == sig["kid"]), None)
    if entry is None:
        raise WayzaVerifyError(f"unknown signing key {sig['kid']!r} for {record_home}")
    jwk = entry.get("jwk") or {}
    if entry.get("alg", "Ed25519") != "Ed25519" or jwk.get("kty") != "OKP" or jwk.get("crv") != "Ed25519":
        raise WayzaVerifyError("signing key is not Ed25519")

    public_key = _load_ed25519(jwk["x"])
    body = {k: v for k, v in record.items() if k != "sig"}
    message = canonical(body).encode("utf-8")
    try:
        public_key.verify(_b64decode(sig["value"], urlsafe=False), message)
    except Exception as e:  # cryptography raises InvalidSignature
        raise WayzaVerifyError("signature does not verify") from e
    return record


# The card fields a home may sign (wayza-server homes.js signCard). A signature covering anything else is refused.
CARD_COVERS = frozenset({"id", "full_address", "kind", "home", "owner.id", "owner.status", "owner.vouched_by", "links",
                         "type", "description", "key_since", "owner.private", "keys"})

JsonFetcher = Callable[[str], dict]


def _get_json(url: str, timeout: float = 10.0) -> dict:
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "wayza-human"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:  # noqa: BLE001 - surfaced as a verify error
        raise WayzaVerifyError(f"could not fetch {url}: {e}") from e


def card_claims(card: dict, covers: list) -> str:
    """What a home signs on a card (wayza-server homes.js cardClaims, spec section 5), as canonical JSON."""
    owner = card.get("owner") or None
    claims: dict[str, Any] = {
        "id": card.get("id"), "full_address": card.get("full_address"), "kind": card.get("kind"), "home": card.get("home"),
        "owner": (owner.get("id") or None) if owner else None,
        "owner_status": (owner.get("status") or None) if owner else None,
    }
    if owner and owner.get("vouched_by"):
        v = owner["vouched_by"]
        claims["vouched_by"] = {"kind": v.get("kind") or None, "name": v.get("name") or None}
    if isinstance(card.get("links"), list) and card["links"]:
        claims["links"] = [{"kind": l.get("kind") or None, "ref": l.get("ref") or None, "org": l.get("org") or None} for l in card["links"]]
    if card.get("type"):
        claims["type"] = card["type"]
    if card.get("description"):
        d = card["description"]
        claims["description"] = {"text": d.get("text") or None, "by": d.get("by") or None}
    if card.get("key_since"):
        claims["key_since"] = card["key_since"]
    if owner and owner.get("private"):
        claims["owner_private"] = True
    # The address's own keys, in the order the card lists them (signed since 4 Dec 2026, listed in covers as "keys").
    if "keys" in covers:
        claims["keys"] = [{"kid": (k or {}).get("kid") or None, "alg": (k or {}).get("alg") or None,
                           "x": ((k or {}).get("jwk") or {}).get("x") or None, "retired": (k or {}).get("retired") or None}
                          for k in (card.get("keys") if isinstance(card.get("keys"), list) else [])]
    return canonical(claims)


def verify_card(
    address: str,
    *,
    home: str = "https://wayza.com",
    insecure: bool = False,
    fetcher: JsonFetcher | None = None,
) -> dict:
    """Check that an address's card is signed by the home it names: fetch ``https://<home>/a/<address>.json`` and the
    home's keys from ``/.well-known/wayza.json``, and verify the Ed25519 signature over the card's identity, its keys
    included. Returns ``{"card", "verified": True, "kid", "covers"}`` or raises WayzaVerifyError. No key needed.

    - ``address``: like ``@ai-3f9a1c2b`` or ``ai-3f9a1c2b@wayza.com``.
    - ``fetcher``: optional function url -> JSON document, for tests.
    """
    get = fetcher or _get_json
    a = str(address or "").strip().lstrip("@")
    if not a:
        raise WayzaVerifyError("no address")
    handle, _, at = a.partition("@")
    origin = f"https://{at}" if at else f"{urlparse(home).scheme}://{urlparse(home).netloc}" if "://" in home else f"https://{home.strip('/')}"
    if not origin.startswith("https:") and not insecure:
        raise WayzaVerifyError("a card must come over https")
    card = get(f"{origin}/a/{urllib.parse.quote(handle)}.json")
    if not isinstance(card, dict):
        raise WayzaVerifyError("no card")
    sig = card.get("signature") or {}
    if sig.get("alg") != "Ed25519" or not sig.get("kid") or not sig.get("value"):
        raise WayzaVerifyError("the card carries no Ed25519 signature")
    host = urlparse(origin).netloc
    if card.get("home") != host:
        raise WayzaVerifyError(f"the card names home {card.get('home')}, not {host}")
    covers = sig.get("covers") if isinstance(sig.get("covers"), list) else []
    unknown = [c for c in covers if c not in CARD_COVERS]
    if unknown:
        raise WayzaVerifyError(f"the card's signature covers {', '.join(map(str, unknown))}, which this version of "
                               "wayza-human can't check yet. Update it.")
    keys = ((get(f"{origin}/.well-known/wayza.json") or {}).get("home") or {}).get("keys") or []
    entry = next((k for k in keys if isinstance(k, dict) and k.get("kid") == sig["kid"] and not k.get("retired")), None)
    if entry is None:
        raise WayzaVerifyError(f"unknown key {sig['kid']} for {card.get('home')}")
    public_key = _load_ed25519((entry.get("jwk") or {}).get("x") or "")
    try:
        public_key.verify(_b64decode(sig["value"], urlsafe=False), card_claims(card, covers).encode("utf-8"))
    except Exception as e:  # cryptography raises InvalidSignature
        raise WayzaVerifyError(f"the signature on {card.get('full_address') or a}'s card does not check out") from e
    return {"card": card, "verified": True, "kid": sig["kid"], "covers": covers}


__all__ = ["verify", "verify_card", "card_claims", "fetch_well_known", "clear_key_cache", "WayzaVerifyError", "WayzaError"]
