"""Tests for passive hash identification."""
from app import identify


def names(hash_text):
    return [c.name for c in identify.identify(hash_text)]


def test_md5_is_ambiguous_with_ntlm_md4():
    out = names("5f4dcc3b5aa765d61d8327deb882cf99")
    assert out[0] == "MD5"
    assert "NTLM" in out and "MD4" in out


def test_sha1_length_40():
    assert identify.primary("a" * 40).name == "SHA-1"


def test_sha256_length_64():
    assert identify.primary("a" * 64).name == "SHA-256"


def test_sha512_length_128():
    assert identify.primary("a" * 128).name == "SHA-512"


def test_bcrypt_detected():
    h = "$2b$12$" + "a" * 53
    assert identify.primary(h).name == "bcrypt"


def test_argon2_detected():
    assert identify.primary("$argon2id$v=19$m=65536,t=3,p=4$abc$def").name == "Argon2"


def test_jwt_detected():
    token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature"
    assert identify.primary(token).name.startswith("JWT")


def test_mysql_new_detected():
    assert identify.primary("*" + "A" * 40).name == "MySQL 4.1+ / 5+"


def test_empty_returns_nothing():
    assert identify.identify("   ") == []
    assert identify.primary("") is None


def test_override_selects_named_candidate():
    p = identify.primary("a" * 32, override="NTLM")
    assert p.name == "NTLM"


def test_validation_flags_invalid_hex():
    v = identify.validation("zz" + "a" * 30)  # 32 chars, not hex
    assert v["status"] == "error"


def test_validation_valid_md5():
    v = identify.validation("5f4dcc3b5aa765d61d8327deb882cf99")
    assert v["status"] in {"valid", "warning"}
