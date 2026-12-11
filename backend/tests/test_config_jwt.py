"""The JWT-secret guard must refuse to start in production without a secret."""
import subprocess
import sys
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parent.parent


def _import_config(env):
    return subprocess.run(
        [sys.executable, "-c", "import app.config"],
        cwd=str(BACKEND_ROOT),
        env=env,
        capture_output=True,
        text=True,
    )


def _clean_env(base):
    env = {k: v for k, v in base.items() if not k.startswith("EVINCE_")}
    return env


def test_default_secret_without_dev_mode_raises(monkeypatch_env=None):
    import os

    env = _clean_env(os.environ)
    result = _import_config(env)
    assert result.returncode != 0
    assert "EVINCE_JWT_SECRET" in result.stderr


def test_dev_mode_allows_default_secret():
    import os

    env = _clean_env(os.environ)
    env["EVINCE_DEV"] = "1"
    result = _import_config(env)
    assert result.returncode == 0, result.stderr


def test_explicit_secret_allows_startup():
    import os

    env = _clean_env(os.environ)
    env["EVINCE_JWT_SECRET"] = "a-strong-production-secret"
    result = _import_config(env)
    assert result.returncode == 0, result.stderr
