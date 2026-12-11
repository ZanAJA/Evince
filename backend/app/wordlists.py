"""Wordlist catalog + iterator.

Lists what's available in data/wordlists/, exposes metadata that matches the
UI's wordlist browser (entries, RAM estimate, fit notes), and streams entries
from disk so even a multi-GB wordlist won't blow memory.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, List, Optional

from .config import WORDLIST_DIR, UPLOAD_DIR


CUSTOM_SUFFIX = " (custom)"
ALLOWED_UPLOAD_SUFFIXES = {
    "",
    ".txt",
    ".lst",
    ".dic",
    ".dict",
    ".wordlist",
    ".rules",
}


@dataclass
class Wordlist:
    name: str          # Display name the UI uses (e.g. "rockyou.txt (14M)")
    file: str          # Bundled file under data/wordlists/
    entries: str       # "14.3M", "1K", etc.
    ram: str           # "520 MB"
    fit: str           # "leaked passwords"

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "entries": self.entries,
            "ram": self.ram,
            "fit": self.fit,
        }


# Catalog mirrors what the React UI shows. The 'file' is the small bundled
# stand-in for each list — the metadata reflects the real list's stats so the
# operator dashboard reads sensibly.
CATALOG: List[Wordlist] = [
    Wordlist("rockyou.txt (14M)", "rockyou-mini.txt", "14.3M", "520 MB", "leaked passwords"),
    Wordlist("top10million.txt (10M)", "top10million-mini.txt", "10M", "380 MB", "broad baseline"),
    Wordlist("common-credentials-1k.txt", "common-credentials-1k.txt", "1K", "4 MB", "stealth checks"),
    Wordlist("crackstation-human-only.txt (64M)", "rockyou-mini.txt", "64M", "1.8 GB", "GPU sweeps"),
    Wordlist("SecLists/Passwords/2023-200k.txt", "seclists-2023-mini.txt", "200K", "90 MB", "red-team ops"),
]

_BY_NAME = {w.name: w for w in CATALOG}


def list_catalog() -> List[Wordlist]:
    return CATALOG


def get(name: str) -> Optional[Wordlist]:
    return _BY_NAME.get(name)


def resolve_path(name: str) -> Optional[Path]:
    """Where the actual file lives. Custom uploads land in data/uploads/."""
    if name in _BY_NAME:
        return WORDLIST_DIR / _BY_NAME[name].file
    # Uploaded list naming pattern: "<original-name> (custom)"
    if name.endswith(CUSTOM_SUFFIX):
        bare = name[: -len(CUSTOM_SUFFIX)]
        candidate = UPLOAD_DIR / bare
        if candidate.exists():
            return candidate
    # Bare filename in upload dir.
    candidate = UPLOAD_DIR / name
    if candidate.exists():
        return candidate
    return None


def iter_words(name: str) -> Iterable[str]:
    """Stream entries from a wordlist. Skips blanks and comments."""
    path = resolve_path(name)
    if not path or not path.exists():
        return
    with open(path, "r", encoding="utf-8", errors="ignore") as fh:
        for line in fh:
            w = line.rstrip("\r\n")
            if not w or w.startswith("#"):
                continue
            yield w


def count_words(name: str) -> int:
    """Cheap line count of a wordlist. Used for keyspace totals."""
    path = resolve_path(name)
    if not path or not path.exists():
        return 0
    n = 0
    with open(path, "r", encoding="utf-8", errors="ignore") as fh:
        for line in fh:
            if line.rstrip("\r\n"):
                n += 1
    return n


def save_upload(filename: str, content: bytes) -> str:
    """Persist an uploaded wordlist; return the catalog name we hand back to the UI."""
    safe = safe_upload_name(filename)
    dest = UPLOAD_DIR / safe
    dest.write_bytes(content)
    return upload_display_name(safe)


def safe_upload_name(filename: str) -> str:
    """Return a filesystem-safe basename for a user-supplied wordlist name."""
    safe = Path(filename or "custom.txt").name.replace("\x00", "").strip()
    if not safe or safe in {".", ".."}:
        safe = "custom.txt"
    suffix = Path(safe).suffix.lower()
    if suffix not in ALLOWED_UPLOAD_SUFFIXES:
        safe = f"{safe}.txt"
    return safe


def upload_destination(filename: str) -> Path:
    return UPLOAD_DIR / safe_upload_name(filename)


def upload_display_name(filename: str) -> str:
    return f"{safe_upload_name(filename)}{CUSTOM_SUFFIX}"
