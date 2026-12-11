"""Async SQLite store for users + persisted session history.

Job state itself lives in memory in :mod:`app.jobs` — only durable artifacts
(users, saved/closed sessions, recovered plaintexts) hit disk here.
"""
from __future__ import annotations

import json
from typing import Any, AsyncIterator

import aiosqlite

from .config import DB_PATH


SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER,
    actor TEXT,
    name TEXT,
    status TEXT,
    algorithm TEXT,
    attack_mode TEXT,
    target_hash TEXT,
    config_json TEXT,
    result_json TEXT,
    saved_at TEXT DEFAULT CURRENT_TIMESTAMP,
    meta TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, saved_at DESC);
"""


async def get_db() -> AsyncIterator[aiosqlite.Connection]:
    db = await aiosqlite.connect(DB_PATH)
    db.row_factory = aiosqlite.Row
    try:
        yield db
    finally:
        await db.close()


async def init_db() -> None:
    async with aiosqlite.connect(DB_PATH) as db:
        await db.executescript(SCHEMA)
        await _migrate(db)
        # Index on `actor` is created only after _migrate guarantees the column
        # exists (a legacy sessions table won't have it until then).
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_actor ON sessions(actor, saved_at DESC)"
        )
        await db.commit()


async def _migrate(db: aiosqlite.Connection) -> None:
    """Lightweight forward migrations for already-existing databases."""
    cur = await db.execute("PRAGMA table_info(sessions)")
    cols = {row[1] for row in await cur.fetchall()}
    if "actor" not in cols:
        await db.execute("ALTER TABLE sessions ADD COLUMN actor TEXT")
        # Backfill: rows that belonged to a real user get a user actor key;
        # legacy anonymous rows collapse into the shared anonymous bucket.
        await db.execute(
            "UPDATE sessions SET actor = 'user:' || user_id WHERE user_id IS NOT NULL AND actor IS NULL"
        )
        await db.execute(
            "UPDATE sessions SET actor = 'anon:shared' WHERE user_id IS NULL AND actor IS NULL"
        )


async def save_session(
    db: aiosqlite.Connection,
    session_id: str,
    user_id: int | None,
    actor: str,
    name: str,
    status: str,
    algorithm: str,
    attack_mode: str,
    target_hash: str,
    config: dict,
    result: dict | None,
    meta: str,
) -> None:
    await db.execute(
        """
        INSERT INTO sessions (id, user_id, actor, name, status, algorithm, attack_mode,
                              target_hash, config_json, result_json, meta)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            status=excluded.status,
            result_json=excluded.result_json,
            saved_at=CURRENT_TIMESTAMP,
            meta=excluded.meta
        """,
        (
            session_id,
            user_id,
            actor,
            name,
            status,
            algorithm,
            attack_mode,
            target_hash,
            json.dumps(config),
            json.dumps(result) if result else None,
            meta,
        ),
    )
    await db.commit()


async def list_sessions(db: aiosqlite.Connection, actor: str, limit: int = 20) -> list[dict]:
    cur = await db.execute(
        "SELECT * FROM sessions WHERE actor = ? ORDER BY saved_at DESC LIMIT ?",
        (actor, limit),
    )
    rows = await cur.fetchall()
    return [_row_to_session(r) for r in rows]


async def get_session(db: aiosqlite.Connection, session_id: str) -> dict | None:
    cur = await db.execute("SELECT * FROM sessions WHERE id = ?", (session_id,))
    row = await cur.fetchone()
    return _row_to_session(row) if row else None


def _row_to_session(row: aiosqlite.Row) -> dict:
    return {
        "id": row["id"],
        "user_id": row["user_id"],
        "actor": row["actor"] if "actor" in row.keys() else None,
        "name": row["name"],
        "status": row["status"],
        "algorithm": row["algorithm"],
        "attack_mode": row["attack_mode"],
        "target_hash": row["target_hash"],
        "config": json.loads(row["config_json"]) if row["config_json"] else {},
        "result": json.loads(row["result_json"]) if row["result_json"] else None,
        "saved_at": row["saved_at"],
        "meta": row["meta"],
    }
