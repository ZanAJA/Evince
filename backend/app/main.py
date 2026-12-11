"""Evince backend — FastAPI entry point.

Endpoints:

    GET    /api/health           Engine status pill data
    GET    /api/engine           Detailed engine info
    POST   /api/identify         Detect hash format(s)
    GET    /api/wordlists        Catalog
    POST   /api/wordlists        Upload custom wordlist
    POST   /api/jobs             Start a cracking job
    GET    /api/jobs             List in-memory jobs
    GET    /api/jobs/{id}        Status snapshot
    POST   /api/jobs/{id}/stop   Cancel a running job
    GET    /api/jobs/{id}/stream Server-Sent Events progress stream
    POST   /api/sessions/save    Persist a job snapshot to history
    GET    /api/sessions         Recent session history
    GET    /api/sessions/{id}/export   Plain-text export
    POST   /api/auth/signup
    POST   /api/auth/login
    GET    /api/auth/me
"""
from __future__ import annotations

import asyncio
import json
import time
import urllib.parse
from contextlib import asynccontextmanager
from typing import AsyncIterator, Optional

import aiosqlite
import httpx
from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse

from . import db as db_mod
from . import identify as identify_mod
from . import wordlists as wl_mod
from .auth import (
    actor_from_params,
    current_actor,
    current_user_optional,
    current_user_required,
    hash_password,
    issue_token,
    verify_password,
)
from .config import (
    AI_PROXY_TIMEOUT_SECONDS,
    ALLOWED_ORIGINS,
    CLEANUP_INTERVAL_SECONDS,
    ENGINE_INFO,
    JOB_RETENTION_SECONDS,
    MAX_WORDLIST_UPLOAD_BYTES,
)
from .cracker import build_command
from .jobs import manager as jobs_mgr
from .schemas import (
    AiChatRequest,
    AiChatResponse,
    IdentifyCandidate,
    IdentifyRequest,
    IdentifyResponse,
    JobStatusResponse,
    LoginRequest,
    SaveSessionRequest,
    SignupRequest,
    StartJobRequest,
    StartJobResponse,
    TokenResponse,
    WordlistEntry,
)


RATE_LIMIT_WINDOW_SECONDS = 60
RATE_LIMIT_BUCKETS: dict[str, list[float]] = {}


def _cleanup_rate_limit_buckets() -> None:
    """Drop buckets whose every timestamp has aged out — bounds memory."""
    now = time.monotonic()
    stale = [
        key
        for key, hits in RATE_LIMIT_BUCKETS.items()
        if not any(now - t < RATE_LIMIT_WINDOW_SECONDS for t in hits)
    ]
    for key in stale:
        RATE_LIMIT_BUCKETS.pop(key, None)


async def _reaper() -> None:
    """Periodically evict finished jobs and stale rate-limit buckets."""
    while True:
        try:
            await asyncio.sleep(CLEANUP_INTERVAL_SECONDS)
            jobs_mgr.evict_stale(JOB_RETENTION_SECONDS)
            _cleanup_rate_limit_buckets()
        except asyncio.CancelledError:
            break
        except Exception:
            # Never let the reaper die on a transient error.
            continue


@asynccontextmanager
async def lifespan(app: FastAPI):
    await db_mod.init_db()
    reaper_task = asyncio.create_task(_reaper())
    try:
        yield
    finally:
        reaper_task.cancel()
        try:
            await reaper_task
        except asyncio.CancelledError:
            pass


app = FastAPI(
    title="Evince Hash Recovery API",
    version="0.1.0",
    description="Real hash identification + verification backend powering the Evince UI.",
    lifespan=lifespan,
)


def _rate_limit_for_path(path: str) -> int | None:
    if path.startswith("/api/auth/"):
        return 20
    if path == "/api/identify":
        return 240
    if path.startswith("/api/jobs"):
        return 120
    if path.startswith("/api/ai/"):
        return 60
    return None


# CORS — the React UI ships from a static file; allow any local origin while developing.
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault(
        "Permissions-Policy", "camera=(), microphone=(), geolocation=()"
    )
    response.headers.setdefault("Cache-Control", "no-store")
    return response


@app.middleware("http")
async def lightweight_rate_limit(request: Request, call_next):
    limit = _rate_limit_for_path(request.url.path)
    if limit is None:
        return await call_next(request)

    now = time.monotonic()
    host = request.client.host if request.client else "unknown"
    key = f"{host}:{request.url.path}"
    hits = [
        t
        for t in RATE_LIMIT_BUCKETS.get(key, [])
        if now - t < RATE_LIMIT_WINDOW_SECONDS
    ]
    if len(hits) >= limit:
        return JSONResponse(
            {"detail": "rate limit exceeded"},
            status_code=429,
            headers={
                "Retry-After": str(RATE_LIMIT_WINDOW_SECONDS),
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "no-referrer",
            },
        )
    hits.append(now)
    RATE_LIMIT_BUCKETS[key] = hits
    return await call_next(request)


# ---------- health + engine ----------


@app.get("/api/health")
async def health() -> dict:
    return {
        "ok": True,
        "engine": ENGINE_INFO,
        "uptime_hint": time.time(),
        "active_jobs": sum(1 for j in jobs_mgr.list() if j.status == "running"),
    }


@app.get("/api/engine")
async def engine() -> dict:
    return ENGINE_INFO


# ---------- identify ----------


@app.post("/api/identify", response_model=IdentifyResponse)
async def identify_endpoint(req: IdentifyRequest) -> IdentifyResponse:
    candidates = [
        IdentifyCandidate(**c.to_dict()) for c in identify_mod.identify(req.hash)
    ]
    primary = identify_mod.primary(req.hash)
    return IdentifyResponse(
        candidates=candidates,
        primary=IdentifyCandidate(**primary.to_dict()) if primary else None,
        validation=identify_mod.validation(req.hash),
    )


# ---------- wordlists ----------


@app.get("/api/wordlists", response_model=list[WordlistEntry])
async def wordlists_endpoint() -> list[WordlistEntry]:
    return [WordlistEntry(**w.to_dict()) for w in wl_mod.list_catalog()]


@app.post("/api/wordlists")
async def upload_wordlist(file: UploadFile = File(...)) -> dict:
    dest = wl_mod.upload_destination(file.filename or "custom.txt")
    total = 0
    try:
        with dest.open("wb") as out:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_WORDLIST_UPLOAD_BYTES:
                    out.close()
                    dest.unlink(missing_ok=True)
                    raise HTTPException(
                        status_code=413,
                        detail=f"Wordlist too large (max {MAX_WORDLIST_UPLOAD_BYTES // (1024 * 1024)} MB)",
                    )
                out.write(chunk)
    finally:
        await file.close()
    return {"name": wl_mod.upload_display_name(dest.name), "bytes": total}


# ---------- jobs ----------


def _job_for_actor(job_id: str, actor: dict):
    job = jobs_mgr.get(job_id)
    if not job or job.actor_key != actor["key"]:
        raise HTTPException(status_code=404, detail="job not found")
    return job


@app.post("/api/jobs", response_model=StartJobResponse)
async def start_job(
    req: StartJobRequest,
    actor: dict = Depends(current_actor),
) -> StartJobResponse:
    if not req.hash.strip():
        raise HTTPException(status_code=400, detail="hash is empty")

    primary = identify_mod.primary(req.hash, override=req.algorithm_override)
    if not primary:
        raise HTTPException(status_code=400, detail="unrecognized hash format")

    config = req.config.model_dump()
    # Default wordlist when the UI starts with no explicit choice.
    if config["attack_mode"] in ("dictionary", "hybrid") and not config.get("wordlist"):
        config["wordlist"] = "common-credentials-1k.txt"

    job = jobs_mgr.create(
        target_hash=req.hash,
        algorithm=primary.name,
        algorithm_code=primary.code,
        config=config,
        actor_key=actor["key"],
        user_id=actor["user_id"],
    )
    await jobs_mgr.start(job)

    return StartJobResponse(
        job_id=job.id,
        algorithm=primary.name,
        algorithm_code=primary.code,
        keyspace=job.total,
        command_preview=build_command(primary.code, config),
    )


@app.get("/api/jobs")
async def list_jobs(actor: dict = Depends(current_actor)) -> dict:
    return {"jobs": [j.snapshot() for j in jobs_mgr.list() if j.actor_key == actor["key"]]}


@app.get("/api/jobs/{job_id}", response_model=JobStatusResponse)
async def job_status(
    job_id: str,
    actor: dict = Depends(current_actor),
) -> JobStatusResponse:
    job = _job_for_actor(job_id, actor)
    snap = job.snapshot()
    return JobStatusResponse(
        id=snap["id"],
        status=snap["status"],
        tried=snap["tried"],
        total=snap["total"],
        speed=snap["speed"],
        elapsed=snap["elapsed"],
        plaintext=snap["plaintext"],
        algorithm=snap["algorithm"],
        config=snap["config"],
        log_tail=snap["log_tail"],
        last_candidates=snap["last_candidates"],
    )


@app.post("/api/jobs/{job_id}/stop")
async def stop_job(
    job_id: str,
    actor: dict = Depends(current_actor),
) -> dict:
    job = _job_for_actor(job_id, actor)
    await jobs_mgr.stop(job)
    return {"id": job_id, "status": job.status}


@app.get("/api/jobs/{job_id}/stream")
async def job_stream(
    job_id: str,
    request: Request,
    token: Optional[str] = None,
    anon: Optional[str] = None,
) -> StreamingResponse:
    """Server-Sent Events stream the React UI subscribes to for live progress.

    ``EventSource`` can't set request headers, so the caller authenticates the
    stream via ``?token=`` (JWT) and/or ``?anon=`` query params instead.
    """
    actor = actor_from_params(token, anon)
    job = _job_for_actor(job_id, actor)

    async def event_gen() -> AsyncIterator[bytes]:
        q = jobs_mgr.subscribe(job)
        try:
            while True:
                if await request.is_disconnected():
                    break
                try:
                    payload = await asyncio.wait_for(q.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    # Heartbeat to keep proxies / browsers happy.
                    yield b": ping\n\n"
                    continue
                if payload.get("event") == "close":
                    yield b"event: close\ndata: {}\n\n"
                    break
                ev = payload.get("event", "message")
                data = json.dumps(payload, default=str)
                yield f"event: {ev}\ndata: {data}\n\n".encode("utf-8")
        finally:
            jobs_mgr.unsubscribe(job, q)

    headers = {
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    }
    return StreamingResponse(event_gen(), media_type="text/event-stream", headers=headers)


# ---------- sessions ----------


@app.post("/api/sessions/save")
async def save_session(
    req: SaveSessionRequest,
    actor: dict = Depends(current_actor),
    db: aiosqlite.Connection = Depends(db_mod.get_db),
) -> dict:
    job = _job_for_actor(req.job_id, actor)
    snap = job.snapshot()
    name = req.name or f"{snap['algorithm']} {snap['config'].get('attack_mode', 'dictionary')}"
    meta = req.note or f"{time.strftime('%H:%M', time.localtime())} · {snap['status']}"
    result = (
        {"plaintext": snap["plaintext"], "tried": snap["tried"], "elapsed": snap["elapsed"]}
        if snap["plaintext"]
        else None
    )
    await db_mod.save_session(
        db,
        session_id=req.job_id,
        user_id=actor["user_id"],
        actor=actor["key"],
        name=name,
        status=req.status or snap["status"],
        algorithm=snap["algorithm"],
        attack_mode=snap["config"].get("attack_mode", "dictionary"),
        target_hash=snap["target_hash"],
        config=snap["config"],
        result=result,
        meta=meta,
    )
    return {"id": req.job_id, "saved": True, "meta": meta}


@app.get("/api/sessions")
async def list_sessions(
    actor: dict = Depends(current_actor),
    db: aiosqlite.Connection = Depends(db_mod.get_db),
) -> dict:
    rows = await db_mod.list_sessions(db, actor=actor["key"])
    history = [
        {
            "id": r["id"],
            "name": r["name"],
            "status": r["status"],
            "meta": r["meta"],
        }
        for r in rows
    ]
    return {"sessions": history}


@app.get("/api/sessions/{session_id}/export")
async def export_session(
    session_id: str,
    actor: dict = Depends(current_actor),
    db: aiosqlite.Connection = Depends(db_mod.get_db),
) -> dict:
    row = await db_mod.get_session(db, session_id)
    if not row or row.get("actor") != actor["key"]:
        raise HTTPException(status_code=404, detail="session not found")
    text = "\n".join(
        [
            f"Session: {row['id']}",
            f"Hash: {row['target_hash']}",
            f"Mode: {row['attack_mode']}",
            f"Algorithm: {row['algorithm']}",
            f"Status: {row['status']}",
            f"Result: {row.get('result') or 'none'}",
            f"Meta: {row.get('meta') or ''}",
        ]
    )
    return {"id": session_id, "text": text, "session": row}


# ---------- AI proxy ----------

AI_SYSTEM_PROMPT = (
    "You are Evince, a friendly cryptography and CTF tutor embedded in a local "
    "hash/cipher recovery workspace. Help the user think about hashes, encodings, "
    "classical ciphers, RSA / DSA / EC math, JWTs, key formats, and CTF tactics. "
    "Be concise and direct. When the user pastes material, comment on what it "
    "looks like and what tactics are worth trying. Never make up command output; "
    "suggest commands the user can run themselves. Use plain text only - no "
    "markdown code fences or asterisks."
)


@app.post("/api/ai/chat", response_model=AiChatResponse)
async def ai_chat(req: AiChatRequest) -> AiChatResponse:
    """Server-side proxy for the in-app AI tutor.

    Keeps third-party provider keys off the public internet path: the key
    travels only from the browser to this local backend, and the cross-origin
    provider call is made here rather than from the page. The key is used for
    this request and never persisted.
    """
    messages = [{"role": m.role, "content": m.content} for m in req.messages]
    try:
        async with httpx.AsyncClient(timeout=AI_PROXY_TIMEOUT_SECONDS) as client:
            if req.provider == "openai":
                resp = await client.post(
                    "https://api.openai.com/v1/chat/completions",
                    headers={"Authorization": f"Bearer {req.api_key}", "Content-Type": "application/json"},
                    json={
                        "model": req.model,
                        "max_tokens": 800,
                        "messages": [{"role": "system", "content": AI_SYSTEM_PROMPT}, *messages],
                    },
                )
                if resp.status_code >= 400:
                    raise HTTPException(status_code=502, detail=f"OpenAI {resp.status_code}: {resp.text[:240]}")
                data = resp.json()
                reply = (((data.get("choices") or [{}])[0].get("message") or {}).get("content")) or ""
            elif req.provider == "google":
                contents = [
                    {"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": m["content"]}]}
                    for m in messages
                ]
                url = (
                    "https://generativelanguage.googleapis.com/v1beta/models/"
                    f"{urllib.parse.quote(req.model)}:generateContent"
                )
                resp = await client.post(
                    url,
                    params={"key": req.api_key},
                    headers={"Content-Type": "application/json"},
                    json={
                        "systemInstruction": {"parts": [{"text": AI_SYSTEM_PROMPT}]},
                        "contents": contents,
                    },
                )
                if resp.status_code >= 400:
                    raise HTTPException(status_code=502, detail=f"Gemini {resp.status_code}: {resp.text[:240]}")
                data = resp.json()
                parts = (((data.get("candidates") or [{}])[0].get("content") or {}).get("parts")) or []
                reply = (parts[0].get("text") if parts else "") or ""
            else:  # anthropic
                resp = await client.post(
                    "https://api.anthropic.com/v1/messages",
                    headers={
                        "x-api-key": req.api_key,
                        "anthropic-version": "2023-06-01",
                        "content-type": "application/json",
                    },
                    json={
                        "model": req.model,
                        "max_tokens": 800,
                        "system": AI_SYSTEM_PROMPT,
                        "messages": messages,
                    },
                )
                if resp.status_code >= 400:
                    raise HTTPException(status_code=502, detail=f"Anthropic {resp.status_code}: {resp.text[:240]}")
                data = resp.json()
                content = data.get("content") or []
                reply = (content[0].get("text") if content else "") or ""
    except httpx.RequestError as exc:
        raise HTTPException(status_code=502, detail=f"upstream request failed: {exc!r}")
    return AiChatResponse(reply=reply.strip())


# ---------- auth ----------


@app.post("/api/auth/signup", response_model=TokenResponse)
async def signup(req: SignupRequest, db: aiosqlite.Connection = Depends(db_mod.get_db)) -> TokenResponse:
    existing = await (await db.execute("SELECT id FROM users WHERE email = ?", (req.email,))).fetchone()
    if existing:
        raise HTTPException(status_code=409, detail="account already exists")
    cur = await db.execute(
        "INSERT INTO users (email, password_hash) VALUES (?, ?)",
        (req.email, hash_password(req.password)),
    )
    await db.commit()
    user_id = cur.lastrowid
    return TokenResponse(token=issue_token(user_id, req.email), email=req.email)


@app.post("/api/auth/login", response_model=TokenResponse)
async def login(req: LoginRequest, db: aiosqlite.Connection = Depends(db_mod.get_db)) -> TokenResponse:
    row = await (await db.execute("SELECT * FROM users WHERE email = ?", (req.email,))).fetchone()
    if not row or not verify_password(req.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="invalid credentials")
    return TokenResponse(token=issue_token(row["id"], row["email"]), email=row["email"])


@app.get("/api/auth/me")
async def me(user: dict = Depends(current_user_required)) -> dict:
    return user
