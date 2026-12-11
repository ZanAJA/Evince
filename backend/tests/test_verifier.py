"""Tests for the per-algorithm verifiers. Known-answer vectors for 'password'."""
import hashlib

import bcrypt

from app import verifier


def test_md5_known_vector():
    v = verifier.verifier_for("MD5")
    assert v("password", "5f4dcc3b5aa765d61d8327deb882cf99")
    assert not v("wrong", "5f4dcc3b5aa765d61d8327deb882cf99")


def test_sha1_known_vector():
    v = verifier.verifier_for("SHA-1")
    assert v("password", "5baa61e4c9b93f3f0682250b6cf8331b7ee68fd8")


def test_sha256_roundtrip():
    v = verifier.verifier_for("SHA-256")
    target = hashlib.sha256(b"hunter2").hexdigest()
    assert v("hunter2", target)
    assert not v("hunter3", target)


def test_ntlm_known_vector():
    # NTLM("password") = MD4(UTF-16LE("password"))
    v = verifier.verifier_for("NTLM")
    assert v("password", "8846f7eaee8fb117ad06bdd830b7586c")


def test_mysql_new_roundtrip():
    v = verifier.verifier_for("MySQL 4.1+ / 5+")
    inner = hashlib.sha1(b"secret").digest()
    target = "*" + hashlib.sha1(inner).hexdigest().upper()
    assert v("secret", target)
    assert not v("nope", target)


def test_bcrypt_roundtrip():
    v = verifier.verifier_for("bcrypt")
    h = bcrypt.hashpw(b"letmein", bcrypt.gensalt(rounds=4)).decode()
    assert v("letmein", h)
    assert not v("letmeout", h)


def test_unknown_algorithm_returns_none():
    assert verifier.verifier_for("nonsense-algo") is None


def test_registry_is_populated():
    assert "MD5" in verifier.supported_algorithms()
