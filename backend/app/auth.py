"""Signup/login + JWT for the 'Sign in' / 'Launch' buttons in the nav."""
from __future__ import annotations

import re
import time
from typing import Optional

import jwt as pyjwt
from fastapi import Depends, HTTPException, Request, status
from passlib.hash import bcrypt as bcrypt_hash

from .config import JWT_ALG, JWT_SECRET, JWT_TTL_SECONDS
from .db import get_db


def hash_password(plain: str) -> str:
    return bcrypt_hash.hash(plain)


def verify_password(plain: str, hashed: str) -> bool:
    try:
        return bcrypt_hash.verify(plain, hashed)
    except (ValueError, TypeError):
        return False


def issue_token(user_id: int, email: str) -> str:
    payload = {
        "sub": str(user_id),
        "email": email,
        "iat": int(time.time()),
        "exp": int(time.time()) + JWT_TTL_SECONDS,
    }
    return pyjwt.encode(payload, JWT_SECRET, algorithm=JWT_ALG)


def decode_token(token: str) -> dict | None:
    try:
        return pyjwt.decode(token, JWT_SECRET, algorithms=[JWT_ALG])
    except pyjwt.InvalidTokenError:
        return None


async def current_user_optional(request: Request) -> Optional[dict]:
    """Pull the bearer token (if any). Anonymous use is allowed everywhere."""
    auth = request.headers.get("Authorization", "")
    if not auth.lower().startswith("bearer "):
        return None
    token = auth.split(" ", 1)[1].strip()
    payload = decode_token(token)
    if not payload:
        return None
    return {"id": int(payload["sub"]), "email": payload.get("email")}


async def current_user_required(user=Depends(current_user_optional)) -> dict:
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
        )
    return user


_ANON_TOKEN_RE = re.compile(r"[^A-Za-z0-9_-]")


def _sanitize_anon(token: str) -> str:
    """Clamp + sanitize a client-supplied anonymous id to a safe opaque key."""
    cleaned = _ANON_TOKEN_RE.sub("", token or "")[:64]
    return cleaned or "shared"


async def current_actor(
    request: Request,
    user: Optional[dict] = Depends(current_user_optional),
) -> dict:
    """Resolve the caller into a stable *actor* used to scope jobs + sessions."""
    if user:
        return {"key": f"user:{user['id']}", "user_id": user["id"], "user": user}
    anon = _sanitize_anon(request.headers.get("X-Evince-Anon", ""))
    return {"key": f"anon:{anon}", "user_id": None, "user": None}


def actor_from_params(token: Optional[str], anon: Optional[str]) -> dict:
    """Resolve an actor from query params (EventSource can't set headers)."""
    if token:
        payload = decode_token(token)
        if payload:
            uid = int(payload["sub"])
            return {"key": f"user:{uid}", "user_id": uid, "user": {"id": uid, "email": payload.get("email")}}
    return {"key": f"anon:{_sanitize_anon(anon or '')}", "user_id": None, "user": None}
