"""Tests for candidate generators, keyspace math, and the crack loop."""
import hashlib

from app import cracker


def test_mask_keyspace():
    assert cracker.mask_keyspace("?l?l") == 26 * 26
    assert cracker.mask_keyspace("?d?d?d") == 10 ** 3


def test_parse_mask_literal_and_token():
    sets = cracker._parse_mask("?la")  # one lowercase set + literal 'a'
    assert sets[0] == "abcdefghijklmnopqrstuvwxyz"
    assert sets[1] == "a"


def test_gen_mask_enumerates_all():
    combos = list(cracker.gen_mask("?d?d"))
    assert len(combos) == 100
    assert "00" in combos and "99" in combos


def test_bruteforce_keyspace_digits():
    ks = cracker.bruteforce_keyspace({"d": True}, min_len=1, max_len=2)
    assert ks == 10 + 100


def test_attack_keyspace_mask_mode():
    assert cracker.attack_keyspace({"attack_mode": "mask", "mask": "?l?l"}) == 676


def test_crack_finds_plaintext_via_mask():
    target = hashlib.md5(b"ab").hexdigest()
    events = list(cracker.crack(target, "MD5", {"attack_mode": "mask", "mask": "?l?l"}))
    hits = [e for e in events if e["event"] == "hit"]
    assert hits and hits[0]["plaintext"] == "ab"


def test_crack_exhausts_when_no_match():
    target = hashlib.md5(b"zzz").hexdigest()  # not reachable by ?d?d
    events = list(cracker.crack(target, "MD5", {"attack_mode": "mask", "mask": "?d?d"}))
    assert events[-1]["event"] == "exhausted"


def test_crack_unknown_algorithm_exhausts_with_reason():
    events = list(cracker.crack("deadbeef", "NoSuchAlgo", {"attack_mode": "mask", "mask": "?d"}))
    assert events[-1]["event"] == "exhausted"
    assert "reason" in events[-1]


def test_build_command_dictionary():
    cmd = cracker.build_command("0", {"attack_mode": "dictionary", "wordlist": "rockyou.txt", "rules": "best64"})
    assert cmd.startswith("hashcat -m 0 -a 0")
    assert "-r best64.rule" in cmd
