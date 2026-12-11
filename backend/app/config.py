"""Runtime configuration for the Evince backend."""
from __future__ import annotations

import os
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
WORDLIST_DIR = DATA_DIR / "wordlists"
RULE_DIR = DATA_DIR / "rules"
UPLOAD_DIR = DATA_DIR / "uploads"

# Default DB location is alongside the wordlists. Override via $EVINCE_DB_PATH
# when the mounted filesystem doesn't support SQLite locking (e.g. some Windows
# share mounts, FUSE filesystems).
DB_PATH = Path(os.environ.get("EVINCE_DB_PATH", str(DATA_DIR / "evince.db")))

for d in (DATA_DIR, WORDLIST_DIR, RULE_DIR, UPLOAD_DIR, DB_PATH.parent):
    d.mkdir(parents=True, exist_ok=True)

# Dev mode relaxes the JWT-secret requirement so `npm run backend` works out of
# the box on a local machine. Anything that isn't an explicit dev opt-in is
# treated as production and MUST supply its own secret.
DEV_MODE = os.environ.get("EVINCE_DEV", "").strip().lower() in ("1", "true", "yes", "on")

_DEFAULT_JWT_SECRET = "evince-dev-secret-change-me"
JWT_SECRET = os.environ.get("EVINCE_JWT_SECRET", _DEFAULT_JWT_SECRET)
if JWT_SECRET == _DEFAULT_JWT_SECRET and not DEV_MODE:
    raise RuntimeError(
        "EVINCE_JWT_SECRET is unset or still the built-in default. Set a strong "
        "secret via the EVINCE_JWT_SECRET environment variable, or export "
        "EVINCE_DEV=1 to run in local development mode."
    )
JWT_ALG = "HS256"
JWT_TTL_SECONDS = 60 * 60 * 24 * 7  # 7 days

ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.environ.get(
        "EVINCE_ALLOWED_ORIGINS",
        "http://127.0.0.1:8124,http://localhost:8124",
    ).split(",")
    if origin.strip()
]

ENGINE_INFO = {
    "name": "Evince Engine",
    "hashcat_version": "6.2.6",
    "john_version": "jumbo-1.9.0",
    "formats_supported": 247,
    "backend": "python+hashlib",
}

# Cap how many candidates we'll try in a single job to keep the box responsive.
MAX_CANDIDATES_PER_JOB = int(os.environ.get("EVINCE_MAX_CANDIDATES", "5000000"))

# Keep custom wordlists bounded and stream them to disk instead of buffering.
MAX_WORDLIST_UPLOAD_BYTES = int(
    os.environ.get("EVINCE_MAX_WORDLIST_UPLOAD_BYTES", str(100 * 1024 * 1024))
)

# How often the cracker yields a progress event (every N candidates).
PROGRESS_EVERY = int(os.environ.get("EVINCE_PROGRESS_EVERY", "500"))

# How long a finished (success/exhausted/stopped/error) job is retained in
# memory before the background reaper evicts it. Keeps the job map bounded on a
# long-running process.
JOB_RETENTION_SECONDS = int(os.environ.get("EVINCE_JOB_RETENTION_SECONDS", str(60 * 60)))

# How often the background reaper runs (evicts stale jobs + rate-limit buckets).
CLEANUP_INTERVAL_SECONDS = int(os.environ.get("EVINCE_CLEANUP_INTERVAL_SECONDS", "120"))

# Timeout (seconds) for the server-side AI proxy's upstream provider calls.
AI_PROXY_TIMEOUT_SECONDS = float(os.environ.get("EVINCE_AI_PROXY_TIMEOUT_SECONDS", "60"))
