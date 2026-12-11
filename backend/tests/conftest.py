"""Shared pytest setup for the Evince backend test suite."""
import os
import sys
from pathlib import Path

# Importing app.config enforces the JWT-secret guard; opt into dev mode for tests.
os.environ.setdefault("EVINCE_DEV", "1")

# Make the `app` package importable when pytest is run from the backend root.
BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))
