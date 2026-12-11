"""Passive hash identification.

Mirrors the regex pipeline the React UI uses so the backend's verdicts agree
with what the user sees in the workspace. Each candidate carries its Hashcat
mode code (-m) and a rough confidence score.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, asdict
from typing import List, Optional


@dataclass
class Candidate:
    name: str
    code: str  # hashcat -m code; '-' if no direct hashcat mode
    conf: int

    def to_dict(self) -> dict:
        return asdict(self)


# Pre-compiled patterns. Order matters for ambiguous lengths (e.g., 32 hex chars
# is MD5 or NTLM — we surface both).
_BCRYPT = re.compile(r"^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$")
_ARGON2 = re.compile(r"^\$argon2(id|i|d)\$", re.IGNORECASE)
_SHA512_CRYPT = re.compile(r"^\$6\$")
_SHA256_CRYPT = re.compile(r"^\$5\$")
_MD5_CRYPT = re.compile(r"^\$1\$")
_JWT = re.compile(r"^eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.")
_MYSQL_NEW = re.compile(r"^\*[A-F0-9]{40}$", re.IGNORECASE)
_HEX = re.compile(r"^[0-9a-f]+$", re.IGNORECASE)
_BASE64 = re.compile(r"^[A-Za-z0-9+/]{20,}={0,2}$")


def identify(hash_text: str) -> List[Candidate]:
    """Return ranked candidate formats for the given hash string."""
    t = hash_text.strip()
    if not t:
        return []

    out: List[Candidate] = []

    if _BCRYPT.match(t):
        out.append(Candidate("bcrypt", "3200", 99))
        return out
    if _ARGON2.match(t):
        out.append(Candidate("Argon2", "-", 99))
        return out
    if _SHA512_CRYPT.match(t):
        out.append(Candidate("sha512crypt $6$", "1800", 97))
        return out
    if _SHA256_CRYPT.match(t):
        out.append(Candidate("sha256crypt $5$", "7400", 97))
        return out
    if _MD5_CRYPT.match(t):
        out.append(Candidate("md5crypt $1$", "500", 97))
        return out
    if _JWT.match(t):
        out.append(Candidate("JWT (HMAC-SHA256)", "16500", 99))
        return out
    if _MYSQL_NEW.match(t):
        out.append(Candidate("MySQL 4.1+ / 5+", "300", 99))
        return out

    # Bare-hex hashes — disambiguate by length.
    if _HEX.match(t):
        L = len(t)
        if L == 32:
            out.append(Candidate("MD5", "0", 92))
            out.append(Candidate("NTLM", "1000", 62))
            out.append(Candidate("MD4", "900", 34))
        elif L == 40:
            out.append(Candidate("SHA-1", "100", 94))
            out.append(Candidate("MySQL 4.1+ raw", "300", 55))
            out.append(Candidate("RIPEMD-160", "6000", 30))
        elif L == 64:
            out.append(Candidate("SHA-256", "1400", 96))
            out.append(Candidate("sha256(unix-style)", "7400", 35))
        elif L == 96:
            out.append(Candidate("SHA-384", "10800", 97))
        elif L == 128:
            out.append(Candidate("SHA-512", "1700", 97))
        elif L == 16:
            out.append(Candidate("MySQL323", "200", 72))
            out.append(Candidate("DES (Unix crypt)", "1500", 42))
        return out

    if _BASE64.match(t) and len(t) % 4 == 0:
        out.append(Candidate("Base64-encoded blob", "-", 48))

    return out


def primary(hash_text: str, override: Optional[str] = None) -> Optional[Candidate]:
    """Pick the algorithm the engine should run against."""
    guesses = identify(hash_text)
    if not guesses:
        return None
    if override:
        for g in guesses:
            if g.name == override:
                return g
        return Candidate(override, "-", 100)
    return guesses[0]


def validation(hash_text: str) -> dict:
    """Return the same shape the UI's right-rail intel panel expects."""
    t = hash_text.strip()
    if not t:
        return {
            "status": "neutral",
            "icon": "•",
            "title": "Awaiting hash paste",
            "copy": "Paste a target hash to run passive identification.",
        }

    guesses = identify(t)
    common_hex_length = len(t) in {16, 32, 40, 64, 96, 128}
    hexish_but_invalid = (
        common_hex_length
        and re.match(r"^[0-9a-z]+$", t, re.IGNORECASE) is not None
        and re.match(r"^[0-9a-f]+$", t, re.IGNORECASE) is None
    )
    if hexish_but_invalid:
        return {
            "status": "error",
            "icon": "×",
            "title": "Invalid hexadecimal string",
            "copy": "Expected hex characters only for this length.",
        }
    if not guesses:
        return {
            "status": "error",
            "icon": "×",
            "title": "Unrecognized hash material",
            "copy": "Remove usernames, salts, spaces, or unsupported wrappers.",
        }
    if len(guesses) > 1 and guesses[1].conf >= 50:
        pair = " / ".join(g.name for g in guesses[:2])
        return {
            "status": "warning",
            "icon": "!",
            "title": "Ambiguous hash type",
            "copy": f"{pair} possible. Top match selected.",
        }
    top = guesses[0]
    if _HEX.match(t):
        charset = "hex"
    elif _BASE64.match(t):
        charset = "base64"
    elif t.startswith("$"):
        charset = "modular crypt"
    else:
        charset = "mixed"
    salted = bool(re.match(r"^\$[0-9a-z]+\$", t, re.IGNORECASE)) or ":" in t
    return {
        "status": "valid",
        "icon": "✓",
        "title": f"Valid {top.name} format",
        "copy": f"{len(t)} chars · {charset} pattern match · {'salted' if salted else 'unsalted'}",
    }
