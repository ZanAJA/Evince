"""Minimal Hashcat-rule interpreter.

Supports the subset of tokens our shipped rule files use:

    :        no-op
    l        lowercase
    u        uppercase
    c        capitalize first, leave rest
    C        capitalize first, lowercase the rest
    r        reverse
    d        duplicate
    $X       append literal char X
    ^X       prepend literal char X
    sXY      substitute all X with Y
    tN       toggle case at position N (0-indexed)

Anything we don't recognize on a line is silently dropped — keeps a real-world
rule file from blowing up the cracker, while still surfacing useful transforms.
"""
from __future__ import annotations

from pathlib import Path
from typing import Iterable, List

from .config import RULE_DIR


def _apply_token(word: str, token: str) -> str:
    op = token[0]
    if op == ":":
        return word
    if op == "l":
        return word.lower()
    if op == "u":
        return word.upper()
    if op == "c":
        return word[:1].upper() + word[1:] if word else word
    if op == "C":
        return word[:1].upper() + word[1:].lower() if word else word
    if op == "r":
        return word[::-1]
    if op == "d":
        return word + word
    if op == "$" and len(token) == 2:
        return word + token[1]
    if op == "^" and len(token) == 2:
        return token[1] + word
    if op == "s" and len(token) == 3:
        return word.replace(token[1], token[2])
    if op == "t" and len(token) >= 2 and token[1:].isdigit():
        n = int(token[1:])
        if n < len(word):
            ch = word[n]
            word = word[:n] + (ch.upper() if ch.islower() else ch.lower()) + word[n+1:]
        return word
    return word


def _tokenize(line: str) -> List[str]:
    """Break a rule line into individual tokens."""
    out: List[str] = []
    i = 0
    while i < len(line):
        ch = line[i]
        if ch in (":", "l", "u", "c", "C", "r", "d"):
            out.append(ch)
            i += 1
        elif ch in ("$", "^"):
            if i + 1 < len(line):
                out.append(ch + line[i + 1])
                i += 2
            else:
                i += 1
        elif ch == "s":
            if i + 2 < len(line):
                out.append(line[i:i + 3])
                i += 3
            else:
                i += 1
        elif ch == "t":
            j = i + 1
            while j < len(line) and line[j].isdigit():
                j += 1
            out.append(line[i:j])
            i = j if j > i + 1 else i + 1
        else:
            # Unknown token — skip one char to make progress.
            i += 1
    return out


def apply_rule(word: str, rule_line: str) -> str:
    """Apply one rule line (sequence of tokens) to the word."""
    out = word
    for tok in _tokenize(rule_line.strip()):
        out = _apply_token(out, tok)
    return out


def load_rule_lines(rule_name: str) -> List[str]:
    """Load and lightly-parse rule lines from data/rules/<name>.rule.

    A rule name of ``"none"`` returns a single no-op rule, so the caller can
    treat every dictionary attack uniformly.
    """
    if rule_name in (None, "none", ""):
        return [":"]
    path = Path(RULE_DIR) / f"{rule_name}.rule"
    if not path.exists():
        return [":"]
    lines: List[str] = []
    for raw in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        lines.append(s)
    return lines or [":"]


def expand(word: str, rule_lines: Iterable[str]) -> Iterable[str]:
    """Yield every transform of ``word`` produced by the given rule lines."""
    for line in rule_lines:
        try:
            yield apply_rule(word, line)
        except Exception:
            continue
