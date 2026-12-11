"""Tests for the Hashcat-rule subset interpreter."""
from app import rules


def test_uppercase():
    assert rules.apply_rule("pass", "u") == "PASS"


def test_lowercase():
    assert rules.apply_rule("PASS", "l") == "pass"


def test_capitalize():
    assert rules.apply_rule("pass", "c") == "Pass"


def test_capitalize_rest_lower():
    assert rules.apply_rule("pASS", "C") == "Pass"


def test_reverse():
    assert rules.apply_rule("abc", "r") == "cba"


def test_duplicate():
    assert rules.apply_rule("ab", "d") == "abab"


def test_append_literal():
    assert rules.apply_rule("pass", "$1") == "pass1"


def test_prepend_literal():
    assert rules.apply_rule("pass", "^x") == "xpass"


def test_substitute():
    # 'sa@' = substitute every 'a' with '@'
    assert rules.apply_rule("password", "sa@") == "p@ssword"


def test_toggle_at_position():
    assert rules.apply_rule("pass", "t0") == "Pass"


def test_chained_tokens():
    # capitalize then append '1' then append '!'
    assert rules.apply_rule("pass", "c$1$!") == "Pass1!"


def test_noop_rule_returns_word():
    assert rules.apply_rule("pass", ":") == "pass"


def test_expand_with_noop_line():
    assert list(rules.expand("word", [":"])) == ["word"]


def test_unknown_token_is_ignored():
    # 'Z' isn't a recognized op; the word should pass through unchanged.
    assert rules.apply_rule("pass", "Z") == "pass"
