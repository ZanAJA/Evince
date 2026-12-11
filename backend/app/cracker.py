"""Candidate generators + the main crack loop.

The cracker is engine-agnostic — it asks ``verifier.verifier_for(algo)`` for
a check function, then walks candidates emitted by whichever generator the
attack mode selects: dictionary, mask, brute-force, or hybrid.
"""
from __future__ import annotations

import itertools
import string
from typing import Iterable, Iterator, Optional

from . import rules as rule_mod
from . import wordlists as wl_mod
from .verifier import verifier_for


# Charset map for mask tokens, matching Hashcat semantics.
MASK_CHARSETS = {
    "?l": string.ascii_lowercase,
    "?u": string.ascii_uppercase,
    "?d": string.digits,
    "?s": " !\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~",
    "?a": string.ascii_letters + string.digits + " !\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~",
}


def _parse_mask(mask: str) -> list[str]:
    """Split a mask like '?l?l?d?d' into charsets per position."""
    out: list[str] = []
    i = 0
    while i < len(mask):
        if mask[i] == "?" and i + 1 < len(mask):
            tok = mask[i : i + 2].lower()
            out.append(MASK_CHARSETS.get(tok, mask[i + 1]))
            i += 2
        else:
            # Literal character — must appear at this position.
            out.append(mask[i])
            i += 1
    return out


def mask_keyspace(mask: str) -> int:
    sets = _parse_mask(mask)
    n = 1
    for s in sets:
        n *= max(1, len(s))
    return n


def gen_mask(mask: str) -> Iterator[str]:
    sets = _parse_mask(mask)
    for combo in itertools.product(*sets):
        yield "".join(combo)


def gen_bruteforce(chars_flags: dict, min_len: int = 4, max_len: int = 6) -> Iterator[str]:
    """Brute-force across the selected charsets up to ``max_len`` characters.

    The UI offers a 4–8 range; we cap default at 6 to keep server-side jobs
    finite. The caller can override via job config.
    """
    pool = ""
    if chars_flags.get("l"):
        pool += string.ascii_lowercase
    if chars_flags.get("u"):
        pool += string.ascii_uppercase
    if chars_flags.get("d"):
        pool += string.digits
    if chars_flags.get("s"):
        pool += "!@#$%^&*"
    if not pool:
        pool = string.ascii_lowercase
    for n in range(min_len, max_len + 1):
        for combo in itertools.product(pool, repeat=n):
            yield "".join(combo)


def bruteforce_keyspace(chars_flags: dict, min_len: int = 4, max_len: int = 6) -> int:
    pool_size = (
        (26 if chars_flags.get("l") else 0)
        + (26 if chars_flags.get("u") else 0)
        + (10 if chars_flags.get("d") else 0)
        + (8 if chars_flags.get("s") else 0)
    ) or 26
    return sum(pool_size ** n for n in range(min_len, max_len + 1))


def gen_dictionary(wordlist_name: str, rule_name: Optional[str]) -> Iterator[str]:
    rule_lines = rule_mod.load_rule_lines(rule_name or "none")
    for word in wl_mod.iter_words(wordlist_name):
        for transformed in rule_mod.expand(word, rule_lines):
            yield transformed


def gen_hybrid(wordlist_name: str, append_enabled: bool) -> Iterator[str]:
    """Wordlist plus two trailing digit/symbol append rules.

    Matches the UI's "Hybrid Append" toggle: tries each word as-is, then with
    a small set of trailing tokens (00..99 and a few common suffixes).
    """
    suffixes: list[str] = [""]
    if append_enabled:
        suffixes += [f"{i:02d}" for i in range(100)]
        suffixes += ["!", "!!", "?", "$", "1!", "@", "#", "123", "2024", "2025"]
    for word in wl_mod.iter_words(wordlist_name):
        for sfx in suffixes:
            yield word + sfx


def attack_keyspace(cfg: dict) -> int:
    """Best-effort keyspace estimate for the job — drives the progress bar."""
    mode = cfg.get("attack_mode", "dictionary")
    if mode == "dictionary":
        n_words = wl_mod.count_words(cfg.get("wordlist", "")) or 1
        n_rules = len(rule_mod.load_rule_lines(cfg.get("rules") or "none"))
        return n_words * n_rules
    if mode == "mask":
        return mask_keyspace(cfg.get("mask", "?l?l?l?l"))
    if mode == "bruteforce":
        return bruteforce_keyspace(cfg.get("chars") or {"l": True, "d": True})
    if mode == "hybrid":
        n_words = wl_mod.count_words(cfg.get("wordlist", "")) or 1
        per_word = 113 if cfg.get("hybrid_enabled", True) else 1
        return n_words * per_word
    return 0


def build_candidates(cfg: dict) -> Iterator[str]:
    """Single entry point — pick the generator for the requested attack mode."""
    mode = cfg.get("attack_mode", "dictionary")
    if mode == "dictionary":
        return gen_dictionary(cfg.get("wordlist", ""), cfg.get("rules"))
    if mode == "mask":
        return gen_mask(cfg.get("mask", "?l?l?l?l"))
    if mode == "bruteforce":
        return gen_bruteforce(cfg.get("chars") or {"l": True, "d": True})
    if mode == "hybrid":
        return gen_hybrid(cfg.get("wordlist", ""), bool(cfg.get("hybrid_enabled", True)))
    return iter(())


def crack(target: str, algorithm: str, cfg: dict) -> Iterator[dict]:
    """Generator of progress events. Yields one of:

        {"event": "progress", "tried": int, "candidate": str}
        {"event": "hit",      "plaintext": str, "tried": int}
        {"event": "exhausted","tried": int}

    The job manager drains this and forwards events out to the SSE stream.
    """
    verifier = verifier_for(algorithm)
    if verifier is None:
        yield {"event": "exhausted", "tried": 0, "reason": f"no verifier for {algorithm}"}
        return

    tried = 0
    for cand in build_candidates(cfg):
        tried += 1
        if verifier(cand, target):
            yield {"event": "hit", "plaintext": cand, "tried": tried}
            return
        # Surface a sample candidate periodically so the UI can render the live stream.
        yield {"event": "progress", "tried": tried, "candidate": cand}

    yield {"event": "exhausted", "tried": tried}


def build_command(algorithm_code: str, cfg: dict) -> str:
    """Render the equivalent Hashcat CLI invocation for the UI's command preview."""
    m = algorithm_code if algorithm_code != "-" else "?"
    mode = cfg.get("attack_mode", "dictionary")
    a = {"dictionary": "0", "mask": "3", "bruteforce": "3", "hybrid": "6"}.get(mode, "0")
    if mode in ("dictionary", "hybrid"):
        target = (cfg.get("wordlist") or "wordlist.txt").split(" ")[0]
    elif mode == "mask":
        target = cfg.get("mask") or "?l?l?l?l"
    else:
        c = cfg.get("chars") or {}
        target = ("?l" if c.get("l") else "") + ("?u" if c.get("u") else "") + (
            "?d" if c.get("d") else ""
        ) + ("?s" if c.get("s") else "") + "..."
    rules_arg = ""
    rule = cfg.get("rules")
    if rule and rule != "none" and mode in ("dictionary", "hybrid"):
        rules_arg = f" -r {rule}.rule"
    safe_arg = " --gpu-temp-retain=65 --hwmon-temp-abort=82" if cfg.get("safe_mode") else ""
    extra = cfg.get("custom_args") or ""
    return f"hashcat -m {m} -a {a} hash.txt {target}{rules_arg}{safe_arg}{(' ' + extra).rstrip()}".rstrip()
