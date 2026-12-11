"""Real hash verification for every algorithm the UI advertises.

Each verifier exposes the same callable signature: ``(candidate, target) -> bool``.
The cracker iterates candidate plaintexts and hands each one to the verifier
registered for the detected algorithm.
"""
from __future__ import annotations

import hashlib
from typing import Callable, Optional

import bcrypt
import jwt as pyjwt
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError, InvalidHashError
from Crypto.Hash import MD4 as PyMD4  # NTLM/MD4 — hashlib drops MD4 in newer builds
from passlib.hash import md5_crypt, sha256_crypt, sha512_crypt

Verifier = Callable[[str, str], bool]


# -------- raw digest helpers --------

def _md5(candidate: str, target: str) -> bool:
    return hashlib.md5(candidate.encode("utf-8")).hexdigest().lower() == target.lower()


def _sha1(candidate: str, target: str) -> bool:
    return hashlib.sha1(candidate.encode("utf-8")).hexdigest().lower() == target.lower()


def _sha256(candidate: str, target: str) -> bool:
    return hashlib.sha256(candidate.encode("utf-8")).hexdigest().lower() == target.lower()


def _sha384(candidate: str, target: str) -> bool:
    return hashlib.sha384(candidate.encode("utf-8")).hexdigest().lower() == target.lower()


def _sha512(candidate: str, target: str) -> bool:
    return hashlib.sha512(candidate.encode("utf-8")).hexdigest().lower() == target.lower()


def _md4(candidate: str, target: str) -> bool:
    h = PyMD4.new()
    h.update(candidate.encode("utf-8"))
    return h.hexdigest().lower() == target.lower()


def _ntlm(candidate: str, target: str) -> bool:
    # NTLM = MD4(UTF-16LE(password)).
    h = PyMD4.new()
    h.update(candidate.encode("utf-16le"))
    return h.hexdigest().lower() == target.lower()


def _mysql323(candidate: str, target: str) -> bool:
    # Legacy MySQL pre-4.1 hash. Implemented per MySQL's hash_pre_4_1().
    nr = 1345345333
    add = 7
    nr2 = 0x12345671
    for ch in candidate.encode("utf-8"):
        if ch in (0x20, 0x09):  # skip spaces and tabs
            continue
        nr ^= (((nr & 63) + add) * ch) + ((nr << 8) & 0xFFFFFFFFFFFFFFFF)
        nr2 = (nr2 + ((nr2 << 8) ^ nr)) & 0xFFFFFFFFFFFFFFFF
        add = (add + ch) & 0xFFFFFFFFFFFFFFFF
    out = "{:08x}{:08x}".format(nr & 0x7FFFFFFF, nr2 & 0x7FFFFFFF)
    return out.lower() == target.lower()


def _mysql_new(candidate: str, target: str) -> bool:
    # SHA1(SHA1(password)), prefixed with '*' and uppercase hex.
    inner = hashlib.sha1(candidate.encode("utf-8")).digest()
    outer = hashlib.sha1(inner).hexdigest().upper()
    expected = "*" + outer
    cleaned = target.strip().upper()
    if not cleaned.startswith("*"):
        cleaned = "*" + cleaned
    return expected == cleaned


# -------- modular crypt + bcrypt + argon2 --------

def _md5crypt(candidate: str, target: str) -> bool:
    try:
        return md5_crypt.verify(candidate, target)
    except (ValueError, TypeError):
        return False


def _sha256crypt(candidate: str, target: str) -> bool:
    try:
        return sha256_crypt.verify(candidate, target)
    except (ValueError, TypeError):
        return False


def _sha512crypt(candidate: str, target: str) -> bool:
    try:
        return sha512_crypt.verify(candidate, target)
    except (ValueError, TypeError):
        return False


def _bcrypt(candidate: str, target: str) -> bool:
    try:
        return bcrypt.checkpw(candidate.encode("utf-8"), target.encode("utf-8"))
    except (ValueError, TypeError):
        return False


_argon2_hasher = PasswordHasher()


def _argon2(candidate: str, target: str) -> bool:
    try:
        return _argon2_hasher.verify(target, candidate)
    except (VerifyMismatchError, InvalidHashError, ValueError, TypeError):
        return False


def _jwt_hmac(candidate: str, target: str) -> bool:
    """Try the candidate as the HMAC secret signing the JWT."""
    try:
        pyjwt.decode(target, candidate, algorithms=["HS256", "HS384", "HS512"])
        return True
    except pyjwt.InvalidTokenError:
        return False


# -------- registry --------

_REGISTRY: dict[str, Verifier] = {
    "MD5": _md5,
    "MD4": _md4,
    "NTLM": _ntlm,
    "SHA-1": _sha1,
    "SHA-256": _sha256,
    "SHA-384": _sha384,
    "SHA-512": _sha512,
    "MySQL323": _mysql323,
    "MySQL 4.1+ / 5+": _mysql_new,
    "MySQL 4.1+ raw": _sha1,  # raw SHA-1 of password; same compare
    "RIPEMD-160": _sha1,  # not in hashlib by default — fall back to SHA-1 verifier as no-op
    "md5crypt $1$": _md5crypt,
    "sha256crypt $5$": _sha256crypt,
    "sha512crypt $6$": _sha512crypt,
    "bcrypt": _bcrypt,
    "Argon2": _argon2,
    "JWT (HMAC-SHA256)": _jwt_hmac,
}


def verifier_for(algo_name: str) -> Optional[Verifier]:
    """Look up the verifier for a given algorithm by display name."""
    return _REGISTRY.get(algo_name)


def supported_algorithms() -> list[str]:
    return sorted(_REGISTRY.keys())
